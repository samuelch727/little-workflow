import { createUIMessageStreamResponse, readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { littleAgent, LittleAgentError, MessageBuilder, type ChatPage, type ChatSummary, type ChatUpdate } from "./index.js";
import { MAX_TOOL_INPUT_PREVIEW_LENGTH } from "./partial-json.js";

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

  it("preserves service errors on reconnect", async () => {
    const { agent } = fakeAgent(() => Response.json({ error: "Try again later." }, { status: 503 }));

    await expect(agent.transport().reconnectToStream({ chatId: "chat-1" })).rejects.toMatchObject({
      name: "LittleAgentError", message: "Try again later.", status: 503,
    });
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

  it("keeps the no-argument array form with either host response", async () => {
    const { agent, fetch } = fakeAgent((request) => {
      expect(request.method).toBe("GET");
      expect(request.url).toBe(`${connection}/chats`);
      return Response.json({ chats: [newest], cursor: "next-page" });
    });
    fetch.mockResolvedValueOnce(Response.json({ chats: [older] }));

    const legacy = agent.chats();
    expectTypeOf(legacy).toEqualTypeOf<Promise<ChatSummary[]>>();
    await expect(legacy).resolves.toEqual([older]);
    await expect(agent.chats()).resolves.toEqual([newest]);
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
