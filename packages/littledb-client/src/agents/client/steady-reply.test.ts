import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { littleAgent, type LittleAgentError } from "./index.js";

const connection = "https://agents.example/c/lc_steady";
const user = "fixture-user-token";
const encoder = new TextEncoder();
const event = (chunk: UIMessageChunk) => `data: ${JSON.stringify(chunk)}\n\n`;
const DONE = "data: [DONE]\n\n";

/** Two steps, with a page's tool, a tool of the agent, reasoning, a source and some text. */
const reply: UIMessageChunk[] = [
  { type: "start", messageId: "assistant-1" },
  { type: "start-step" },
  { type: "reasoning-start", id: "r" },
  { type: "reasoning-delta", id: "r", delta: "The person " },
  { type: "reasoning-delta", id: "r", delta: "wants a note." },
  { type: "reasoning-end", id: "r" },
  { type: "tool-input-start", toolCallId: "call-1", toolName: "showNote", dynamic: true },
  { type: "tool-input-delta", toolCallId: "call-1", inputTextDelta: '{"text":' },
  { type: "tool-input-delta", toolCallId: "call-1", inputTextDelta: '"Hi"}' },
  { type: "tool-input-available", toolCallId: "call-1", toolName: "showNote", input: { text: "Hi" }, dynamic: true },
  { type: "tool-output-available", toolCallId: "call-1", output: "shown", dynamic: true },
  { type: "tool-input-available", toolCallId: "call-2", toolName: "search", input: { q: "notes" }, dynamic: true, providerExecuted: true },
  { type: "tool-output-available", toolCallId: "call-2", output: ["a", "b"], dynamic: true, providerExecuted: true },
  { type: "finish-step" },
  { type: "start-step" },
  { type: "source-url", sourceId: "s", url: "https://example.com/", title: "Example" },
  { type: "data-seen", data: { count: 1 } },
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: "I " },
  { type: "text-delta", id: "t", delta: "showed " },
  { type: "text-delta", id: "t", delta: "the note." },
  { type: "text-end", id: "t" },
  { type: "finish-step" },
  { type: "finish", finishReason: "stop", messageMetadata: { littledb: { traceId: "tr_1" } } },
];

/** What a connection does after its text: it ends, breaks, or stays open without a word. */
type After = "ends" | "breaks" | "stays";
function carrying(text: string, after: After = "ends", signal?: AbortSignal): Response {
  const bytes = encoder.encode(text);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener("abort", () => controller.error(signal.reason), { once: true });
      // Events don't come one to a read.
      for (let at = 0; at < bytes.length; at += 57) controller.enqueue(bytes.slice(at, at + 57));
      if (after === "ends") controller.close();
    },
    pull(controller) {
      if (after === "breaks") controller.error(new TypeError("terminated"));
    },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
}

/** A page with one message under way. `streams` answers its first request, and then each time that it comes back. */
function page(streams: readonly ((request: Request) => Response | Promise<Response>)[], history: readonly unknown[] | (() => Response) = []) {
  const asked: string[] = [];
  const results: unknown[] = [];
  const stops: unknown[] = [];
  let next = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = request.url.slice(connection.length);
    if (path.endsWith("/tool-results")) {
      results.push(await request.json());
      return Response.json({ delivered: true });
    }
    if (path.endsWith("/stop")) {
      stops.push(await request.json());
      return Response.json({});
    }
    asked.push(`${request.method} ${path}`);
    if (path === "/chats/chat-1") return typeof history === "function" ? history() : Response.json({ messages: history });
    const answer = streams[Math.min(next++, streams.length - 1)]!;
    return answer(request);
  };
  const showNote = vi.fn(() => "shown");
  const agent = littleAgent(connection, { user, fetch });
  const transport = agent.transport({ tools: { showNote } });
  return { asked, results, stops, showNote, agent, transport, send: (abortSignal?: AbortSignal) => transport.sendMessages({
    chatId: "chat-1", messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Show the note." }] }],
    trigger: "submit-message", messageId: undefined, abortSignal,
  }) };
}

const AGAIN = "GET /chats/chat-1/stream?cursor=0&message=user-1";

