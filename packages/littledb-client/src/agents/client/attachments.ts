import type { FileUIPart } from "ai";
import { chatFileKind } from "../chat-file-types.js";
import type { WireFilePart } from "../protocol.js";

export type AgentUploadFile = Blob | {
  readonly data: Uint8Array | ArrayBuffer;
  readonly mediaType: string;
  readonly filename?: string | undefined;
};

export type ResizeImages = false | { readonly maxSide: number };

export type UploadFileOptions = {
  readonly resizeImages?: ResizeImages | undefined;
  readonly signal?: AbortSignal | undefined;
};

export type Attachment = { blob: Blob; filename?: string | undefined };

export function uploadBlob(file: AgentUploadFile): Attachment {
  if ("data" in file) {
    // A view can represent only a slice of its backing buffer.
    const data = ArrayBuffer.isView(file.data) ? Uint8Array.from(file.data) : file.data;
    return { blob: new Blob([data], { type: file.mediaType }), filename: file.filename };
  }
  return { blob: file, filename: "name" in file && typeof file.name === "string" ? file.name : undefined };
}

const referencePattern = /^littledb-file:([0-9a-f]{64})$/;

export function attachmentHash(url: string): string | undefined {
  const match = referencePattern.exec(url);
  return match?.[0] === url ? match?.[1] : undefined;
}

export function isAttachmentUrl(url: string): url is WireFilePart["url"] {
  return attachmentHash(url) !== undefined;
}

export function decodeFileDataUrl(part: Pick<FileUIPart, "url" | "mediaType" | "filename">): AgentUploadFile {
  const comma = part.url.indexOf(",");
  if (comma === -1 || comma < 5) throw new Error("Invalid attachment data URL.");
  const encoded = new TextEncoder().encode(part.url.slice(comma + 1));
  // Percent escapes are bytes, including values outside valid UTF-8. Decode in place.
  let length = 0;
  for (let i = 0; i < encoded.length; i++) {
    if (encoded[i] === 37) {
      const hex = String.fromCharCode(encoded[i + 1] ?? 0, encoded[i + 2] ?? 0);
      if (!/^[0-9a-f]{2}$/i.test(hex)) throw new Error("Invalid attachment data URL.");
      encoded[length++] = Number.parseInt(hex, 16);
      i += 2;
    } else {
      encoded[length++] = encoded[i]!;
    }
  }
  let data = encoded.subarray(0, length);
  if (/;base64$/i.test(part.url.slice(5, comma))) {
    const binary = atob(new TextDecoder().decode(data));
    data = Uint8Array.from(binary, byte => byte.charCodeAt(0));
  }
  return { data, mediaType: part.mediaType, filename: part.filename };
}

const resizeTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

type CanvasTools = {
  decode(blob: Blob): Promise<ImageBitmap>;
  encode(image: ImageBitmap, width: number, height: number, type: string, quality?: number, whiteBackground?: boolean): Promise<Blob | null>;
};

function browserCanvas(): CanvasTools | undefined {
  if (typeof createImageBitmap !== "function" ||
      (typeof OffscreenCanvas !== "function" && typeof document === "undefined")) return;
  return { decode: blob => createImageBitmap(blob), encode: drawImage };
}

async function resizeImage(blob: Blob, maxSide: number | undefined): Promise<Blob> {
  if (maxSide === undefined || !resizeTypes.has(blob.type)) return blob;
  const canvas = browserCanvas();
  if (canvas === undefined) return blob;
  try {
    const image = await canvas.decode(blob);
    try {
      const side = Math.max(image.width, image.height);
      if (side <= maxSide) return blob;
      const width = Math.max(1, Math.round(image.width * maxSide / side));
      const height = Math.max(1, Math.round(image.height * maxSide / side));
      const resized = await canvas.encode(image, width, height, blob.type, blob.type === "image/png" ? undefined : 0.9);
      return resized?.type === blob.type ? resized : blob;
    } finally {
      image.close();
    }
  } catch {
    return blob;
  }
}

