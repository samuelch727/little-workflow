import { createUIMessageStreamResponse, readUIMessageStream, simulateReadableStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { littleAgent, LittleAgentError, MessageBuilder, type AgentTrigger, type AgentWorkflow, type AgentWorkflowDetails, type ChatPage, type ChatSummary, type ChatUpdate, toolContent } from "./index.js";
import { MAX_TOOL_INPUT_PREVIEW_LENGTH } from "./partial-json.js";
import { PARAMS_REFRESH_CHUNK_TYPE, type ParamsRefreshChunk } from "../protocol.js";

const connection = "https://agent.example/c/lc_test";
const user = "anon:fake-user";

describe("streamed tool input previews", () => {
  it("handles split escapes and keeps the previous preview after malformed JSON", () => {
    const builder = new MessageBuilder("assistant");
    const toolCallId = "note";
    const push = (inputTextDelta: string) => builder.apply({ type: "tool-input-delta", toolCallId, inputTextDelta });
    builder.apply({ type: "tool-input-start", toolCallId, toolName: "show_note" });
    push('{"text":"A\\');
    expect(builder.message.parts[0]).toMatchObject({ input: { text: "A" } });
    push("u26");
    expect(builder.message.parts[0]).toMatchObject({ input: { text: "A" } });
    push('03\\", B","flag":tr');
    expect(builder.message.parts[0]).toMatchObject({ input: { text: 'A☃", B' } });
    push('ue,"count":-2e-');
    expect(builder.message.parts[0]).toMatchObject({ input: { text: 'A☃", B', flag: true, count: -2 } });
    push("1");
    const preview = builder.message.parts[0];
    expect(preview).toMatchObject({ input: { text: 'A☃", B', flag: true, count: -0.2 } });
    expect(() => push(', "bad": ]')).not.toThrow();
    expect(builder.message.parts[0]).toEqual(preview);
  });

  it.each([
    ["oversized", "a".repeat(MAX_TOOL_INPUT_PREVIEW_LENGTH)],
    ["over-nested", '","details":' + "[".repeat(65)],
  ])("retains the last preview for %s input and accepts the authoritative input", (_, delta) => {
    const builder = new MessageBuilder("assistant");
    const toolCallId = "note";
    builder.apply({ type: "tool-input-start", toolCallId, toolName: "show_note" });
    builder.apply({ type: "tool-input-delta", toolCallId, inputTextDelta: '{"text":"Preview' });
    builder.apply({ type: "tool-input-delta", toolCallId, inputTextDelta: delta });
    expect(builder.message.parts).toEqual([
      { type: "tool-show_note", toolCallId, state: "input-streaming", input: { text: "Preview" } },
    ]);
    const input = { text: "Final" };
    builder.apply({ type: "tool-input-available", toolCallId, toolName: "show_note", input });
    expect(builder.message.parts).toEqual([{ type: "tool-show_note", toolCallId, state: "input-available", input }]);
  });
});

function fakeAgent(handle: (request: Request) => Response | Promise<Response>) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => handle(new Request(input, init)));
  return { agent: littleAgent(connection, { user, fetch }), fetch };
}

async function readAssistant(stream: ReadableStream<UIMessageChunk>): Promise<UIMessage | undefined> {
  let message: UIMessage | undefined;
  for await (const update of readUIMessageStream({ stream, terminateOnError: true })) message = update;
  return message;
}

