import type { UIMessage } from "ai";
import { createHash } from "node:crypto";
import type { FileWriter } from "../types.js";

/** What models take in a message. A provider can still refuse one of these. */
const MODEL_TYPES = /^(?:(?:image|audio|video|text)\/|application\/pdf$)/iu;
const FOLDER = "/session/user-input";

type FilePart = Extract<UIMessage["parts"][number], { type: "file" }>;

/**
 * People can send any kind of file. One that no model reads, such as a zip, goes to the agent's
 * files, and the message says where, so the agent opens it in its shell. Without this the
 * provider refuses the whole message. An app with a `chat.stageMessage` hook decides for itself.
 */
export async function placeMessageFiles(messages: UIMessage[], options: {
  readonly files: FileWriter;
  /** Whether the agent has a shell to open them in. */
  readonly bash: boolean;
  /** False only looks: the notes are the same, and nothing is written. */
  readonly write: boolean;
  readonly abortSignal?: AbortSignal | undefined;
}): Promise<UIMessage[]> {
  const taken = new Map<string, string>();
  const placed: UIMessage[] = [];
  for (const message of messages) {
    if (message.role !== "user" || !message.parts.some(isShellFile)) {
      placed.push(message);
      continue;
    }
    const parts: UIMessage["parts"] = [];
    for (const part of message.parts) {
      parts.push(isShellFile(part) ? { type: "text", text: await place(part, taken, options) } : part);
    }
    placed.push({ ...message, parts });
  }
  return placed;
}

function isShellFile(part: UIMessage["parts"][number]): part is FilePart {
  return part.type === "file" && typeof part.mediaType === "string" && !MODEL_TYPES.test(part.mediaType) && /^data:/iu.test(part.url);
}

async function place(part: FilePart, taken: Map<string, string>, options: Parameters<typeof placeMessageFiles>[1]): Promise<string> {
  options.abortSignal?.throwIfAborted();
  const content = dataUrlBytes(part.url);
  const name = fileName(part.filename);
  const about = `Attached file ${JSON.stringify(name)} (${part.mediaType}, ${content.length} bytes)`;
  if (!options.bash) return `[${about}: you have no shell, so you can't open it.]`;
  const hash = createHash("sha256").update(content).digest("hex");
  const path = freePath(name, hash, taken);
  if (options.write && !await holds(options.files, path, content)) {
    try {
      await options.files.write(path, content, { mediaType: part.mediaType, source: "user-message" });
    } catch (error) {
      options.abortSignal?.throwIfAborted();
      return `[${about}: it could not be saved for your shell: ${error instanceof Error ? error.message : String(error)}]`;
    }
  }
  return `[${about}: ${path}]`;
}

/** Two different files with one name both stay. The same file sent twice is there once. */
function freePath(name: string, hash: string, taken: Map<string, string>): string {
  const dot = name.lastIndexOf(".");
  const [stem, end] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  const plain = `${FOLDER}/${name}`;
  const path = (taken.get(plain) ?? hash) === hash ? plain : `${FOLDER}/${stem}-${hash.slice(0, 8)}${end}`;
  taken.set(path, hash);
  return path;
}

async function holds(files: FileWriter, path: string, content: Uint8Array): Promise<boolean> {
  const held = await files.read(path).then((file) => file.content, () => undefined);
  return held !== undefined && Buffer.from(held).equals(content);
}

/** The file's own name in any language, without what would lead to another folder or hide it. */
function fileName(filename: string | undefined): string {
  const name = (filename ?? "").replace(/[\x00-\x1f\x7f/\\]/gu, "_").trim().replace(/^\.+/u, "");
  return name === "" ? "file" : name.length > 200 ? `${name.slice(0, 180)}${name.slice(-20)}` : name;
}

function dataUrlBytes(url: string): Buffer {
  const comma = url.indexOf(",");
  const data = url.slice(comma + 1);
  if (/;base64$/iu.test(url.slice(0, Math.max(comma, 0)))) return Buffer.from(data.replace(/%2[bf]|%3d/giu, decodeURIComponent), "base64");
  const escaped = data.replace(/[^\x00-\x7f]+/gu, encodeURIComponent);
  return Buffer.from(escaped.replace(/%([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), "latin1");
}