export async function fitImage(blob: Blob, maxBytes: number, canvas = browserCanvas()): Promise<Blob | undefined> {
  if (!resizeTypes.has(blob.type) || canvas === undefined) return;
  try {
    const image = await canvas.decode(blob);
    try {
      let { width, height } = image;
      for (let pass = 0; pass < 3; pass++) {
        const encoded = await canvas.encode(image, width, height, "image/jpeg", 0.85, blob.type !== "image/jpeg");
        if (encoded?.type !== "image/jpeg") return;
        if (encoded.size <= maxBytes) return encoded;
        if (width === 1 && height === 1) return;
        // JPEG bytes roughly follow pixel area. Leave room for encoder overhead.
        const scale = 0.95 * Math.sqrt(maxBytes / encoded.size);
        width = Math.max(1, Math.floor(width * scale));
        height = Math.max(1, Math.floor(height * scale));
      }
    } finally {
      image.close();
    }
  } catch {
    // Decoding and canvas support vary across browsers. Keep the service refusal.
  }
}

export async function prepareAttachment(file: Attachment, maxSide: number | undefined): Promise<Attachment> {
  const blob = await resizeImage(file.blob, maxSide);
  return blob === file.blob ? file : { blob, filename: file.filename };
}

export async function fitAttachment(file: Attachment, maxBytes: number): Promise<Attachment | undefined> {
  if (file.blob.size <= maxBytes) return;
  const blob = await fitImage(file.blob, maxBytes);
  if (blob === undefined) return;
  const { filename } = file;
  return { blob, filename: filename && blob.type !== file.blob.type ? filename.replace(/\.[^.]*$/, "") + ".jpg" : filename };
}

/** What a file counts for in a message's size. Only pictures and PDFs go to the model as they are. */
export function messageBytes(bytes: number, mediaType: string, filename?: string): number {
  const kind = chatFileKind(mediaType, filename);
  return kind === "image" || kind === "pdf" ? bytes : 0;
}

export async function prepareMessageAttachments(
  files: readonly Attachment[],
  maxSide: number | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Attachment[] | undefined> {
  const attachments: Attachment[] = [];
  let totalBytes = 0;
  for (const file of files) {
    signal.throwIfAborted();
    const attachment = { ...await prepareAttachment(file, maxSide) };
    attachments.push(attachment);
    totalBytes += messageBytes(attachment.blob.size, attachment.blob.type, attachment.filename);
  }
  if (totalBytes <= maxBytes) return attachments;

  const images = attachments.filter(({ blob }) => blob.size > 0 && resizeTypes.has(blob.type))
    .sort((a, b) => b.blob.size - a.blob.size);
  let imageBytes = images.reduce((sum, { blob }) => sum + blob.size, 0);
  for (const image of images) {
    signal.throwIfAborted();
    const originalBytes = image.blob.size;
    // Share the required reduction across remaining images by size. A larger
    // reduction in an early image leaves more room for later ones.
    const target = Math.floor(originalBytes * (imageBytes - (totalBytes - maxBytes)) / imageBytes);
    if (target < 1) return;
    imageBytes -= originalBytes;
    const fitted = await fitAttachment(image, target);
    if (fitted === undefined) continue;
    totalBytes -= originalBytes - fitted.blob.size;
    Object.assign(image, fitted);
    if (totalBytes <= maxBytes) return attachments;
  }
}

function drawImage(image: ImageBitmap, width: number, height: number, type: string, quality?: number, whiteBackground?: boolean): Promise<Blob | null> {
  const canvas = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(width, height) :
    Object.assign(document.createElement("canvas"), { width, height });
  const context = canvas.getContext("2d");
  if (context === null) return Promise.resolve(null);
  if (whiteBackground) {
    context.fillStyle = "white";
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(image, 0, 0, width, height);
  if ("convertToBlob" in canvas) return canvas.convertToBlob({ type, ...(quality === undefined ? {} : { quality }) });
  return new Promise(resolve => canvas.toBlob(resolve, type, quality));
}
