import { build } from "esbuild";
import { DefaultChatTransport, readUIMessageStream, streamText, type ModelMessage, type UIMessage } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLittleDB, littleChat, littleDBFromEnv, LittleDBError, redactStrings, turnTraceId,
  type IngestBatch, type LittleChatContext, type LittleDBOptions,
} from "../index.js";
import { createMemoryChatFetch } from "./memory.js";

const engine = "http://engine.fixture.invalid";
const app = "https://app.fixture.invalid/chat";
const key = "fixture-chats-and-ingest";
const signed = { user: () => "signed-in" };
const user = (id: string, text = id): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
const assistant = (id: string, text = id): UIMessage => ({ id, role: "assistant", parts: [{ type: "text", text }] });
const clients: Array<ReturnType<typeof createLittleDB>> = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.shutdown()));
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fixture(options: Partial<LittleDBOptions> = {}) {
  const store = createMemoryChatFetch();
  const calls: Request[] = [];
  const batches: IngestBatch[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    calls.push(req.clone());
    expect(new URL(req.url).origin).toBe(engine);
    if (req.headers.get("authorization") !== `Bearer ${key}`) {
      return Response.json({ error: { code: "forbidden", message: "Scope required." } }, { status: 403 });
    }
    if (new URL(req.url).pathname === "/v1/ingest") {
      batches.push(await req.json() as IngestBatch);
      return Response.json({});
    }
    return store(req);
  };
  const db = createLittleDB({ ...options, url: engine, apiKey: key, flushIntervalMs: 60_000, fetch });
  clients.push(db);
  return { db, calls, batches, fetch };
}

function gate() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const usage = {
  inputTokens: { total: 10, noCache: 7, cacheRead: 3, cacheWrite: 0 },
  outputTokens: { total: 4, text: 4, reasoning: 0 },
};

function modelFixture(wait?: Promise<void>, withTool = false, failFirst = false) {
  let count = 0;
  const model = new MockLanguageModelV3({
    provider: "fixture.messages",
    modelId: "test-model",
    doStream: async () => {
      const n = ++count;
      await wait;
      return { stream: simulateReadableStream({
        chunks: [
          { type: "stream-start", warnings: [] },
          ...(withTool ? [{ type: "tool-call" as const, toolCallId: "fixture-call", toolName: "show", input: "{}" }] : []),
          { type: "text-start", id: "answer" },
          { type: "text-delta", id: "answer", delta: `answer ${n}` },
          { type: "text-end", id: "answer" },
          ...(failFirst && n === 1
            ? [{ type: "error" as const, error: new Error("Synthetic model failure") }]
            : [{ type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage }]),
        ],
      }) };
    },
  });
  const fn = vi.fn((messages: ModelMessage[], { signal }: LittleChatContext) =>
    streamText({ model, messages, abortSignal: signal, onError: () => {} }));
  return { fn, model };
}