async function chunksOf(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
  const chunks: UIMessageChunk[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return chunks;
}

async function messageOf(chunks: readonly UIMessageChunk[]): Promise<UIMessage | undefined> {
  let message: UIMessage | undefined;
  const stream = new ReadableStream<UIMessageChunk>({ start(controller) { for (const chunk of chunks) controller.enqueue(chunk); controller.close(); } });
  for await (const update of readUIMessageStream({ stream, terminateOnError: true })) message = update;
  return message;
}

/** Reads to the end, however long the page waits in between. */
async function settled<T>(reading: Promise<T>): Promise<T> {
  let over = false;
  void reading.then(() => { over = true; }, () => { over = true; });
  while (!over) await vi.advanceTimersByTimeAsync(1_000);
  return reading;
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] }); });
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const whole = reply.map(event).join("") + DONE;
const inHistory = async () => [
  { id: "user-1", role: "user", parts: [{ type: "text", text: "Show the note." }] }, await messageOf(reply),
];
/** Every end of an event, and a place inside each. */
const places = reply.flatMap((_, index) => {
  const before = reply.slice(0, index).map(event).join("").length;
  return [before, before + 9];
});

describe("a reply whose connection breaks", () => {
  it.each(["breaks", "ends"] as const)("goes on with nothing twice and nothing missing when it %s anywhere", async (after) => {
    const expected = await messageOf(reply);
    for (const place of places) {
      const { send, asked, showNote, results } = page([() => carrying(whole.slice(0, place), after), () => carrying(whole)]);
      const chunks = await settled(send().then(chunksOf));
      expect(await messageOf(chunks), `cut at ${place}`).toEqual(expected);
      expect(chunks.filter(({ type }) => type.endsWith("-delta")).length).toBeLessThanOrEqual(reply.length);
      expect(asked).toEqual(["POST /chat", AGAIN]);
      expect(showNote).toHaveBeenCalledTimes(1);
      expect(results).toEqual([{ toolCallId: "call-1", output: "shown" }]);
    }
  });

  it("takes the rest from the chat when the reply is over by then", async () => {
    const history = await inHistory();
    const expected = await messageOf(reply);
    for (const place of places) {
      const { send, asked, showNote } = page([() => carrying(whole.slice(0, place), "breaks"), () => new Response(null, { status: 204 })], history);
      const message = await messageOf(await settled(send().then(chunksOf)));
      // A call that the page only heard of afterwards is there to be shown, and not to be run.
      const ranIt = showNote.mock.calls.length === 1;
      expect(showNote.mock.calls.length, `cut at ${place}`).toBe(place > whole.indexOf('{"type":"tool-output-available","toolCallId":"call-1"') - 7 ? 1 : 0);
      expect(message?.parts.map((part) => "toolCallId" in part && part.toolCallId === "call-1" && !ranIt ? { ...part, providerExecuted: undefined } : part))
        .toEqual(expected?.parts.map((part) => "toolCallId" in part && part.toolCallId === "call-1" && !ranIt ? { ...part, providerExecuted: undefined } : part));
      expect(message?.metadata).toEqual(expected?.metadata);
      expect(asked).toEqual(["POST /chat", AGAIN, "GET /chats/chat-1"]);
    }
  });

  it("runs a tool that it missed when the agent still waits for it, and only then", async () => {
    const start = [{ type: "start", messageId: "assistant-1" }, { type: "start-step" }] satisfies UIMessageChunk[];
    const call = (toolCallId: string, seen: boolean): UIMessageChunk =>
      ({ type: "tool-input-available", toolCallId, toolName: "showNote", input: {}, dynamic: true, ...(seen ? { providerExecuted: true } : {}) });
    const { send, results } = page([
      () => carrying(start.map(event).join(""), "breaks"),
      () => carrying([...start, call("gone", true), call("waits", false), { type: "finish" } as const].map(event).join("") + DONE),
    ]);
    await settled(send().then(chunksOf));
    expect(results).toEqual([{ toolCallId: "waits", output: "shown" }]);
  });

  it("does the same for chat() and for a page that came back to a running reply", async () => {
    const cut = whole.slice(0, whole.indexOf("showed "));
    const first = page([() => carrying(cut, "breaks"), () => carrying(whole)]);
    const chat = first.agent.chat({ id: "chat-1" });
    await settled(chat.send("Show the note."));
    expect(chat).toMatchObject({ status: "ready", error: undefined });
    expect(chat.messages.at(-1)?.parts.at(-1)).toMatchObject({ type: "text", text: "I showed the note.", state: "done" });

    const second = page([() => carrying(cut, "breaks"), () => carrying(whole)]);
    const stream = await second.transport.reconnectToStream({ chatId: "chat-1" });
    expect(await messageOf(await settled(chunksOf(stream!)))).toEqual(await messageOf(reply));
    expect(second.asked).toEqual(["GET /chats/chat-1/stream?cursor=0", "GET /chats/chat-1/stream?cursor=0"]);
    expect(second.showNote).not.toHaveBeenCalled();
  });

  it("goes through several breaks, and doesn't hurry after ones in a row", async () => {
    const expected = await messageOf(reply);
    const at: number[] = [];
    const streams = Array.from({ length: 8 }, (_, count) => () => {
      at.push(Date.now());
      return carrying(whole.slice(0, 200 + count * 20), "breaks");
    });
    const { send } = page([...streams, () => carrying(whole)]);
    expect(await messageOf(await settled(send().then(chunksOf)))).toEqual(expected);
    expect(at[1]! - at[0]!).toBeLessThan(1_000);
    expect(at[7]! - at[6]!).toBeGreaterThanOrEqual(1_000);
  });
});

