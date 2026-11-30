import type { UIMessage } from "ai";
import { isRecord } from "../util.js";
import { isChatId, isChatUser, isRevision, TURN_REPLAYED, TURN_TTL_MS, type ChatReceipt, type ChatSummary } from "./client.js";

type Reservation = Omit<ChatReceipt, "messages"> & { end: number; expiresAt: number };
type MemoryChat = {
  created: number;
  updated: number;
  user: string;
  title: string | null;
  metadata: unknown;
  messages: UIMessage[];
  revision: number;
  receipts: Map<string, Reservation>;
  receiptBytes: number;
  messageBytes: number;
  open?: Reservation;
};

const MB = 1024 * 1024;
const notFound = () => failure(404, "not_found", "Chat not found.");
const turnClosed = () => failure(409, "turn_closed", "This turn is closed.");
const badRequest = (message: string) => failure(400, "bad_request", message);
const tooLarge = (limit: string) => failure(413, "too_large", `Exceeded the ${limit} limit.`);

function failure(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

function isMessage(value: unknown, role: UIMessage["role"]): value is UIMessage {
  return isRecord(value) && value.role === role && typeof value.id === "string" && value.id.length > 0;
}

function withTrace(message: UIMessage, traceId: unknown): UIMessage | undefined {
  if (traceId == null) return message;
  if (typeof traceId !== "string" || traceId.length === 0 || [...traceId].length > 200) return undefined;
  const metadata = message.metadata ?? {};
  if (!isRecord(metadata)) return undefined;
  const little = metadata.littledb ?? {};
  if (!isRecord(little)) return undefined;
  return { ...message, metadata: { ...metadata, littledb: { ...little, traceId } } };
}

function summary(id: string, chat: MemoryChat): ChatSummary {
  return {
    id, title: chat.title, metadata: chat.metadata, messageCount: chat.messages.length,
    createdAt: new Date(chat.created).toISOString(), updatedAt: new Date(chat.updated).toISOString(),
  };
}

function list(chats: Map<string, MemoryChat>, user: string, query: URLSearchParams): Response {
  const cursor = query.get("cursor");
  const limit = Number(query.get("limit") ?? "50");
  const before = cursor === null ? Infinity : Number(cursor);
  if (cursor !== null && (!Number.isSafeInteger(before) || before <= 0)) return badRequest("Invalid chat cursor.");
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return badRequest("Invalid chat limit.");
  const page = [...chats].filter(([, chat]) => chat.user === user && chat.created < before)
    .sort(([, left], [, right]) => right.created - left.created).slice(0, limit + 1);
  const hasMore = page.length > limit;
  if (hasMore) page.pop();
  const last = page.at(-1)?.[1];
  return Response.json({ chats: page.map(([id, chat]) => summary(id, chat)), cursor: hasMore && last ? String(last.created) : null });
}

function reserve(chats: Map<string, MemoryChat>, id: string, existing: MemoryChat | undefined, body: Record<string, unknown>, user: string, created: number): Response {
  const { message, revision, replaceLastAssistant } = body;
  if (!isMessage(message, "user") || !isRevision(revision)) return badRequest("Invalid chat reservation.");
  if (existing === undefined && replaceLastAssistant) return notFound();
  const chat: MemoryChat = existing ?? {
    created, updated: created, user, title: null, metadata: null, messages: [], revision: 0,
    receipts: new Map(), messageBytes: 0, receiptBytes: 0,
  };
  const messageBytes = Buffer.byteLength(JSON.stringify(message));
  if (messageBytes > MB) return tooLarge("message size (1 MB)");
  const key = JSON.stringify([message.id, replaceLastAssistant ? revision : -1]);
  const previous = chat.receipts.get(key);
  if (previous !== undefined) {
    const { turnId, revision, end } = previous;
    return Response.json({ turnId, revision, messages: chat.messages.slice(0, end) }, { headers: { [TURN_REPLAYED]: "true" } });
  }
  const now = Date.now();
  if (chat.open && chat.open.expiresAt > now) return failure(409, "turn_open", "This chat already has an open turn.");
  if (chat.revision !== revision) return failure(409, "revision_changed", "The chat revision changed.");

  const last = chat.messages.at(-1);
  const hasAssistant = last?.role === "assistant";
  const previousUser = hasAssistant ? chat.messages.at(-2) : last;
  if (replaceLastAssistant && (previousUser?.role !== "user" || previousUser.id !== message.id)) {
    return badRequest("Regeneration requires the most recent user message.");
  }
  const end = replaceLastAssistant ? chat.messages.length - Number(hasAssistant) : chat.messages.length + 1;
  const bytes = chat.messageBytes + (replaceLastAssistant ? 0 : messageBytes);
  const receiptBytes = chat.receiptBytes + Buffer.byteLength(message.id) + 128;
  if (end + 1 > 2000) return tooLarge("chat message count (2,000 messages)");
  if (bytes > 20 * MB) return tooLarge("chat size (20 MB)");
  if (receiptBytes > 20 * MB) return tooLarge("chat reservation history (20 MB)");

  if (!replaceLastAssistant) chat.messages.push(message);
  const turnId = globalThis.crypto.randomUUID();
  const nextRevision = ++chat.revision;
  // Store the prefix length rather than retaining copies of the messages in every receipt.
  const saved = { turnId, revision: nextRevision, end, expiresAt: now + TURN_TTL_MS };
  chat.receipts.set(key, saved);
  chat.open = saved;
  chat.updated = Math.max(chat.updated, now);
  chat.receiptBytes = receiptBytes;
  chat.messageBytes = bytes;
  chats.set(id, chat);
  return Response.json({ turnId, revision: nextRevision, messages: chat.messages.slice(0, end) });
}

function settle(chat: MemoryChat | undefined, turnId: string, body: Record<string, unknown>): Response {
  const now = Date.now();
  const open = chat?.open;
  if (chat === undefined || open?.turnId !== turnId || open.expiresAt <= now) return turnClosed();
  if (!isMessage(body.message, "assistant")) return badRequest("Invalid assistant message.");
  const message = withTrace(body.message, body.traceId);
  if (message === undefined) return badRequest("Invalid trace id or message metadata.");
  const bytes = Buffer.byteLength(JSON.stringify(message));
  if (bytes > MB) return tooLarge("message size (1 MB)");
  const position = open.end;
  const replaced = chat.messages[position];
  const total = chat.messageBytes + bytes - (replaced === undefined ? 0 : Buffer.byteLength(JSON.stringify(replaced)));
  if (total > 20 * MB) return tooLarge("chat size (20 MB)");
  chat.messages[position] = message;
  chat.messageBytes = total;
  delete chat.open;
  chat.updated = Math.max(chat.updated, now);
  return Response.json({ revision: ++chat.revision });
}

/** Fetch-compatible, single-project chat store for local development and offline fixtures. */
export function createMemoryChatFetch(): typeof fetch {
  const chats = new Map<string, MemoryChat>();
  let lastCreated = 0;
  return async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const [, version, resource, rawId, turns, turnId, action, ...rest] = url.pathname.split("/");
    if (version !== "v1" || resource !== "chats" || rest.length > 0) return notFound();
    const body: unknown = request.body === null ? {} : await request.json().catch(() => null);
    if (!isRecord(body)) return badRequest("Invalid chat body.");
    const user = request.method === "GET" || request.method === "DELETE" ? url.searchParams.get("user") : body.user;
    if (!isChatUser(user)) return badRequest("Invalid chat user.");
    if (rawId === undefined) {
      if (request.method === "GET") return list(chats, user, url.searchParams);
      if (request.method !== "DELETE") return notFound();
      let count = 0;
      for (const [id, chat] of chats) {
        if (chat.user !== user) continue;
        chats.delete(id);
        count++;
      }
      return Response.json({ chats: count, traces: 0 });
    }

    const id = decodeURIComponent(rawId);
    if (!isChatId(id)) return badRequest("Invalid chat id.");
    const chat = chats.get(id);
    if (chat !== undefined && chat.user !== user) return action === "settle" ? turnClosed() : notFound();
    if (request.method === "POST" && turns === "turns") {
      if (turnId !== undefined && action === "settle") return settle(chat, turnId, body);
      if (turnId !== undefined) return notFound();
      if (chat === undefined) lastCreated = Math.max(lastCreated + 1, Date.now());
      return reserve(chats, id, chat, body, user, lastCreated);
    }
    if (chat === undefined || turns !== undefined) return notFound();
    if (request.method === "GET") return Response.json({ chat: summary(id, chat), messages: chat.messages, revision: chat.revision });
    if (request.method === "DELETE") {
      chats.delete(id);
      return Response.json({ ok: true });
    }
    if (request.method !== "PATCH") return notFound();
    const { title, metadata } = body;
    if (title !== undefined && title !== null && typeof title !== "string") return badRequest("Invalid title.");
    if (typeof title === "string" && [...title].length > 200) return tooLarge("title (200 characters)");
    if (metadata !== undefined && Buffer.byteLength(JSON.stringify(metadata)) > 4096) return tooLarge("metadata (4 KB)");
    if (title !== undefined) chat.title = title;
    if (metadata !== undefined) chat.metadata = metadata;
    chat.updated = Math.max(chat.updated, Date.now());
    return Response.json({ revision: ++chat.revision });
  };
}