describe("session parameter refresh", () => {
  const chatId = "chat:refresh";
  const refresh: ParamsRefreshChunk = { type: PARAMS_REFRESH_CHUNK_TYPE, transient: true, data: { id: "request-1" } };
  const visible: UIMessageChunk = { type: "data-visible", data: { label: "Ready" } };
  const firstToken = "fixture-user-token";
  const freshToken = "fixture-refreshed-token";

  function replyWithRefresh() {
    return createUIMessageStreamResponse({ stream: new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: "start", messageId: "assistant" });
        controller.enqueue({ ...refresh, data: { id: "invalid", extra: true } });
        controller.enqueue({ ...refresh, data: { id: "" } });
        controller.enqueue(refresh);
        controller.enqueue(visible);
        controller.enqueue({ type: "finish" });
        controller.close();
      },
    }) });
  }

  it.each(["plain chat", "transport send", "transport resume"] as const)("answers internally during %s", async (mode) => {
    const user = vi.fn<() => Promise<string>>().mockResolvedValueOnce(firstToken).mockResolvedValueOnce(freshToken);
    const posts: { token: string | null; body: unknown; redirect: RequestRedirect }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      if (request.url === `${connection}/chats/chat%3Arefresh/params-refresh` && request.method === "POST") {
        posts.push({ token: request.headers.get("x-little-user"), body: await request.json(), redirect: request.redirect });
        return Response.json({ delivered: true });
      }
      expect(request.headers.get("x-little-user")).toBe(firstToken);
      if (mode === "transport resume") {
        expect(request.url).toBe(`${connection}/chats/chat%3Arefresh/stream?cursor=0`);
        expect(request.method).toBe("GET");
      } else {
        expect(request.url).toBe(`${connection}/chat`);
        expect(request.method).toBe("POST");
      }
      return replyWithRefresh();
    });
    const agent = littleAgent(connection, { user, fetch });
    if (mode === "plain chat") {
      const onChange = vi.fn();
      const chat = agent.chat({ id: chatId, onChange });
      await chat.send("Hello");
      expect(chat.status).toBe("ready");
      expect(chat.messages.at(-1)?.parts).toEqual([visible]);
      expect(JSON.stringify(onChange.mock.calls)).not.toContain(PARAMS_REFRESH_CHUNK_TYPE);
    } else {
      const transport = agent.transport();
      const stream = mode === "transport resume" ? await transport.reconnectToStream({ chatId })
        : await transport.sendMessages({ chatId, trigger: "submit-message", messageId: "user", abortSignal: undefined,
          messages: [{ id: "user", role: "user", parts: [{ type: "text", text: "Hello" }] }] });
      expect(stream).not.toBeNull();
      const chunks: UIMessageChunk[] = [];
      const reader = stream!.getReader();
      for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(next.value);
      expect(chunks.map(chunk => chunk.type)).toEqual(["start", "data-visible", "finish"]);
    }
    await vi.waitFor(() => expect(posts).toEqual([{ token: freshToken, body: { id: "request-1" }, redirect: "manual" }]));
    expect(user).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reports unavailable for a fixed token and drops a refused post", async () => {
    const posts: { token: string | null; body: unknown }[] = [];
    const { agent } = fakeAgent(async request => {
      if (request.url === `${connection}/chat`) return replyWithRefresh();
      expect(request.url).toBe(`${connection}/chats/chat%3Arefresh/params-refresh`);
      posts.push({ token: request.headers.get("x-little-user"), body: await request.json() });
      return Response.json({ error: "Fixture refusal" }, { status: 401 });
    });
    const chat = agent.chat({ id: chatId });
    await chat.send("Hello");
    await vi.waitFor(() => expect(posts).toEqual([{ token: user, body: { id: "request-1", unavailable: true } }]));
    expect(chat.messages.at(-1)?.parts).toEqual([visible]);
    expect(chat.status).toBe("ready");
    expect(chat.error).toBeUndefined();
  });

  it.each(["throws during send", "returns empty during resume"] as const)("answers unavailable when the loader %s", async (failure) => {
    const user = vi.fn<() => Promise<string>>().mockResolvedValueOnce(firstToken);
    if (failure === "throws during send") user.mockRejectedValueOnce(new Error("fixture loader error"));
    else user.mockResolvedValueOnce("");
    const posts: { token: string | null; body: unknown; redirect: RequestRedirect }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "POST" && request.url === `${connection}/chats/chat%3Arefresh/params-refresh`) {
        posts.push({ token: request.headers.get("x-little-user"), body: await request.json(), redirect: request.redirect });
        return Response.json({ error: "Fixture refusal" }, { status: 401 });
      }
      expect(request.headers.get("x-little-user")).toBe(firstToken);
      expect(request.url).toBe(failure === "throws during send" ? `${connection}/chat` : `${connection}/chats/chat%3Arefresh/stream?cursor=0`);
      return replyWithRefresh();
    });
    const agent = littleAgent(connection, { user, fetch });
    if (failure === "throws during send") {
      const chat = agent.chat({ id: chatId });
      await chat.send("Hello");
      expect(chat.messages.at(-1)?.parts).toEqual([visible]);
      expect(chat.error).toBeUndefined();
    } else {
      const stream = await agent.transport().reconnectToStream({ chatId });
      expect((await readAssistant(stream!))?.parts).toEqual([visible]);
    }
    await vi.waitFor(() => expect(posts).toEqual([{ token: firstToken, body: { id: "request-1", unavailable: true }, redirect: "manual" }]));
    expect(user).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("uses the failing chat's stream token when another chat has already used a different token", async () => {
    const user = vi.fn<() => Promise<string>>().mockResolvedValueOnce(firstToken)
      .mockResolvedValueOnce("fixture-other-chat-token").mockRejectedValueOnce(new Error("fixture loader error"));
    let firstStream: ReadableStreamDefaultController<UIMessageChunk> | undefined;
    const posts: { token: string | null; body: unknown }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      if (request.url === `${connection}/chats/chat%3Arefresh/params-refresh`) {
        posts.push({ token: request.headers.get("x-little-user"), body: await request.json() });
        return Response.json({ delivered: false });
      }
      expect(request.url).toBe(`${connection}/chat`);
      const { chatId: requestedChat } = await request.json();
      return createUIMessageStreamResponse({ stream: new ReadableStream<UIMessageChunk>({
        start(controller) {
          if (requestedChat === chatId) firstStream = controller;
          else controller.close();
        },
      }) });
    });
    const agent = littleAgent(connection, { user, fetch });
    const first = agent.chat({ id: chatId }).send("Hello");
    await vi.waitFor(() => expect(firstStream).toBeDefined());
    await agent.chat({ id: "other-chat" }).send("Hello");
    firstStream!.enqueue(refresh);
    firstStream!.close();
    await first;
    await vi.waitFor(() => expect(posts).toEqual([{ token: firstToken, body: { id: "request-1", unavailable: true } }]));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([true, false])("uses the refreshed token as fallback only when delivery was acknowledged (%s)", async (delivered) => {
    const user = vi.fn<() => Promise<string>>().mockResolvedValueOnce(firstToken)
      .mockResolvedValueOnce(freshToken).mockRejectedValueOnce(new Error("fixture loader error"));
    let live!: ReadableStreamDefaultController<UIMessageChunk>;
    const posts: { token: string | null; body: unknown }[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      if (request.url === `${connection}/chat`) {
        return createUIMessageStreamResponse({ stream: new ReadableStream<UIMessageChunk>({
          start(controller) { live = controller; live.enqueue(refresh); },
        }) });
      }
      expect(request.url).toBe(`${connection}/chats/chat%3Arefresh/params-refresh`);
      const body = await request.json();
      posts.push({ token: request.headers.get("x-little-user"), body });
      if (body.id === "request-1") {
        // Let the in-memory acknowledgement reach the client before the next control chunk.
        setImmediate(() => {
          live.enqueue({ ...refresh, data: { id: "request-2" } });
          live.close();
        });
      }
      return Response.json({ delivered: body.id === "request-1" && delivered });
    });
    const chat = littleAgent(connection, { user, fetch }).chat({ id: chatId });
    await chat.send("Hello");
    await vi.waitFor(() => expect(posts).toEqual([
      { token: freshToken, body: { id: "request-1" } },
      { token: delivered ? freshToken : firstToken, body: { id: "request-2", unavailable: true } },
    ]));
    expect(chat.error).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(["", "anon:fixture-visitor"])("skips a failed loader's fallback without an authenticated stream token (%j)", async (previous) => {
    const user = vi.fn<() => Promise<string>>().mockResolvedValueOnce(previous).mockResolvedValueOnce("");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => replyWithRefresh());
    const chat = littleAgent(connection, { user, fetch }).chat({ id: chatId });
    await chat.send("Hello");
    expect(user).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(chat.messages.at(-1)?.parts).toEqual([visible]);
  });

  it("hides refresh chunks from a stream returned for a different origin", async () => {
    const user = vi.fn<() => Promise<string>>().mockResolvedValue(firstToken);
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      const response = replyWithRefresh();
      Object.defineProperty(response, "url", { value: "https://other.example/c/lc_test/chat" });
      return response;
    });
    const chat = littleAgent(connection, { user, fetch }).chat({ id: chatId });
    await chat.send("Hello");
    expect(user).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(chat.messages.at(-1)?.parts).toEqual([visible]);
    expect(chat.error).toBeUndefined();
  });
});