describe("a page that can't reach its agent", () => {
  const cut = whole.slice(0, whole.indexOf("showed "));
  const broken = () => carrying(cut, "breaks");

  it("tries again while the connection is away or the agent can't answer", async () => {
    let tries = 0;
    const { send } = page([broken, () => {
      if (++tries < 4) throw new TypeError("Failed to fetch");
      return tries < 8 ? Response.json({ error: "This reply goes on in a moment." }, { status: 503 }) : carrying(whole);
    }]);
    expect(await messageOf(await settled(send().then(chunksOf)))).toEqual(await messageOf(reply));
    expect(tries).toBe(8);
  });

  it("finds the reply when the connection broke before it began", async () => {
    const lost = () => { throw new TypeError("Failed to fetch"); };
    const runs = page([lost, lost, () => carrying(whole)]);
    expect(await messageOf(await settled(runs.send().then(chunksOf)))).toEqual(await messageOf(reply));
    expect(runs.asked).toEqual(["POST /chat", AGAIN, AGAIN]);
    expect(runs.showNote).toHaveBeenCalledTimes(1);

    const over = page([lost, () => new Response(null, { status: 204 })], await inHistory());
    expect((await messageOf(await settled(over.send().then(chunksOf))))?.parts.at(-1)).toMatchObject({ text: "I showed the note." });
  });

  it("finds the reply of a new chat whose first message is still on its way", async () => {
    const lost = () => { throw new TypeError("Failed to fetch"); };
    const none = () => new Response(null, { status: 204 });
    const { send } = page([lost, none, none, () => carrying(whole)], () => Response.json({ error: "No such chat." }, { status: 404 }));
    expect(await messageOf(await settled(send().then(chunksOf)))).toEqual(await messageOf(reply));
  });

  it("says soon that a message was not sent, or that its answer is to come once more", async () => {
    const lost = () => { throw new TypeError("Failed to fetch"); };
    const from = Date.now();
    await expect(settled(page([lost]).send())).rejects.toThrow("Failed to fetch");
    const none = () => new Response(null, { status: 204 });
    await expect(settled(page([lost, none]).send())).rejects.toThrow("Failed to fetch");
    const elsewhere = () => Response.json({ error: "No agent at this URL." }, { status: 404 });
    await expect(settled(page([lost, elsewhere]).send())).rejects.toThrow("Failed to fetch");
    const { transport } = page([lost, none], await inHistory());
    await expect(settled(transport.sendMessages({
      chatId: "chat-1", messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Show the note." }] }],
      trigger: "regenerate-message", messageId: "assistant-1", abortSignal: undefined,
    }))).rejects.toThrow("Failed to fetch");
    expect(Date.now() - from).toBeLessThan(60_000);
    const refused = page([() => Response.json({ error: "Too many." }, { status: 429 })]);
    await expect(refused.send()).rejects.toMatchObject({ status: 429 });
    expect(refused.asked).toEqual(["POST /chat"]);
  });

  it("gives up after some minutes, with what broke the connection", async () => {
    const from = Date.now();
    const { send, asked } = page([broken, () => { throw new TypeError("Failed to fetch"); }]);
    await expect(settled(send().then(chunksOf))).rejects.toThrow("terminated");
    expect(Date.now() - from).toBeGreaterThan(2 * 60_000);
    expect(Date.now() - from).toBeLessThan(7 * 60_000);
    expect(asked.length).toBeLessThan(50);
  });

  it("waits for as long as its device is offline, and comes back at once", async () => {
    const device = new EventTarget();
    const navigator = { onLine: false };
    vi.stubGlobal("navigator", navigator);
    vi.stubGlobal("addEventListener", device.addEventListener.bind(device));
    vi.stubGlobal("removeEventListener", device.removeEventListener.bind(device));
    const { send, asked } = page([broken, () => {
      if (!navigator.onLine) throw new TypeError("Failed to fetch");
      return carrying(whole);
    }]);
    const reading = send().then(chunksOf);
    await vi.advanceTimersByTimeAsync(3_600_000);
    const before = asked.length;
    navigator.onLine = true;
    device.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(asked.length).toBe(before + 1);
    expect(await messageOf(await settled(reading))).toEqual(await messageOf(reply));
  });

  it("ends with the agent's answer when that is no", async () => {
    const { send, asked } = page([broken, () => Response.json({ error: "Sign in again." }, { status: 401 })]);
    await expect(settled(send().then(chunksOf))).rejects.toMatchObject({ name: "LittleAgentError", status: 401, message: "Sign in again." } satisfies Partial<LittleAgentError>);
    expect(asked).toHaveLength(2);
  });

  it("waits for the end of a reply that is too long to be repeated", async () => {
    let tries = 0;
    const { send } = page([broken, () => ++tries < 60 ? Response.json({ error: "Reload the chat history." }, { status: 409 }) : new Response(null, { status: 204 })],
      await inHistory());
    const message = await messageOf(await settled(send().then(chunksOf)));
    expect(message?.parts.at(-1)).toMatchObject({ type: "text", text: "I showed the note." });
  });

  it("ends as before when the agent knows no such reply, or has another one", async () => {
    const nothing = page([broken, () => new Response(null, { status: 204 })]);
    await expect(settled(nothing.send().then(chunksOf))).rejects.toThrow("terminated");
    const other = page([broken, () => carrying(whole.replace("assistant-1", "assistant-2"))]);
    await expect(settled(other.send().then(chunksOf))).rejects.toThrow("terminated");
    // The stream only ended, as from a service that doesn't say that a reply is over.
    const quiet = page([() => carrying(cut), () => Response.json({ error: "Not found." }, { status: 404 })]);
    expect(await settled(quiet.send().then(chunksOf))).toHaveLength(19);
  });

  it("notices a connection that died without a word, and leaves a quiet one alone", async () => {
    const dead = page([() => carrying(cut, "stays"), () => carrying(whole)]);
    expect(await messageOf(await settled(dead.send().then(chunksOf)))).toEqual(await messageOf(reply));

    const said = reply.slice(0, 19).map(event).join("");
    const quiet = page([() => {
      let beats = 0;
      return new Response(new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (beats === 0) controller.enqueue(encoder.encode(said));
          else if (beats === 20) { controller.enqueue(encoder.encode(whole.slice(said.length))); controller.close(); }
          else { await new Promise((resolve) => setTimeout(resolve, 30_000)); controller.enqueue(encoder.encode(": heartbeat\n\n")); }
          beats++;
        },
      }, { highWaterMark: 0 }));
    }]);
    expect(await messageOf(await settled(quiet.send().then(chunksOf)))).toEqual(await messageOf(reply));
    expect(quiet.asked).toEqual(["POST /chat"]);
  });

  it("stops waiting when the person stops the reply or the page lets go of it", async () => {
    const away = () => { throw new TypeError("Failed to fetch"); };
    const { send, stops, asked } = page([broken, away]);
    const stop = new AbortController();
    const reading = send(stop.signal).then(chunksOf);
    const ended = expect(reading).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(20_000);
    stop.abort();
    await ended;
    expect(stops).toEqual([{ messageId: "user-1" }]);
    const before = asked.length;

    const left = page([broken, away]);
    const reader = (await left.send()).getReader();
    for (let count = 0; count < 19; count++) await reader.read();
    const waiting = reader.read();
    await vi.advanceTimersByTimeAsync(20_000);
    await reader.cancel();
    await expect(waiting).resolves.toMatchObject({ done: true });
    const count = left.asked.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(left.asked).toHaveLength(count);
    expect(asked).toHaveLength(before);
    expect(left.stops).toEqual([]);
  });
});
