import { chatFileKinds, type ChatFileKind } from "../chat-file-types.js";

export function byteLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type FileLimit = {
  maxBytes: number;
  maxBytesWithSha256?: number | undefined;
};

function fileLimit(value: unknown): FileLimit | undefined {
  const { maxBytes: plain, maxBytesWithSha256: hashed } = record(value);
  const maxBytes = byteLimit(plain);
  if (maxBytes === undefined) return;
  const maxBytesWithSha256 = byteLimit(hashed);
  return { maxBytes, maxBytesWithSha256: maxBytesWithSha256 !== undefined && maxBytesWithSha256 > maxBytes ? maxBytesWithSha256 : undefined };
}

export type LimitSource = {
  chatId: string;
  source: ChatFileKind | "turn" | undefined;
  hashed?: boolean;
};

type ChatLimits = Partial<Record<ChatFileKind, FileLimit>> & {
  message?: number;
  imageEdge?: number | null;
  legacy?: number;
};

/** One connection and identity. A chat's route can change between turns. */
export class AttachmentLimits {
  private readonly chats = new Map<string, ChatLimits>();
  private readonly asking = new Map<string, Promise<void>>();
  private askUnsupported = false;

  ask(chatId: string, read: () => Promise<Response>): Promise<void> | undefined {
    const pending = this.asking.get(chatId);
    if (pending !== undefined) return pending;
    if (this.askUnsupported || this.chats.has(chatId)) return;
    const ask = (async () => {
      const response = await read();
      if (response.status === 404 || response.status === 405) this.askUnsupported = true;
      if (response.status !== 200) return;
      const body = record(await response.json());
      // An upload or turn can teach a newer limit while the read is in flight.
      if (this.chats.has(chatId)) return;
      const limits: ChatLimits = {};
      for (const kind of chatFileKinds) {
        const limit = fileLimit(body[kind]);
        if (limit !== undefined) limits[kind] = limit;
      }
      const message = byteLimit(body.maxMessageBytes);
      const imageEdge = body.imageEdge === null ? null : byteLimit(body.imageEdge);
      if (message !== undefined) limits.message = message;
      if (imageEdge !== undefined) limits.imageEdge = imageEdge;
      if (Object.keys(limits).length > 0) this.chats.set(chatId, limits);
    })().catch(() => undefined).finally(() => this.asking.delete(chatId));
    this.asking.set(chatId, ask);
    return ask;
  }

  imageEdge(chatId: string): number | null | undefined {
    return this.chats.get(chatId)?.imageEdge;
  }

  learnImageEdge(chatId: string, value: unknown) {
    const imageEdge = value === null ? null : byteLimit(value);
    if (imageEdge === undefined) return;
    const limits = this.chats.get(chatId) ?? {};
    limits.imageEdge = imageEdge;
    this.chats.set(chatId, limits);
  }

  message(chatId: string) {
    const limits = this.chats.get(chatId);
    return { maxBytes: limits?.message ?? limits?.legacy, maxMessageBytes: limits?.message };
  }

  file(chatId: string, kind: ChatFileKind | undefined): FileLimit | undefined {
    if (!kind) return;
    const limits = this.chats.get(chatId);
    return limits?.[kind] ?? (limits?.legacy === undefined ? undefined : { maxBytes: limits.legacy });
  }

  learn({ chatId, source, hashed }: LimitSource, maxBytes: number | undefined, message: number | undefined, withHash: number | undefined) {
    if (source === undefined) return;
    const offer = source !== "turn" && maxBytes !== undefined && withHash !== undefined && withHash > maxBytes ? withHash : undefined;
    if (maxBytes === undefined && message === undefined) return;
    const limits = this.chats.get(chatId) ?? {};
    this.chats.set(chatId, limits);
    if (maxBytes !== undefined && message === undefined && offer === undefined) {
      // Earlier services reported a single limit for all files and messages.
      for (const kind of chatFileKinds) delete limits[kind];
      delete limits.message;
      limits.legacy = maxBytes;
      return;
    }
    delete limits.legacy;
    if (message !== undefined) limits.message = message;

    if (maxBytes === undefined) return;
    if (source === "turn" && (message === undefined || maxBytes >= message)) return;
    const kind = source === "turn" ? "image" : source;
    const previous = limits[kind];
    // A hashed upload already used the offer, so maxBytes itself is now
    // the hashed ceiling. A turn can likewise lower the image ceiling.
    // Neither can grant hashing, and falling back to the plain limit revokes it.
    if ((hashed || source === "turn") && previous?.maxBytesWithSha256 !== undefined && maxBytes > previous.maxBytes && !offer) {
      limits[kind] = { maxBytes: previous.maxBytes, maxBytesWithSha256: maxBytes };
    } else {
      limits[kind] = { maxBytes, maxBytesWithSha256: offer };
    }
    return offer;
  }
}

export async function sha256(blob: Blob): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("");
}
