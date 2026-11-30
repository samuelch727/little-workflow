import type { ModelMessage, streamText, UIMessage } from "ai";
import { littleDBFromEnv, type LittleDB } from "../client.js";
import { turnTraceId } from "../harness/tracer.js";
import { LittleDBError } from "../http.js";
import { clipText, isRecord, messageContent, providerName, toLittleDBUsage } from "../util.js";
import { isChatError, isChatId, isChatUser, isRevision, requireServer, TURN_TTL_MS, type ChatTurn } from "./client.js";
import { replayResponse } from "./replay.js";

type ChatDB = Pick<LittleDB, "chats" | "ingest" | "flush" | "captureContent">;
type ChatResult = Pick<ReturnType<typeof streamText>, "toUIMessageStreamResponse" | "consumeStream" | "steps" | "totalUsage">;
type ChatHandler = (request: Request) => Promise<Response>;

// Keep a model-side LittleDBError out of the route's chat-store HTTP error mapping.
class ChatModelError extends Error {}

export type LittleChatContext = {
  chatId: string;
  user: string;
  /** A turn deadline. Navigation can close the response while the saved turn completes. */
  signal: AbortSignal;
};
export type LittleChatOptions = {
  db?: ChatDB;
  user?: (request: Request) => string | undefined | PromiseLike<string | undefined>;
  captureContent?: boolean;
};
export type LittleChatFunction = (messages: ModelMessage[], context: LittleChatContext) => ChatResult | PromiseLike<ChatResult>;

const COOKIE = "ldb_chat_user";

function anonymousUser(request: Request): { user: string; cookie?: string } {
  const existing = request.headers.get("cookie")?.split(";").map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (existing !== undefined && /^[0-9a-f]{32}$/.test(existing)) return { user: existing };

  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const user = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return {
    user,
    cookie: `${COOKIE}=${user}; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax${secure}`,
  };
}

function problem(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

function safeStoreError(error: LittleDBError): Response {
  if (error.status === 400) return problem(400, "bad_request", "Invalid chat request.");
  if (error.status === 404) return problem(404, "not_found", "Chat not found.");
  if (error.status === 413) return problem(413, "too_large", "A stored chat limit was exceeded.");
  if (error.status === 409) {
    const code = ["revision_changed", "turn_open", "turn_closed"].find((code) => code === error.code) ?? "conflict";
    return problem(409, code, "The chat turn could not be reserved.");
  }
  return problem(502, "chat_store_unavailable", "The chat store is unavailable.");
}

function newestUser(messages: readonly unknown[]): unknown {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (isRecord(message) && message.role === "user") return message;
  }
  return undefined;
}

function littleMetadata(message: UIMessage | undefined): Record<string, unknown> {
  const metadata = message?.metadata;
  return isRecord(metadata) && isRecord(metadata.littledb) ? metadata.littledb : {};
}