describe("managed chat reconnect", () => {
  it("returns null for a chat with no running reply", async () => {
    const { agent, fetch } = fakeAgent((request) => {
      expect(request.method).toBe("GET");
      expect(request.url).toBe(`${connection}/chats/chat%3Aone/stream?cursor=0`);
      expect(request.headers.get("x-little-user")).toBe(user);
      return new Response(null, { status: 204 });
    });

    const { signal } = new AbortController();
    await expect(agent.transport().reconnectToStream({ chatId: "chat:one", abortSignal: signal })).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ signal }));
  });

  it("runs the tools of a reply that somebody else started, when asked to", async () => {
    const chunks: UIMessageChunk[] = [
      { type: "start", messageId: "assistant-1" },
      { type: "tool-input-available", toolCallId: "call-1", toolName: "showNote", input: { text: "Hi" }, dynamic: true },
      { type: "tool-input-available", toolCallId: "call-2", toolName: "breaks", input: {}, dynamic: true },
      { type: "tool-input-available", toolCallId: "call-3", toolName: "of the agent", input: {}, dynamic: true },
      { type: "finish", finishReason: "stop" },
    ];
    const results: unknown[] = [];
    const { agent } = fakeAgent(async request => {
      if (request.method === "GET") return createUIMessageStreamResponse({ stream: simulateReadableStream({ chunks }) });
      expect(request.url).toBe(`${connection}/chats/chat-1/tool-results`);
      results.push(await request.json());
      return Response.json({ delivered: true });
    });
    const tools = {
      showNote: ({ text }: { text: string }, { toolCallId, chatId }: { toolCallId: string; chatId: string }) => [text, toolCallId, chatId],
      breaks: () => { throw new Error("No room."); },
    };
    const reply = await agent.transport({ tools, runToolsOnReconnect: true }).reconnectToStream({ chatId: "chat-1" });
    expect((await readAssistant(reply!))?.parts).toHaveLength(3);
    await vi.waitFor(() => expect(results).toHaveLength(2));
    expect(results).toEqual(expect.arrayContaining([
      { toolCallId: "call-1", output: ["Hi", "call-1", "chat-1"] },
      { toolCallId: "call-2", error: "No room." },
    ]));
  });

  it("replays and follows a running reply with the same message and no extra tool call", async () => {
    const prefix: UIMessageChunk[] = [
      { type: "start", messageId: "assistant-1" },
      { type: "tool-input-available", toolCallId: "call-1", toolName: "showNote", input: {}, dynamic: true },
    ];
    const suffix: UIMessageChunk[] = [
      { type: "tool-output-available", toolCallId: "call-1", output: "shown", dynamic: true },
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "Note shown." },
      { type: "text-end", id: "text-1" },
      { type: "finish", finishReason: "stop" },
    ];
    let finishReply!: () => void;
    const [original, replay] = new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of prefix) controller.enqueue(chunk);
        finishReply = () => {
          for (const chunk of suffix) controller.enqueue(chunk);
          controller.close();
        };
      },
    }).tee();
    const acceptToolResult = vi.fn();
    const { agent, fetch } = fakeAgent(async (request) => {
      switch (`${request.method} ${request.url}`) {
        case `POST ${connection}/chat`:
          return createUIMessageStreamResponse({ stream: original });
        case `POST ${connection}/chats/chat-1/tool-results`:
          acceptToolResult(await request.json());
          return Response.json({ delivered: true });
        case `GET ${connection}/chats/chat-1/stream?cursor=0`:
          return createUIMessageStreamResponse({ stream: replay });
        default:
          throw new Error(`Unexpected request ${request.method} ${request.url}`);
      }
    });
    const showNote = vi.fn(() => "shown");
    const tools = { showNote };
    const sent = await agent.transport({ tools }).sendMessages({
      chatId: "chat-1",
      messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Show the note." }] }],
      trigger: "submit-message",
      messageId: undefined,
      abortSignal: undefined,
    });
    const uninterrupted = readAssistant(sent);
    await vi.waitFor(() => expect(acceptToolResult).toHaveBeenCalledWith({ toolCallId: "call-1", output: "shown" }));

    const resumed = await agent.transport({ tools }).reconnectToStream({ chatId: "chat-1" });
    expect(resumed).not.toBeNull();
    const reconnected = readAssistant(resumed!);
    finishReply();

    const [expected, actual] = await Promise.all([uninterrupted, reconnected]);
    expect(actual).toEqual(expected);
    expect(actual).toMatchObject({
      id: "assistant-1",
      parts: [
        { type: "dynamic-tool", toolName: "showNote", state: "output-available", output: "shown" },
        { type: "text", text: "Note shown.", state: "done" },
      ],
    });
    expect(showNote).toHaveBeenCalledTimes(1);
    expect(acceptToolResult).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  const ask = (text: string) => ({
    chatId: "chat-1", messages: [{ id: "user-1", role: "user" as const, parts: [{ type: "text" as const, text }] }],
    trigger: "submit-message" as const, messageId: undefined, abortSignal: undefined,
  });

  it("only shows a call that the agent doesn't wait for any more after a restart", async () => {
    const results: unknown[] = [];
    const { agent } = fakeAgent(async (request) => {
      if (request.url.endsWith("/tool-results")) {
        results.push(await request.json());
        return Response.json({ delivered: true });
      }
      return createUIMessageStreamResponse({ stream: simulateReadableStream<UIMessageChunk>({ chunks: [
        { type: "start", messageId: "assistant-1" },
        { type: "tool-input-available", toolCallId: "call-1", toolName: "showNote", input: {}, dynamic: true, providerExecuted: true },
        { type: "tool-output-available", toolCallId: "call-1", output: { error: "The page is gone." }, dynamic: true },
        { type: "tool-input-available", toolCallId: "call-2", toolName: "showNote", input: {}, dynamic: true },
        { type: "finish", finishReason: "stop" },
      ] }) });
    });
    const showNote = vi.fn((_input: unknown, { toolCallId }: { toolCallId: string }) => toolCallId);
    const reply = await readAssistant(await agent.transport({ tools: { showNote } }).sendMessages(ask("Show it.")));
    expect(reply?.parts).toHaveLength(2);
    await vi.waitFor(() => expect(results).toEqual([{ toolCallId: "call-2", output: "call-2" }]));
    expect(showNote).toHaveBeenCalledTimes(1);
  });

  it("sends a tool's result again when it may be lost, and not when the agent refuses it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const tries: string[] = [];
      const { agent } = fakeAgent(async (request) => {
        if (!request.url.endsWith("/tool-results")) {
          return createUIMessageStreamResponse({ stream: new ReadableStream<UIMessageChunk>({ start(controller) {
            controller.enqueue({ type: "start", messageId: "assistant-1" });
            for (const toolCallId of ["lost", "refused"]) {
              controller.enqueue({ type: "tool-input-available", toolCallId, toolName: "showNote", input: {}, dynamic: true });
            }
            controller.close();
          } }) });
        }
        const { toolCallId } = await request.json() as { toolCallId: string };
        tries.push(toolCallId);
        if (toolCallId === "refused") return Response.json({ error: "No such chat." }, { status: 404 });
        const count = tries.filter((id) => id === "lost").length;
        if (count === 1) throw new TypeError("Failed to fetch");
        return count === 2 ? Response.json({ error: "Try again." }, { status: 503 }) : Response.json({ delivered: true });
      });
      const showNote = vi.fn(() => "shown");
      await readAssistant(await agent.transport({ tools: { showNote } }).sendMessages(ask("Show it.")));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(tries.sort()).toEqual(["lost", "lost", "lost", "refused"]);
      expect(showNote).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the pictures of a page's tool, with the same in words for a service that takes none", async () => {
    const answered = vi.fn();
    const { agent } = fakeAgent(async (request) => {
      if (request.url.endsWith("/tool-results")) {
        answered(await request.json());
        return Response.json({ delivered: true });
      }
      return createUIMessageStreamResponse({ stream: new ReadableStream<UIMessageChunk>({ start(controller) {
        controller.enqueue({ type: "start", messageId: "assistant-1" });
        controller.enqueue({ type: "tool-input-available", toolCallId: "call-1", toolName: "look", input: {}, dynamic: true });
        controller.close();
      } }) });
    });
    const look = () => toolContent([
      { type: "text", text: "The plan" },
      { type: "file", data: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }) },
      { type: "file", data: new Uint8Array([4]), mediaType: "image/jpeg", filename: "plan.jpg" },
    ]);
    await readAssistant(await agent.transport({ tools: { look } }).sendMessages({
      chatId: "chat-1", messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Look." }] }],
      trigger: "submit-message", messageId: undefined, abortSignal: undefined,
    }));
    await vi.waitFor(() => expect(answered).toHaveBeenCalledWith({
      toolCallId: "call-1",
      output: "The plan\n[file not shown to the model: image/png]\n[file not shown to the model: image/jpeg]",
      content: [
        { type: "text", text: "The plan" },
        { type: "file", mediaType: "image/png", data: "AQID" },
        { type: "file", mediaType: "image/jpeg", data: "BA==", filename: "plan.jpg" },
      ],
    }));
  });

  it("preserves service errors on reconnect", async () => {
    const { agent } = fakeAgent(() => Response.json({ error: "Try again later." }, { status: 503 }));

    await expect(agent.transport().reconnectToStream({ chatId: "chat-1" })).rejects.toMatchObject({
      name: "LittleAgentError", message: "Try again later.", status: 503,
    });
  });
});

