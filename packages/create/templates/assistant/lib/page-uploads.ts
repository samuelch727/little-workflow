"use client";

import { useSyncExternalStore } from "react";
import { endingOf, mostBytes } from "./document-kinds";
import { fileAddress, fileIds, type FileRef } from "./page-file-refs";

// Files on their way from a form to the app. Each goes as soon as the person picked it, while they fill in the rest, and
// saving waits for those that it names. The page only ever has their names.

export type Upload = {
  /** How much of it is there, from 0 to 1. */
  done: number;
  failed?: boolean;
  /** Where this tab has it. */
  shown?: string;
  /** In bytes, as it was picked and as it goes. */
  was: number; size?: number;
};
type Going = Upload & { send: () => Promise<void>; going: Promise<void> };

const uploads = new Map<string, Going>(), listeners = new Set<() => void>();
let snapshot: ReadonlyMap<string, Upload> = new Map();
const change = (id: string, change: Partial<Going>) => {
  uploads.set(id, { ...uploads.get(id)!, ...change });
  snapshot = new Map(uploads);
  for (const listener of listeners) listener();
};
const listen = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** All that was picked since this tab was opened. */
export const useUploads = () => useSyncExternalStore(listen, () => snapshot, () => snapshot);

/** Where a file is: in this tab, when somebody picked it here, or in the app. */
export const addressOf = (id: string) => uploads.get(id)?.shown ?? fileAddress(id);

/** In pixels. A photo needs no more for a large screen, or for somebody to read a label in it. */
const longest = 2000;
/** One after the other. A phone has no room for ten open photos. */
let before: Promise<unknown> = Promise.resolve();
function inTurn(work: () => Promise<Blob>) {
  const now = before.then(work);
  before = now;
  return now;
}

/** A photo as it goes: smaller, and without what the camera wrote into it, such as the place. Anything else stays as it is, and so does a picture that this browser can't open. */
async function smaller(file: File): Promise<Blob> {
  const bitmap = await createImageBitmap(file).catch(() => undefined);
  if (!bitmap) return file;
  const scale = Math.min(1, longest / Math.max(bitmap.width, bitmap.height)), canvas = document.createElement("canvas"), pen = canvas.getContext("2d")!;
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  pen.fillStyle = "#ffffff";
  pen.fillRect(0, 0, canvas.width, canvas.height);
  pen.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const as = (type: string) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, type, 0.85));
  // A screenshot has sharp letters, which are smaller as PNG.
  const [jpeg, png] = [await as("image/jpeg"), file.type === "image/png" ? await as("image/png") : null];
  return png && (!jpeg || png.size <= jpeg.size) ? png : jpeg ?? file;
}

/** What browsers open as a picture. An animation stays one. */
const isPhoto = ({ name, type }: File) => type.startsWith("image/") && type !== "image/gif" && type !== "image/svg+xml" || /^hei[cf]$/u.test(endingOf(name));
export const isTooLarge = (file: File) => file.size > mostBytes && !isPhoto(file);

let staysHere = false;
/** From now on nothing is sent. The assistant tries a page with this, in a frame of its own. */
export const keepHere = () => { staysHere = true; };

/** Sends a file to a page, and gives at once what the form has of it. */
export function upload(page: string, file: File, { original = false } = {}): FileRef {
  const id = `file_${[...crypto.getRandomValues(new Uint8Array(16))].map(byte => byte.toString(16).padStart(2, "0")).join("")}`;
  let ready: Promise<Blob> | undefined;
  const send = async () => {
    change(id, { done: 0, failed: false });
    try {
      const data = await (ready ??= original || !isPhoto(file) ? Promise.resolve(file) : inTurn(() => smaller(file).catch(() => file)));
      change(id, { size: data.size, ...!uploads.get(id)!.shown && { shown: URL.createObjectURL(data) } });
      if (!staysHere) await put(`${fileAddress(id)}?${new URLSearchParams({ page, name: file.name })}`, data, done => change(id, { done }));
      change(id, { done: 1 });
    } catch (error) {
      change(id, { failed: true });
      throw error;
    }
  };
  uploads.set(id, { done: 0, was: file.size, send, going: Promise.resolve() });
  again(id);
  return { id, name: file.name, type: file.type || "application/octet-stream", size: file.size };
}

/** Sends it once more. */
export function again(id: string) {
  const going = uploads.get(id)!.send();
  // Whoever saves hears of it, and the form shows it.
  going.catch(() => {});
  change(id, { going });
}

/** Waits until the app has every file that is named in `order`. What failed before is sent once more. */
export async function uploaded(order: unknown) {
  const ids = fileIds(JSON.stringify(order) ?? "").filter(id => uploads.has(id));
  for (const id of ids) if (uploads.get(id)!.failed) again(id);
  await Promise.all(ids.map(id => uploads.get(id)!.going));
}

/** With `fetch` nobody sees how far it is. */
const put = (address: string, data: Blob, onProgress: (done: number) => void) => new Promise<void>((resolve, reject) => {
  const request = new XMLHttpRequest(), fail = (words = "A file did not get through. Check your connection and try again.") => reject(new Error(words));
  request.open("PUT", address);
  request.responseType = "json";
  request.upload.onprogress = ({ loaded, total }) => onProgress(Math.min(0.99, loaded / total));
  request.onload = () => request.status < 300 ? resolve() : fail((request.response as { message?: string } | null)?.message);
  request.onerror = () => fail();
  request.send(data);
});