/** Mount the handlers on a server and use the AI SDK's default chat transport on the page. */
export function littleChat(fn: LittleChatFunction, options: LittleChatOptions = {}): {
  GET: ChatHandler; POST: ChatHandler; DELETE: ChatHandler;
} {
  requireServer();
  let db: ChatDB | undefined = options.db;

  function handle(run: (request: Request, db: ChatDB, user: string) => Promise<Response>): ChatHandler {
    return async (request) => {
      if (db === undefined) {
        const envDB = littleDBFromEnv();
        if (envDB.offline && globalThis.process?.env.NODE_ENV === "production") {
          throw new Error("Stored chats require LITTLEDB_URL in production.");
        }
        db = envDB;
      }
      const identity: { user: string | undefined; cookie?: string } =
        options.user === undefined ? anonymousUser(request) : { user: await options.user(request) };
      if (!isChatUser(identity.user)) return problem(401, "unauthorized", "A chat user is required.");
      let response: Response;
      try {
        response = await run(request, db, identity.user);
      } catch (error) {
        if (error instanceof ChatModelError) throw error.cause;
        if (!(error instanceof LittleDBError)) throw error;
        response = safeStoreError(error);
      }
      response.headers.set("cache-control", "no-store");
      if (identity.cookie !== undefined) response.headers.append("set-cookie", identity.cookie);
      return response;
    };
  }

  const GET = handle(async (request, { chats }, user) => {
    const query = new URL(request.url).searchParams;
    const id = query.get("id");
    if (id !== null) {
      const stored = await chats.load(id, { user });
      return stored === null ? problem(404, "not_found", "Chat not found.") : Response.json(stored.messages);
    }
    const cursor = query.get("cursor");
    return Response.json(await chats.list({ user, ...(cursor === null ? {} : { cursor }) }));
  });

  const DELETE = handle(async (request, { chats }, user) => {
    const id = new URL(request.url).searchParams.get("id");
    if (id === null) return problem(400, "bad_request", "A chat id is required.");
    return Response.json(await chats.delete(id, { user }));
  });

  const POST = handle(async (request, db, user) => {
    const body: unknown = await request.json().catch(() => undefined);
    if (!isRecord(body)) return problem(400, "bad_request", "Invalid chat body.");
    const { id: chatId, messages, trigger, messageId } = body;
    // Trace session IDs have the narrower limit. Keep the session ID identical to the chat ID.
    if (!isChatId(chatId) || chatId.length > 200 || !Array.isArray(messages) ||
        (trigger !== "submit-message" && trigger !== "regenerate-message") ||
        (messageId !== undefined && typeof messageId !== "string")) {
      return problem(400, "bad_request", "A chat id, messages and a supported trigger are required.");
    }
    const latest = newestUser(messages);
    if (!isRecord(latest) || typeof latest.id !== "string" || latest.id.length === 0) {
      return problem(400, "bad_request", "A user message is required.");
    }

    // The AI SDK is an optional peer, loaded only for the server route.
    const ai = await import("ai");
    let turn: ChatTurn;
    let replacement: { userMessageId: string; target: string | null; revision: number } | undefined;
    if (trigger === "regenerate-message") {
      const stored = await db.chats.load(chatId, { user });
      if (stored === null) return problem(404, "not_found", "Chat not found.");
      const last = stored.messages.at(-1);
      const answer = last?.role === "assistant" ? last : undefined;
      const prompt = answer === undefined ? last : stored.messages.at(-2);
      if (prompt?.role !== "user" || prompt.id !== latest.id) {
        return problem(409, "revision_changed", "The most recent user message changed.");
      }
      // With the default transport, an unqualified regeneration has no operation id.
      // A selected assistant id distinguishes a deliberate new replacement from a retry.
      const target = messageId === undefined || messageId === prompt.id ? null : messageId;
      const previous = littleMetadata(answer).regeneration;
      const saved = isRecord(previous) && previous.userMessageId === prompt.id && isRevision(previous.revision)
        ? { target: previous.target, revision: previous.revision } : undefined;
      const originalRevision = saved?.target === target ? saved.revision : undefined;
      if (target === null && saved !== undefined && originalRevision === undefined) {
        return problem(409, "revision_changed", "Select the current assistant message to regenerate again.");
      }
      if (originalRevision === undefined && target !== null && target !== answer?.id) {
        return problem(409, "revision_changed", "The assistant message changed.");
      }
      const revision = originalRevision ?? stored.revision;
      replacement = { userMessageId: prompt.id, target, revision };
      turn = await db.chats.begin(chatId, { user, message: prompt, replaceLastAssistant: true, revision });
    } else {
      let message: UIMessage | undefined;
      try {
        [message] = await ai.validateUIMessages({ messages: [latest] });
      } catch {
        return problem(400, "bad_request", "Invalid user message.");
      }
      if (message === undefined) return problem(400, "bad_request", "A user message is required.");
      turn = await db.chats.begin(chatId, { user, message });
    }

    const traceId = turnTraceId(chatId, turn.turnId);
    if (turn.replayed) {
      const stored = await db.chats.load(chatId, { user });
      const position = turn.messages.length;
      const assistant = stored?.messages[position];
      const prompt = stored?.messages[position - 1];
      if (assistant?.role === "assistant" && prompt?.role === "user" && prompt.id === turn.messages.at(-1)?.id &&
          littleMetadata(assistant).traceId === traceId) {
        return replayResponse(assistant, ai.createUIMessageStreamResponse);
      }
      return problem(409, "turn_replayed", "The saved reply for this turn is unavailable.");
    }

    const startTime = Date.now();
    const originalMessages = turn.messages;
    const assistantId = `assistant_${turn.turnId}`;
    const metadata = { littledb: { traceId, ...(replacement === undefined ? {} : { regeneration: replacement }) } };
    const capture = options.captureContent !== false && db.captureContent !== false;
    const activeTurn = turn;

    const finalize = async (assistant: UIMessage, status: "ok" | "error", result?: ChatResult): Promise<void> => {
      if (status === "error") {
        assistant = {
          ...assistant,
          id: assistantId,
          metadata: {
            ...(isRecord(assistant.metadata) ? assistant.metadata : {}),
            littledb: { ...littleMetadata(assistant), ...metadata.littledb, failed: true },
          },
        };
      }
      try {
        await activeTurn.finish(assistant, { traceId });
      } catch (error) {
        if (status !== "error" || !isChatError(error, 409, "turn_closed")) throw error;
      }
      const [steps, totalUsage] = await Promise.allSettled([result?.steps, result?.totalUsage]);
      const model = steps.status === "fulfilled" ? steps.value?.at(-1)?.model : undefined;
      const provider = providerName(model?.provider);
      const usage = totalUsage.status === "fulfilled" ? toLittleDBUsage(totalUsage.value) : undefined;
      const content = capture ? {
        input: messageContent(originalMessages.at(-1)?.parts),
        output: messageContent(assistant.parts.filter((part) => part.type !== "step-start")),
      } : {};
      const endTime = Date.now();
      db.ingest({
        traces: [{ id: traceId, kind: "turn", sessionId: chatId, userId: user, startTime, endTime, status, ...content }],
        spans: [{
          id: "llm", traceId, name: "llm", type: "llm", status, startTime, endTime, ...content,
          ...(model === undefined ? {} : { model: clipText(model.modelId, 200) }),
          ...(provider === undefined ? {} : { provider: clipText(provider, 200) }),
          ...(usage === undefined ? {} : { usage }),
        }],
      });
      await db.flush();
    };

    try {
      const modelMessages = await ai.convertToModelMessages(originalMessages, { ignoreIncompleteToolCalls: true });
      // Keep the model alive when a page leaves. This deadline matches the store reservation.
      const result = await fn(modelMessages, { chatId, user, signal: AbortSignal.timeout(TURN_TTL_MS) });
      const response = result.toUIMessageStreamResponse({
        originalMessages,
        generateMessageId: () => assistantId,
        messageMetadata: ({ part }) => part.type === "start" ? metadata : undefined,
        consumeSseStream: ({ stream }) => {
          // Draining model output alone does not keep the UI stream's finish callback running.
          void stream.pipeTo(new WritableStream()).catch(() => {});
        },
        async onFinish({ responseMessage, isAborted, isCancelled, outcome, finishReason }) {
          const failed = isAborted || isCancelled || outcome.status === "failed" || outcome.status === "aborted" || finishReason === "error";
          await finalize(responseMessage, failed ? "error" : "ok", result);
        },
      });
      void Promise.resolve(result.consumeStream()).catch(() => {});
      return response;
    } catch (failure) {
      try {
        await finalize({ id: assistantId, role: "assistant", parts: [] }, "error");
      } catch (error) {
        throw new AggregateError([failure, error], "Stored chat failed and the turn could not be finalized.", { cause: failure });
      }
      throw new ChatModelError("The chat model failed before streaming.", { cause: failure });
    }
  });

  return { GET, POST, DELETE };
}
