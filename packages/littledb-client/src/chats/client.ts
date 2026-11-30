import type { UIMessage } from "ai";
import { LittleDBError, type Transport } from "../http.js";
import { isRecord } from "../util.js";

export const TURN_REPLAYED = "x-littledb-turn-replayed";
export const TURN_TTL_MS = 15 * 60_000;

export type ChatSummary = {
  id: string;
  title: string | null;
  metadata: unknown;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
};

export type StoredChat = { chat: ChatSummary; messages: UIMessage[]; revision: number };
export type ChatPage = { chats: ChatSummary[]; cursor: string | null };
type ChatOwner = { user: string };
export type BeginChatOptions = ChatOwner & {
  message: UIMessage;
  replaceLastAssistant?: boolean;
  /** Pass the original revision when retrying a regeneration. */
  revision?: number;
};
export type ChatReceipt = { turnId: string; revision: number; messages: UIMessage[] };
export type ChatTurn = ChatReceipt & { requestRevision: number } & (
  | { replayed: true }
  | { replayed: false; finish(assistant: UIMessage, options?: { traceId?: string }): Promise<{ revision: number }> }
);

/** The server-side chat store. The project key must explicitly carry the chats scope. */
export type LittleDBChats = {
  load(id: string, options: ChatOwner): Promise<StoredChat | null>;
  list(options: ChatOwner & { cursor?: string }): Promise<ChatPage>;
  begin(id: string, options: BeginChatOptions): Promise<ChatTurn>;
  rename(id: string, options: ChatOwner & { title: string | null; metadata?: unknown }): Promise<{ revision: number }>;
  delete(id: string, options: ChatOwner): Promise<{ ok: true }>;
  deleteUser(user: string): Promise<{ chats: number; traces: number }>;
};

export function requireServer(): void {
  if (typeof window !== "undefined") throw new Error("LittleDB chats must run on the server.");
}

export function isChatId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id !== "." && id !== ".." && [...id].length <= 256 &&
    !/[\uD800-\uDFFF]/u.test(id);
}

export function isChatUser(user: unknown): user is string {
  return typeof user === "string" && user.length > 0 && user.length <= 200 && !/[\uD800-\uDFFF]/u.test(user);
}

export function isRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isChatError(error: unknown, status: number, code?: string): error is LittleDBError {
  return error instanceof LittleDBError && error.status === status && (code === undefined || error.code === code);
}

function chatPath(id: string): string {
  if (!isChatId(id)) throw new LittleDBError("Invalid chat id.", 400, "bad_request");
  return `/chats/${encodeURIComponent(id)}`;
}

function userQuery(user: string): URLSearchParams {
  requireServer();
  if (!isChatUser(user)) throw new LittleDBError("Invalid chat user.", 400, "bad_request");
  return new URLSearchParams({ user });
}

export function createChatsApi(transport: Transport, beforeRequest?: () => void): LittleDBChats {
  function request<T>(...args: Parameters<Transport["request"]>): Promise<T> {
    beforeRequest?.();
    return transport.request<T>(...args);
  }

  async function load(id: string, { user }: ChatOwner): Promise<StoredChat | null> {
    try {
      return await request("GET", `${chatPath(id)}?${userQuery(user)}`);
    } catch (error) {
      if (isChatError(error, 404)) return null;
      throw error;
    }
  }

  return {
    load,
    async list({ user, cursor }) {
      const query = userQuery(user);
      query.set("limit", "50");
      if (cursor !== undefined) query.set("cursor", cursor);
      return request("GET", `/chats?${query}`);
    },
    async begin(id, { user, message, replaceLastAssistant, revision }) {
      userQuery(user);
      const path = `${chatPath(id)}/turns`;
      const reserve = async (requestRevision: number): Promise<ChatTurn> => {
        let replayed = false;
        const receipt = await request<ChatReceipt>("POST", path, {
          user, message, revision: requestRevision, ...(replaceLastAssistant ? { replaceLastAssistant } : {}),
        }, undefined, (status, body, headers) => {
          if (status < 200 || status >= 300) return;
          if (!isRecord(body) || !isChatId(body.turnId) || !isRevision(body.revision) || !Array.isArray(body.messages)) {
            throw new LittleDBError("Invalid LittleDB chat receipt.", 502, "unexpected_response");
          }
          replayed = headers.get(TURN_REPLAYED) === "true";
        });
        if (replayed) return { ...receipt, requestRevision, replayed: true };
        return {
          ...receipt, requestRevision, replayed: false,
          finish: async (assistant, { traceId } = {}) => request("POST", `${path}/${encodeURIComponent(receipt.turnId)}/settle`, {
            user, message: assistant, ...(traceId === undefined ? {} : { traceId }),
          }),
        };
      };
      if (revision !== undefined && !isRevision(revision)) {
        throw new LittleDBError("Invalid chat revision.", 400, "bad_request");
      }
      const requestRevision = revision ?? (await load(id, { user }))?.revision ?? 0;
      try {
        return await reserve(requestRevision);
      } catch (error) {
        if (!isChatError(error, 409, "revision_changed")) throw error;
        const latest = await load(id, { user });
        if (latest === null && requestRevision > 0) throw error;
        // A regenerated user message can have multiple receipts. Keep the original
        // revision so a retry cannot become another regeneration.
        return reserve(replaceLastAssistant || revision !== undefined ? requestRevision : latest?.revision ?? 0);
      }
    },
    async rename(id, { user, title, metadata }) {
      userQuery(user);
      return request("PATCH", chatPath(id), { user, title, ...(metadata === undefined ? {} : { metadata }) });
    },
    async delete(id, { user }) {
      return request("DELETE", `${chatPath(id)}?${userQuery(user)}`);
    },
    async deleteUser(user) {
      return request("DELETE", `/chats?${userQuery(user)}`);
    },
  };
}
