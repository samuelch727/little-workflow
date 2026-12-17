import type { Experimental_DownloadFunction, UIMessage } from "ai";
import { HarnessInputError } from "../errors.js";

export function isAttachmentReference(value: string): boolean {
  return typeof value === "string" && /^littledb-file:[0-9a-f]{64}$/.exec(value)?.[0] === value;
}

export function attachmentMediaType(value: unknown): string | undefined {
  if (value === "image/png" || value === "image/jpeg" || value === "image/webp" ||
      value === "image/gif" || value === "application/pdf") return value;
}

export function attachmentDownload(
  messages: readonly UIMessage[] | undefined,
  downloadFile: Experimental_DownloadFunction | undefined,
  snapshot: boolean,
  codeFlow: boolean,
  onAttachmentRead: () => void,
): Experimental_DownloadFunction | undefined {
  let hasAttachment = false;
  for (const message of messages ?? []) {
    for (const part of message.parts) {
      if (part?.type !== "file" || !/^littledb-file:/i.test(part.url)) continue;
      if (message.role !== "user" || !isAttachmentReference(part.url) || !attachmentMediaType(part.mediaType) ||
          (part.filename !== undefined && typeof part.filename !== "string") ||
          Object.keys(part).some(key => key !== "type" && key !== "url" && key !== "mediaType" && key !== "filename")) {
        throw new HarnessInputError("Invalid chat attachment reference.");
      }
      hasAttachment = true;
    }
  }
  if (snapshot && (hasAttachment || downloadFile)) {
    throw new HarnessInputError("Attachments are unavailable for execution snapshots.");
  }
  if (hasAttachment && (codeFlow || !downloadFile)) {
    throw new HarnessInputError("Attachments require a model turn with a host downloadFile function.");
  }
  if (!downloadFile) return;
  return async requests => {
    if (!requests.length) return [];
    const scoped = hasAttachment || requests.some(({ url }) => url.protocol === "littledb-file:");
    if (scoped && requests.some(({ url }) => !isAttachmentReference(url.href))) {
      throw new HarnessInputError("Only chat attachment references can be read in an attachment turn.");
    }
    try {
      const results = await downloadFile(requests);
      if (results.length !== requests.length ||
          (scoped && requests.some((_, index) => !(results[index]?.data instanceof Uint8Array)))) {
        throw new Error("Invalid download result.");
      }
      if (scoped) onAttachmentRead();
      return results;
    } catch {
      throw new HarnessInputError("An attachment could not be read.");
    }
  };
}