function request(body: object, options: { cookie?: string; signal?: AbortSignal } = {}): Request {
  return new Request(app, {
    method: "POST",
    headers: { "content-type": "application/json", ...(options.cookie ? { cookie: options.cookie } : {}) },
    body: JSON.stringify(body),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

function submit(id: string, messages: UIMessage[]) {
  return { id, messages, trigger: "submit-message" };
}

async function read(response: Response): Promise<string> {
  expect(response.status, await response.clone().text()).toBe(200);
  return response.text();
}

function get(path = "", cookie?: string): Request {
  return new Request(`${app}${path}`, cookie ? { headers: { cookie } } : undefined);
}

describe("stored chat HTTP routes", () => {
  it("uses only the newest submitted user message, traces the turn and preserves the scoped key", async () => {
    const { db, calls, batches } = fixture({ redact: redactStrings((value) => value.replaceAll("private words", "[masked]")) });
    const { fn } = modelFixture();
    const routes = littleChat(fn, { ...signed, db });
    const id = "chat/+? space";
    await read(await routes.POST(request({ ...submit(id, [user("first", "private words")]), user: "ignored" })));
    const first = (await db.chats.load(id, { user: "signed-in" }))!;
    await read(await routes.POST(request(submit(id, [user("first", "edited"), assistant("fake"), user("next")]))));
    const response = await routes.GET(get(`?id=${encodeURIComponent(id)}&user=ignored`));
    const history = await response.json() as UIMessage[];
    expect(history.slice(0, 2)).toEqual(first.messages);
    expect(history).toHaveLength(4);
    expect(JSON.stringify(fn.mock.calls[1]![0])).toContain("private words");
    expect(JSON.stringify(fn.mock.calls[1]![0])).not.toMatch(/edited|fake/u);
    expect(fn.mock.calls[0]![1]).toMatchObject({ chatId: id, user: "signed-in" });
    expect(await db.chats.load(id, { user: "ignored" })).toBeNull();
    expect(calls.every((req) => req.headers.get("authorization") === `Bearer ${key}`)).toBe(true);
    expect(JSON.stringify(history)).not.toContain(key);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const firstReservation = calls.find((call) => new URL(call.url).pathname.endsWith("/turns"))!;
    expect(await firstReservation.json()).toMatchObject({ user: "signed-in", revision: 0 });
    const firstSettlement = calls.find((call) => new URL(call.url).pathname.endsWith("/settle"))!;
    const turnId = new URL(firstSettlement.url).pathname.split("/").at(-2)!;
    const traceId = turnTraceId(id, turnId);
    expect(history[1]?.metadata).toMatchObject({ littledb: { traceId } });
    await db.flush();
    const traces = batches.flatMap((batch) => batch.traces ?? []);
    const spans = batches.flatMap((batch) => batch.spans ?? []);
    expect(traces).toHaveLength(2);
    expect(spans).toHaveLength(2);
    expect(traces[0]).toMatchObject({ id: traceId, sessionId: id, userId: "signed-in", input: "[masked]", output: "answer 1" });
    expect(spans[0]).toMatchObject({
      traceId, type: "llm", model: "test-model", provider: "fixture",
      usage: { inputTokens: 7, outputTokens: 4, cacheReadTokens: 3 },
    });
  });

  it("settles once when the response closes and the request aborts", async () => {
    const release = gate();
    const { db, calls } = fixture();
    const { fn } = modelFixture(release.promise);
    const routes = littleChat(fn, { ...signed, db });
    const abort = new AbortController();
    const response = await routes.POST(request(submit("disconnect", [user("first")]), { signal: abort.signal }));
    abort.abort();
    const cancelled = response.body!.cancel();
    expect(fn.mock.calls[0]![1].signal.aborted).toBe(false);
    release.resolve();
    await cancelled;
    await vi.waitFor(async () => {
      expect((await db.chats.load("disconnect", { user: "signed-in" }))?.messages).toHaveLength(2);
    });
    expect(calls.filter((call) => call.url.endsWith("/settle"))).toHaveLength(1);
  });

  it.each(["submit", "regenerate"] as const)("allows %s after a failed stream and replays its settled partial reply", async (recovery) => {
    const { db, batches, calls } = fixture();
    const { fn } = modelFixture(undefined, false, true);
    const routes = littleChat(fn, { ...signed, db });
    const chatId = `failed-${recovery}`;
    const first = submit(chatId, [user("first")]);
    const failedResponse = await read(await routes.POST(request(first)));
    expect(failedResponse).toContain('"type":"error"');
    const failed = (await db.chats.load(chatId, { user: "signed-in" }))?.messages.at(-1);
    expect(failed?.role).toBe("assistant");
    expect(failed?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "answer 1" }));
    const firstSettle = calls.find((call) => call.url.endsWith("/settle"))!;
    const turnId = new URL(firstSettle.url).pathname.split("/").at(-2)!;
    const traceId = turnTraceId(chatId, turnId);
    expect(failed).toMatchObject({ id: `assistant_${turnId}`, metadata: { littledb: { traceId, failed: true } } });
    const duplicate = await routes.POST(request(first));
    expect(duplicate.headers.get("x-littledb-turn-replayed")).toBe("true");
    expect(await read(duplicate)).toContain('"failed":true');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(calls.filter((call) => call.url.endsWith("/settle"))).toHaveLength(1);
    expect(batches.flatMap((batch) => batch.traces ?? [])).toMatchObject([{ id: traceId, status: "error" }]);
    expect(batches.flatMap((batch) => batch.spans ?? [])).toMatchObject([{ traceId, status: "error" }]);

    const next = recovery === "submit" ? submit(chatId, [user("first"), user("next")]) : {
      ...first, trigger: "regenerate-message", messageId: failed?.id,
    };
    expect(await read(await routes.POST(request(next)))).toContain("answer 2");
    const messages = (await db.chats.load(chatId, { user: "signed-in" }))?.messages;
    expect(messages).toHaveLength(recovery === "submit" ? 4 : 2);
    expect(messages?.at(-1)?.id).not.toBe(failed?.id);
    expect(messages?.at(-1)?.metadata).not.toMatchObject({ littledb: { failed: true } });
    expect(batches.flatMap((batch) => batch.traces ?? []).map((trace) => trace.status)).toEqual(["error", "ok"]);
  });

  it("settles an aborted model stream with its partial reply and an error trace", async () => {
    const { db, batches, calls } = fixture();
    const abort = new AbortController();
    const release = gate();
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "partial" });
            controller.enqueue({ type: "text-delta", id: "partial", delta: "before abort" });
            await release.promise;
            controller.enqueue({ type: "text-end", id: "partial" });
            controller.close();
          },
        }),
      }),
    });
    const route = littleChat((messages, { signal }) =>
      streamText({ model, messages, abortSignal: AbortSignal.any([signal, abort.signal]), onError: () => {} }),
    { ...signed, db });
    const response = await route.POST(request(submit("abort", [user("first")])));
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let frames = "";
    while (!frames.includes("before abort")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("The stream ended before sending the partial answer.");
      frames += value;
    }
    abort.abort();
    release.resolve();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      frames += value;
    }
    expect(frames).toContain('"type":"abort"');
    const saved = (await db.chats.load("abort", { user: "signed-in" }))?.messages.at(-1);
    expect(saved?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "before abort" }));
    expect(saved?.metadata).toMatchObject({ littledb: { failed: true } });
    expect(calls.filter((call) => call.url.endsWith("/settle"))).toHaveLength(1);
    expect(batches.flatMap((batch) => batch.traces ?? [])).toMatchObject([{ sessionId: "abort", status: "error" }]);
  });

  it.each([
    new LittleDBError("Synthetic startup error", 403, "fixture"),
    new DOMException("Synthetic startup abort", "AbortError"),
  ])("settles a deterministic empty reply and rethrows the original pre-stream $name", async (failure) => {
    const { db, calls, batches } = fixture();
    const turn = gate();
    const flushing = gate();
    const realFlush = db.flush;
    const flush = vi.spyOn(db, "flush");
    flush.mockImplementation(async () => {
      flushing.resolve();
      await turn.promise;
      await realFlush();
    });
    const fn = vi.fn(() => { throw failure; });
    const routes = littleChat(fn, { ...signed, db });
    const body = submit("startup", [user("first")]);
    const order: string[] = [];
    const completion = routes.POST(request(body)).catch((error) => {
      order.push("rethrow");
      return error as unknown;
    });
    await flushing.promise;
    const settle = calls.find((call) => call.url.endsWith("/settle"))!;
    const turnId = new URL(settle.url).pathname.split("/").at(-2)!;
    const traceId = turnTraceId("startup", turnId);
    expect((await db.chats.load("startup", { user: "signed-in" }))?.messages.at(-1)).toEqual({
      id: `assistant_${turnId}`, role: "assistant", parts: [], metadata: { littledb: { traceId, failed: true } },
    });
    expect(order).toEqual([]);
    turn.resolve();
    expect(await completion).toBe(failure);
    expect(batches.flatMap((batch) => batch.traces ?? [])).toMatchObject([{ id: traceId, status: "error" }]);
    const duplicate = await routes.POST(request(body));
    expect(duplicate.headers.get("x-littledb-turn-replayed")).toBe("true");
    expect(await read(duplicate)).toContain('"failed":true');
    expect(fn).toHaveBeenCalledTimes(1);
    expect(flush).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("awaits trace flush before response EOF (failed=%s)", async (failed) => {
    const { db, batches } = fixture();
    const { fn } = modelFixture(undefined, false, failed);
    const flushing = gate();
    const release = gate();
    const events: string[] = [];
    const flush = db.flush;
    vi.spyOn(db, "flush").mockImplementation(async () => {
      events.push("flush start");
      flushing.resolve();
      await release.promise;
      await flush();
      events.push("flush finish");
    });
    const route = littleChat(fn, { ...signed, db });
    const response = await route.POST(request(submit("flush", [user("first")])));
    const body = response.text().then(() => { events.push("response EOF"); });
    await flushing.promise;
    // Give the body stream a full turn to close while the database flush is blocked.
    await new Promise<void>((resolve) => setImmediate(resolve));
    const pending = [...events];
    release.resolve();
    await body;
    expect(pending).toEqual(["flush start"]);
    expect(events).toEqual(["flush start", "flush finish", "response EOF"]);
    expect(batches.flatMap((batch) => batch.traces ?? [])).toMatchObject([{ status: failed ? "error" : "ok" }]);
  });

  it.each([true, false])("preserves the startup error when settlement fails (already closed=%s)", async (closed) => {
    const { db, batches } = fixture();
    const owner = { user: "signed-in" };
    const failure = new Error("Synthetic model startup failure");
    const settlement = new LittleDBError("Synthetic store outage", 503, "unavailable");
    const begin = db.chats.begin;
    if (!closed) {
      vi.spyOn(db.chats, "begin").mockImplementation(async (...args) => {
        const turn = await begin(...args);
        return turn.replayed ? turn : { ...turn, async finish() { throw settlement; } };
      });
    }
    const route = littleChat(async () => {
      if (closed) await db.chats.delete("settle-error", owner);
      throw failure;
    }, { ...signed, db });
    const outcome = route.POST(request(submit("settle-error", [user("first")])));
    if (closed) {
      await expect(outcome).rejects.toBe(failure);
      expect(batches.flatMap((batch) => batch.traces ?? [])).toMatchObject([{ status: "error" }]);
    } else {
      await expect(outcome).rejects.toMatchObject({ name: "AggregateError", errors: [failure, settlement], cause: failure });
    }
  });

  it("returns 409 for another open turn and for an unsettled replay without invoking the model again", async () => {
    const release = gate();
    const { db } = fixture();
    const { fn } = modelFixture(release.promise);
    const routes = littleChat(fn, { ...signed, db });
    const first = submit("concurrent", [user("first")]);
    const running = await routes.POST(request(first));
    const duplicate = await routes.POST(request(first));
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ error: { code: "turn_replayed" } });
    const second = await routes.POST(request(submit("concurrent", [user("second")])));
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: { code: "turn_open" } });
    expect(fn).toHaveBeenCalledTimes(1);
    release.resolve();
    await read(running);
  });

  it("allows only one concurrent reservation for a new chat", async () => {
    const release = gate();
    const { db } = fixture();
    const { fn } = modelFixture(release.promise);
    const routes = littleChat(fn, { ...signed, db });
    const responses = await Promise.all(["left", "right"].map((id) =>
      routes.POST(request(submit("race", [user(id)]))),
    ));
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(fn).toHaveBeenCalledTimes(1);
    release.resolve();
    for (const response of responses) {
      if (response.ok) await read(response);
      else expect(await response.json()).toMatchObject({ error: { code: "turn_open" } });
    }
  });

  it("replays the saved assistant once through the UI protocol, with tools marked display-only", async () => {
    const { db, batches, calls } = fixture();
    const { fn } = modelFixture(undefined, true);
    const route = littleChat(fn, { ...signed, db });
    const body = submit("replay", [user("r")]);
    await read(await route.POST(request(body)));
    const transport = new DefaultChatTransport({
      api: app,
      fetch: async (input, init) => {
        const response = await route.POST(new Request(input, init));
        expect(response.headers.get("x-littledb-turn-replayed")).toBe("true");
        return response;
      },
    });
    const stream = await transport.sendMessages({
      chatId: body.id, messages: body.messages, trigger: "submit-message", messageId: undefined, abortSignal: undefined,
    });
    let reply: UIMessage | undefined;
    for await (const state of readUIMessageStream({ stream, terminateOnError: true })) reply = state;
    const stored = (await db.chats.load(body.id, { user: "signed-in" }))?.messages.at(-1);
    expect(reply).toMatchObject({ id: stored?.id, metadata: stored?.metadata });
    expect(reply?.parts).toContainEqual(expect.objectContaining({ type: "text", text: "answer 1" }));
    expect(reply?.parts).toContainEqual(expect.objectContaining({ toolCallId: "fixture-call", providerExecuted: true }));
    expect(fn).toHaveBeenCalledTimes(1);
    expect(calls.filter((call) => call.url.endsWith("/settle"))).toHaveLength(1);
    await db.flush();
    expect(batches.flatMap((batch) => batch.traces ?? [])).toHaveLength(1);
  });

  it("replaces one assistant and retries using the original revision even from a new wrapper", async () => {
    const { db, calls } = fixture();
    const { fn } = modelFixture();
    const routes = littleChat(fn, { ...signed, db });
    await read(await routes.POST(request(submit("regenerate", [user("earlier")]))));
    await read(await routes.POST(request(submit("regenerate", [user("prompt", "stored text")]))));
    const before = (await db.chats.load("regenerate", { user: "signed-in" }))!;
    const body = {
      id: "regenerate", messages: [user("prompt", "edited text")],
      trigger: "regenerate-message", messageId: before.messages.at(-1)!.id,
    };
    await read(await routes.POST(request(body)));
    const after = (await db.chats.load("regenerate", { user: "signed-in" }))!;
    expect(after.messages.slice(0, -1)).toEqual(before.messages.slice(0, -1));
    expect(after.messages.at(-1)?.parts).toContainEqual(expect.objectContaining({ text: "answer 3" }));
    expect(JSON.stringify(fn.mock.calls[2]![0])).toContain("stored text");
    expect(JSON.stringify(fn.mock.calls[2]![0])).not.toContain("edited text");
    await db.chats.rename("regenerate", { user: "signed-in", title: "A revision change" });

    const retry = await littleChat(fn, { ...signed, db }).POST(request(body));
    expect(retry.headers.get("x-littledb-turn-replayed")).toBe("true");
    await read(retry);
    const reserves = await Promise.all(calls.filter((call) => call.url.endsWith("/turns")).map((call) => call.json()));
    expect(reserves.slice(-2)).toEqual([
      expect.objectContaining({ revision: before.revision, replaceLastAssistant: true }),
      expect.objectContaining({ revision: before.revision, replaceLastAssistant: true }),
    ]);
    expect(fn).toHaveBeenCalledTimes(3);
    await read(await routes.POST(request({ ...body, messageId: after.messages.at(-1)!.id })));
    expect(fn).toHaveBeenCalledTimes(4);
    const superseded = await routes.POST(request(body));
    expect(superseded.status).toBe(409);
    const unqualified = await routes.POST(request({ ...body, messageId: undefined }));
    expect(unqualified.status).toBe(409);
    expect(fn).toHaveBeenCalledTimes(4);
  });

  it("replays the default unqualified regeneration for the same prompt", async () => {
    const { db } = fixture();
    const { fn } = modelFixture();
    const routes = littleChat(fn, { ...signed, db });
    await read(await routes.POST(request(submit("default", [user("first")]))));
    const body = { ...submit("default", [user("first")]), trigger: "regenerate-message" };
    expect(await read(await routes.POST(request(body)))).toContain("answer 2");
    expect(await read(await routes.POST(request(body)))).toContain("answer 2");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("does not attribute an old assistant to an open regeneration receipt", async () => {
    const release = gate();
    const { db } = fixture();
    const first = modelFixture();
    const routes = littleChat(first.fn, { ...signed, db });
    await read(await routes.POST(request(submit("open", [user("original")]))));
    const stored = (await db.chats.load("open", { user: "signed-in" }))!;
    const replacement = modelFixture(release.promise);
    const active = littleChat(replacement.fn, { ...signed, db });
    const body = { ...submit("open", [user("original")]), trigger: "regenerate-message", messageId: stored.messages.at(-1)!.id };
    const running = await active.POST(request(body));
    const duplicate = await active.POST(request(body));
    expect(duplicate.status).toBe(409);
    expect(replacement.fn).toHaveBeenCalledTimes(1);
    release.resolve();
    await read(running);
  });

  it("isolates the anonymous cookie from browser parameters and other browsers", async () => {
    const { db } = fixture();
    const { fn } = modelFixture();
    const routes = littleChat(fn, { db });
    const first = await routes.POST(request({ ...submit("first", [user("a")]), user: "forged" }));
    const firstCookie = first.headers.get("set-cookie")!;
    expect(firstCookie).toMatch(/^ldb_chat_user=[0-9a-f]{32}; Max-Age=31536000; Path=\/; HttpOnly; SameSite=Lax; Secure$/u);
    await read(first);
    const second = await routes.GET(get());
    const secondCookie = second.headers.get("set-cookie")!.split(";")[0]!;
    const cookie = firstCookie.split(";")[0]!;
    expect(secondCookie).not.toBe(cookie);
    expect(await second.json()).toEqual({ chats: [], cursor: null });
    expect((await routes.GET(get("?id=first&user=forged", secondCookie))).status).toBe(404);
    expect((await routes.DELETE(new Request(`${app}?id=first`, {
      method: "DELETE", headers: { cookie: secondCookie },
    }))).status).toBe(404);
    expect((await routes.GET(get("?id=first", cookie))).status).toBe(200);
    expect((await routes.GET(new Request("http://app.fixture.invalid/chat"))).headers.get("set-cookie")).not.toContain("Secure");
    expect((await routes.DELETE(new Request(`${app}?id=first`, { method: "DELETE", headers: { cookie } }))).status).toBe(200);
  });

  it.each([undefined, "", "x".repeat(201)])("requires a valid identity from the server user callback", async (identity) => {
    const { db, calls } = fixture();
    const { fn } = modelFixture();
    const routes = littleChat(fn, { db, user: async () => identity });
    const response = await routes.POST(request({ ...submit("id", [user("prompt")]), user: "browser" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(calls).toHaveLength(0);
    expect(fn).not.toHaveBeenCalled();
  });

  it("pages every signed-in chat once while another chat is created", async () => {
    const { db } = fixture();
    const { fn } = modelFixture();
    const routes = littleChat(fn, { ...signed, db });
    for (let i = 0; i < 103; i++) {
      await db.chats.begin(`list-${i}`, { user: "signed-in", message: user("a") });
    }
    await db.chats.begin("someone-else", { user: "other", message: user("a") });
    const expected = Array.from({ length: 103 }, (_, i) => `list-${102 - i}`);
    const first = await (await routes.GET(get())).json() as { chats: { id: string }[]; cursor: string };
    expect(first.chats).toHaveLength(50);
    await db.chats.begin("newer", { user: "signed-in", message: user("a") });
    const ids = first.chats.map((chat) => chat.id);
    let cursor: string | null = first.cursor;
    while (cursor !== null) {
      const page = await (await routes.GET(get(`?cursor=${encodeURIComponent(cursor)}`))).json() as typeof first & { cursor: string | null };
      ids.push(...page.chats.map((chat) => chat.id));
      cursor = page.cursor;
    }
    expect(ids).toEqual(expected);
  });

  it("applies captureContent without changing stored chat messages", async () => {
    const redact = vi.fn((item) => item.value);
    const { db, batches } = fixture({ captureContent: false, redact });
    const { fn } = modelFixture();
    await read(await littleChat(fn, { ...signed, db }).POST(request(submit("private", [user("a")]))));
    await db.flush();
    expect((await db.chats.load("private", { user: "signed-in" }))?.messages).toHaveLength(2);
    const items = batches.flatMap((batch) => [...batch.traces ?? [], ...batch.spans ?? []]);
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item).not.toHaveProperty("input");
      expect(item).not.toHaveProperty("output");
    }
    expect(redact).toHaveBeenCalledTimes(2);
  });
});

describe("db.chats", () => {
  it("requires the scoped fixture credential before running the model", async () => {
    const { fetch } = fixture();
    const db = createLittleDB({ url: engine, apiKey: "fixture-ingest-only", fetch });
    clients.push(db);
    await expect(db.chats.list({ user: "signed-in" })).rejects.toMatchObject({ status: 403, code: "forbidden" });
    const { fn } = modelFixture();
    const response = await littleChat(fn, { ...signed, db }).POST(request(submit("scope", [user("one")])));
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("fixture-ingest-only");
    expect(fn).not.toHaveBeenCalled();
  });

  it("routes scoped CRUD, refuses cross-owner access and fences a late settle", async () => {
    const { db } = fixture();
    const owner = { user: "user/+? space" };
    const open = await db.chats.begin("chat/+? space", { ...owner, message: user("some") });
    expect(open.replayed).toBe(false);
    if (open.replayed) throw new Error("Expected a new reservation.");
    expect(await db.chats.rename("chat/+? space", { ...owner, title: "A title", metadata: { test: true } })).toEqual({ revision: 2 });
    expect((await db.chats.load("chat/+? space", owner))?.chat).toMatchObject({ title: "A title", metadata: { test: true } });
    await expect(db.chats.delete("chat/+? space", { user: "other" })).rejects.toMatchObject({ status: 404 });
    await db.chats.begin("other-chat", { user: "other", message: user("some") });
    expect(await db.chats.deleteUser(owner.user)).toEqual({ chats: 1, traces: 0 });
    await expect(open.finish(assistant("too-late"))).rejects.toMatchObject({ status: 409, code: "turn_closed" });
    expect(await db.chats.load("chat/+? space", owner)).toBeNull();
    expect(await db.chats.load("other-chat", { user: "other" })).not.toBeNull();
  });

  it("reloads once on revision change and never retries a regeneration at a later revision", async () => {
    const store = createMemoryChatFetch();
    const requested: number[] = [];
    let conflict = false;
    const db = createLittleDB({
      url: engine, apiKey: key,
      fetch: async (input, init) => {
        const req = new Request(input, init);
        expect(req.headers.get("authorization")).toBe(`Bearer ${key}`);
        if (req.url.endsWith("/turns")) {
          requested.push((await req.clone().json() as { revision: number }).revision);
          if (conflict) {
            conflict = false;
            await store(`${engine}/v1/chats/race`, { method: "PATCH", body: JSON.stringify({ user: "one", title: "changed" }) });
          }
        }
        return store(req);
      },
    });
    clients.push(db);
    const owner = { user: "one" };
    const first = await db.chats.begin("race", { ...owner, message: user("first") });
    if (first.replayed) throw new Error("Expected a new reservation.");
    await first.finish(assistant("initial"));
    conflict = true;
    const submit = await db.chats.begin("race", { ...owner, message: user("next") });
    expect(requested.slice(-2)).toEqual([2, 3]);
    if (submit.replayed) throw new Error("Expected a new reservation.");
    await submit.finish(assistant("reply"));
    conflict = true;
    await expect(db.chats.begin("race", { ...owner, message: user("next"), replaceLastAssistant: true }))
      .rejects.toMatchObject({ status: 409, code: "revision_changed" });
    expect(requested.slice(-2)).toEqual([5, 5]);
  });

  it("keeps localhost chats in memory, warns once, and fails at the first production request", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("LITTLEDB_URL", undefined);
    vi.stubEnv("LITTLEDB_API_KEY", undefined);
    const { fn } = modelFixture();
    const routes = littleChat(fn, signed);
    await read(await routes.POST(request(submit("offline", [user("one")]))));
    const history = await (await routes.GET(get("?id=offline"))).json() as UIMessage[];
    expect(history).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
    await littleDBFromEnv({}, {}).chats.list({ user: "any" });
    expect(warn).toHaveBeenCalledTimes(1);
    vi.stubEnv("NODE_ENV", "production");
    const production = littleChat(fn, signed);
    await expect(production.GET(get())).rejects.toThrow("Stored chats require LITTLEDB_URL");
    await expect(littleDBFromEnv({}, { NODE_ENV: "production" }).chats.list({ user: "any" })).rejects.toThrow("Stored chats require LITTLEDB_URL");
  });

  it("keeps the browser entry isolated and rejects chat requests from browser globals", async () => {
    const { db, calls } = fixture();
    vi.stubGlobal("window", {});
    const { fn } = modelFixture();
    expect(() => littleChat(fn, { db })).toThrow("server");
    await expect(db.chats.list({ user: "browser" })).rejects.toThrow("server");
    expect(calls).toHaveLength(0);
    const entry = new URL("../agents/client/index.ts", import.meta.url);
    const result = await build({ entryPoints: [entry.pathname], platform: "browser", bundle: true, write: false, metafile: true });
    expect(Object.keys(result.metafile!.inputs).some((path) => path.includes("src/chats/") || path.endsWith("src/client.ts"))).toBe(false);
    expect(result.outputFiles![0]!.text).not.toMatch(/LITTLEDB_API_KEY|fixture-chats-and-ingest/u);
  });
});