describe("telling the service about Stop", () => {
  type Call = { method: string; path: string; user: string | null; keepalive: boolean; body: unknown };
  /** A service whose reply says one thing and goes on until its request is aborted. */
  function openReply(stop: () => Response | Promise<Response> = () => new Response(null, { status: 204 })) {
    const calls: Call[] = [];
    const tokens = ["token-1", "token-2"];
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname.replace("/c/lc_test", "");
      calls.push({ method: request.method, path, user: request.headers.get("x-little-user"), keepalive: init?.keepalive === true,
        body: request.method === "POST" ? await request.json() : undefined });
      if (path.endsWith("/stop")) return stop();
      return createUIMessageStreamResponse({ stream: new ReadableStream<UIMessageChunk>({ start(controller) {
        for (const chunk of [{ type: "start" }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "One" }] as const) controller.enqueue(chunk);
        init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason), { once: true });
      } }) });
    });
    return { agent: littleAgent(connection, { user: async () => tokens.length > 1 ? tokens.shift()! : tokens[0]!, fetch }), calls };
  }
  const stops = (calls: readonly Call[]) => calls.filter(({ path }) => path.endsWith("/stop"));
  const message = () => ({ id: "message-1", role: "user" as const, parts: [{ type: "text" as const, text: "Hello" }] });

  it("says with each message that it will, and names the message when chat.stop() is called", async () => {
    const { agent, calls } = openReply();
    const chat = agent.chat({ id: "chat:one" });
    const sending = chat.send("Hello");
    await vi.waitFor(() => expect(chat.messages.at(-1)?.role).toBe("assistant"));
    expect(calls).toMatchObject([{ path: "/chat", user: "token-1", body: { explicitStop: true } }]);
    chat.stop();
    await sending;
    await vi.waitFor(() => expect(stops(calls)).toEqual([
      { method: "POST", path: "/chats/chat%3Aone/stop", user: "token-2", keepalive: true, body: { messageId: chat.messages[0]!.id, now: true, shown: 3 } },
    ]));
  });

  it("ends a reply at once for the user's own Stop, and says so when that didn't work", async () => {
    const { agent, calls } = openReply();
    await agent.stopChat("chat:one", "message-1");
    await agent.stopChat("chat:one");
    await agent.stopChat("chat:one", "message-2", { shown: 12, steer: true });
    expect(calls).toMatchObject([
      { method: "POST", path: "/chats/chat%3Aone/stop", keepalive: true, body: { messageId: "message-1", now: true } },
      { path: "/chats/chat%3Aone/stop", body: { now: true } },
      { path: "/chats/chat%3Aone/stop", body: { messageId: "message-2", now: true, shown: 12, steer: true } },
    ]);
    await expect(openReply(() => Response.json({ error: "Try again later." }, { status: 503 })).agent.stopChat("chat:one")).rejects.toMatchObject({ status: 503 });
  });

  it("does it for a transport, and names no message after a reconnect", async () => {
    for (const resumed of [false, true]) {
      const { agent, calls } = openReply();
      const controller = new AbortController();
      const abortSignal = controller.signal;
      const stream = resumed ? await agent.transport().reconnectToStream({ chatId: "chat-1", abortSignal })
        : await agent.transport().sendMessages({ chatId: "chat-1", trigger: "submit-message", messageId: undefined, abortSignal, messages: [message()] });
      const reader = stream!.getReader();
      await reader.read();
      controller.abort();
      await vi.waitFor(() => expect(stops(calls).map(({ body }) => body)).toEqual([resumed ? {} : { messageId: "message-1" }]));
    }
  });

  it("stops a message whose answer hasn't begun, and says nothing about one that never left", async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    const { agent } = fakeAgent((request) => {
      calls.push(new URL(request.url).pathname);
      return calls.length === 1 ? new Promise<Response>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason))) : new Response(null, { status: 204 });
    });
    const send = () => agent.transport().sendMessages({ chatId: "chat-1", trigger: "submit-message", messageId: undefined, abortSignal: controller.signal, messages: [message()] });
    const sent = send();
    await vi.waitFor(() => expect(calls).toEqual(["/c/lc_test/chat"]));
    controller.abort();
    await expect(sent).rejects.toBe(controller.signal.reason);
    await vi.waitFor(() => expect(calls).toEqual(["/c/lc_test/chat", "/c/lc_test/chats/chat-1/stop"]));
    calls.length = 1;
    await send().catch(() => undefined);
    expect(calls.filter(path => path.endsWith("/stop"))).toEqual([]);
  });

  it("says nothing when the reply has ended or there was none", async () => {
    const paths: string[] = [];
    const { agent } = fakeAgent((request) => {
      paths.push(new URL(request.url).pathname);
      return request.method === "GET" ? new Response(null, { status: 204 })
        : createUIMessageStreamResponse({ stream: new ReadableStream<UIMessageChunk>({ start(controller) { controller.enqueue({ type: "finish" }); controller.close(); } }) });
    });
    const controller = new AbortController();
    const abortSignal = controller.signal;
    await readAssistant(await agent.transport().sendMessages({ chatId: "chat-1", trigger: "submit-message", messageId: undefined, abortSignal, messages: [message()] }));
    await expect(agent.transport().reconnectToStream({ chatId: "chat-1", abortSignal })).resolves.toBeNull();
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(paths).toEqual(["/c/lc_test/chat", "/c/lc_test/chats/chat-1/stream"]);
  });

  it.each([
    ["doesn't know the route", () => Response.json({ error: "Not found." }, { status: 404 })],
    ["can't be reached", () => Promise.reject(new TypeError("fetch failed"))],
  ])("also stops reading when the service %s", async (_what, stop) => {
    const { agent, calls } = openReply(stop);
    const chat = agent.chat({ id: "chat-1" });
    const sending = chat.send("Hello");
    await vi.waitFor(() => expect(chat.messages.at(-1)?.role).toBe("assistant"));
    chat.stop();
    await sending;
    await vi.waitFor(() => expect(stops(calls)).toHaveLength(1));
  });
});

