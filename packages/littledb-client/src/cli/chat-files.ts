import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { chatDocumentType } from "../agents/chat-file-types.js";
import type { AgentUploadFile } from "../agents/client/index.js";
import { CliError } from "./auth.js";

export async function readChatFile(path: string): Promise<AgentUploadFile> {
  if (path === "") throw new CliError("Pass a local path for each chat attachment.");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new CliError("Could not open the chat attachment."); });
  try {
    if (!(await file.stat()).isFile()) throw new CliError("A chat attachment must be a regular file.");
    const header = Buffer.alloc(12);
    const { bytesRead } = await file.read(header);
    const prefix = header.subarray(0, bytesRead);
    const filename = basename(path);
    const mediaType = sniffMediaType(prefix) ?? documentMediaType(filename, prefix);
    if (!mediaType) {
      throw new CliError("Chat attachments must be PNG, JPEG, WebP, GIF, PDF, Word, Excel, OpenDocument, PowerPoint, CSV, Markdown, or plain text.");
    }
    const data = Buffer.concat([prefix, await file.readFile()]);
    return { data, mediaType, filename };
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not read the chat attachment.");
  } finally {
    await file.close();
  }
}

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const documentSignatures = {
  ole: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  zip: Buffer.from([0x50, 0x4b, 0x03, 0x04]),
};

function documentMediaType(filename: string, prefix: Buffer): string | undefined {
  const document = chatDocumentType(filename);
  if (!document) return;
  if (document.signature) {
    const signature = documentSignatures[document.signature];
    if (!prefix.subarray(0, signature.length).equals(signature)) return;
  }
  return document.mediaType;
}

function sniffMediaType(prefix: Buffer): string | undefined {
  if (prefix.subarray(0, png.length).equals(png)) return "image/png";
  if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return "image/jpeg";
  if (prefix.toString("latin1", 0, 4) === "RIFF" && prefix.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (/^GIF8[79]a$/.test(prefix.toString("latin1", 0, 6))) return "image/gif";
  if (prefix.toString("latin1", 0, 5) === "%PDF-") return "application/pdf";
}
