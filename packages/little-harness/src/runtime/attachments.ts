import { createDownload, type Experimental_DownloadFunction, type UIMessage } from "ai";
import { HarnessInputError } from "../errors.js";
import { isToolFileReference, readToolFile, type ToolFileView } from "../tool-content.js";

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
  /** The turn's tool files, once its host prepared it. Their references are read only from there. */
  toolFiles?: () => ToolFileView | undefined,
): Experimental_DownloadFunction | undefined {
  let hasAttachment = false;
  for (const message of messages ?? []) {
    for (const part of message.parts) {
      // A tool's file is read for the tool result that kept it, never for a message.
      if (part?.type === "file" && /^harness-tool-file:/i.test(part.url)) throw new HarnessInputError("Invalid chat attachment reference.");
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
  if (!downloadFile && !toolFiles) return;
  const hostDownload = downloadFile;
  const fromHost: Experimental_DownloadFunction = async requests => {
    if (!requests.length) return [];
    const scoped = hasAttachment || requests.some(({ url }) => url.protocol === "littledb-file:");
    if (!hostDownload) {
      if (scoped) throw new HarnessInputError("Attachments require a model turn with a host downloadFile function.");
      return Promise.all(requests.map(async ({ url, isUrlSupportedByModel }) =>
        isUrlSupportedByModel ? null : await defaultDownload({ url })));
    }
    if (scoped && requests.some(({ url }) => !isAttachmentReference(url.href))) {
      throw new HarnessInputError("Only chat attachment references can be read in an attachment turn.");
    }
    try {
      const results = await hostDownload(requests);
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
  if (!toolFiles) return fromHost;
  return async requests => {
    const tool = requests.map(({ url }) => isToolFileReference(url.href));
    if (!tool.some(Boolean)) return fromHost(requests);
    const view = toolFiles();
    const own = await Promise.all(requests.map(async ({ url }, index) => {
      if (!tool[index]) return undefined;
      const data = await readToolFile(view, url.href).catch(() => undefined);
      // Checked when the tool's result was given to the model: a file gone since then fails the request.
      if (data === undefined) throw new HarnessInputError("A tool's file could not be read.");
      return { data, mediaType: undefined };
    }));
    // A tool's own file is not a person's attachment: the turn's errors stay as they are.
    const rest = requests.filter((_, index) => !tool[index]);
    const others = rest.length ? await fromHost(rest) : [];
    let next = 0;
    return own.map(file => file ?? others[next++] ?? null);
  };
}

const defaultDownload = createDownload();