describe("managed chat listing and updates", () => {
  const newest = {
    id: "newest", title: "Notes", createdAt: "2026-11-21T12:00:00Z", updatedAt: "2026-11-21T12:05:00Z", turns: 1,
    metadata: { pinned: true },
  } satisfies ChatSummary;
  const older = {
    id: "older", title: "Earlier notes", createdAt: "2026-11-20T12:00:00Z", updatedAt: "2026-11-20T12:10:00Z", turns: 2,
  } satisfies ChatSummary;

  it("returns a page with or without a cursor from the host", async () => {
    const { agent, fetch } = fakeAgent((request) => {
      expect(request.method).toBe("GET");
      expect(request.url).toBe(`${connection}/chats`);
      return Response.json({ chats: [newest], cursor: "next-page" });
    });
    fetch.mockResolvedValueOnce(Response.json({ chats: [older] }));

    await expect(agent.chats({})).resolves.toEqual({ chats: [older], cursor: null });
    const page = agent.chats({});
    expectTypeOf(page).toEqualTypeOf<Promise<ChatPage>>();
    await expect(page).resolves.toEqual({ chats: [newest], cursor: "next-page" });
  });

  it("fetches the next page using the opaque cursor and the requested limit", async () => {
    const cursor = "next+/= &";
    const { agent, fetch } = fakeAgent((request) => {
      const url = new URL(request.url);
      expect(request.method).toBe("GET");
      expect(url.pathname).toBe("/c/lc_test/chats");
      expect(url.searchParams.get("limit")).toBe("1");
      if (!url.searchParams.has("cursor")) return Response.json({ chats: [newest], cursor });
      expect(url.searchParams.get("cursor")).toBe(cursor);
      return Response.json({ chats: [older], cursor: null });
    });

    const first = await agent.chats({ limit: 1 });
    expect(first.cursor).toBe(cursor);
    const second = await agent.chats({ limit: 1, cursor: first.cursor });
    expect(second.cursor).toBeNull();
    expect([...first.chats, ...second.chats]).toEqual([newest, older]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("normalizes a legacy list with no cursor into a terminal page", async () => {
    const { agent } = fakeAgent(() => Response.json({ chats: [older] }));

    await expect(agent.chats({})).resolves.toEqual({ chats: [older], cursor: null });
  });

  it.each([
    { title: "Notes", metadata: { tags: ["support"], pinned: true } },
    { title: "Renamed" },
    { metadata: null },
  ])("patches only the supplied fields (%j)", async (update) => {
    const { agent, fetch } = fakeAgent(async (request) => {
      expect(request.method).toBe("PATCH");
      expect(request.url).toBe(`${connection}/chats/chat%3Aone`);
      expect(request.headers.get("content-type")).toBe("application/json");
      expect(request.headers.get("x-little-user")).toBe(user);
      expect(await request.json()).toEqual(update);
      return new Response(null, { status: 204 });
    });

    await expect(agent.updateChat("chat:one", update)).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each<{ update: ChatUpdate; error: string }>([
    { update: { title: "a".repeat(201) }, error: "Title must be at most 200 characters." },
    { update: { metadata: "a".repeat(4096) }, error: "Metadata must be at most 4 KB of JSON." },
  ])("returns the host's limit error ($error)", async ({ update, error }) => {
    const { agent } = fakeAgent(() => Response.json({ error }, { status: 413 }));

    const result = agent.updateChat("chat-1", update);
    await expect(result).rejects.toBeInstanceOf(LittleAgentError);
    await expect(result).rejects.toMatchObject({ status: 413, message: error });
  });
});

describe("the signed-in user's triggers", () => {
  const trigger = {
    id: "orders", chatId: "main", description: "Late orders", status: "armed", when: { kind: "every", every: "15m" }, nextAt: "2026-12-24T03:15:00.000Z",
    lastCheck: { at: "2026-12-24T03:00:00.000Z", result: "quiet" }, lastFiredAt: null, skippedUntil: null,
    days: [{ date: "2026-12-24", checks: 12, fires: 0 }],
  } satisfies AgentTrigger;

  it("lists, reads, pauses, resumes and removes as that user", async () => {
    const seen: string[] = [];
    const { agent } = fakeAgent((request) => {
      expect(request.headers.get("x-little-user")).toBe(user);
      const url = new URL(request.url);
      seen.push(`${request.method} ${url.pathname.slice("/c/lc_test".length)}${url.search}`);
      if (request.method === "DELETE") return Response.json({ removed: true });
      return Response.json(url.pathname.endsWith("/triggers") ? { enabled: true, triggers: [trigger], nextCursor: "orders" }
        : { ...trigger, status: url.pathname.endsWith("/pause") ? "paused" : "armed", checks: [trigger.lastCheck] });
    });

    await expect(agent.triggers.list()).resolves.toEqual({ enabled: true, triggers: [trigger], nextCursor: "orders" });
    await agent.triggers.list({ cursor: "orders" });
    await expect(agent.triggers.get("orders")).resolves.toEqual({ ...trigger, checks: [trigger.lastCheck] });
    await expect(agent.triggers.pause("orders")).resolves.toMatchObject({ status: "paused" });
    await expect(agent.triggers.resume("orders.main/2")).resolves.toMatchObject({ status: "armed" });
    await expect(agent.triggers.remove("orders")).resolves.toBeUndefined();
    expect(seen).toEqual([
      "GET /triggers", "GET /triggers?cursor=orders", "GET /triggers/orders", "POST /triggers/orders/pause",
      "POST /triggers/orders.main%2F2/resume", "DELETE /triggers/orders",
    ]);
  });

  it("reports an unknown id with its status", async () => {
    const { agent } = fakeAgent(() => Response.json({ error: "No such trigger." }, { status: 404 }));
    await expect(agent.triggers.get("someone-elses")).rejects.toMatchObject({ name: "LittleAgentError", status: 404, message: "No such trigger." });
  });
});

it("lists, opens and removes the signed-in user's workflows", async () => {
  const workflow = {
    name: "monday_briefing", id: "monday.briefing", hash: "a".repeat(64), description: "Last week's sales", revision: 2, changedAt: "2026-12-27T01:00:00.000Z", tools: ["sales"],
    lastRun: { at: "2026-12-27T02:00:00.000Z", status: "completed" }, agent: "assistant", from: null, shared: { people: { team: "office" }, agents: [], revision: 2 },
  } satisfies AgentWorkflow;
  const details = { ...workflow, inputSchema: {}, outputSchema: {}, steps: [{ id: "sales", uses: "tool.call", needs: [], tool: "sales" }], runs: [] } satisfies AgentWorkflowDetails;
  const seen: string[] = [];
  const { agent } = fakeAgent((request) => {
    expect(request.headers.get("x-little-user")).toBe(user);
    const path = new URL(request.url).pathname.slice("/c/lc_test".length);
    seen.push(`${request.method} ${path}`);
    if (request.method === "DELETE") return Response.json({ deleted: true });
    return Response.json(path === "/workflows" ? { workflows: [workflow] } : details);
  });
  await expect(agent.workflows.list()).resolves.toEqual([workflow]);
  await expect(agent.workflows.get("monday_briefing")).resolves.toEqual(details);
  await expect(agent.workflows.remove("monday_briefing")).resolves.toBeUndefined();
  expect(seen).toEqual(["GET /workflows", "GET /workflows/monday_briefing", "DELETE /workflows/monday_briefing"]);
});
