import { Unreadable } from "./unreadable.ts";

/** Browsers show it, and Office and PDF files have no room for it. */
export const isWebP = (data: Uint8Array) => String.fromCharCode(...data.subarray(0, 4), ...data.subarray(8, 12)) === "RIFFWEBP";

/** How big a picture is, from its first bytes. */
export function sizeOfPicture(data: Uint8Array): { width: number; height: number; mediaType: string } {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (data[0] === 0x89 && data[1] === 0x50) return { width: view.getUint32(16), height: view.getUint32(20), mediaType: "image/png" };
  if (data[0] === 0x47 && data[1] === 0x49) return { width: view.getUint16(6, true), height: view.getUint16(8, true), mediaType: "image/gif" };
  if (data[0] === 0xff && data[1] === 0xd8) {
    for (let at = 2; at + 9 < data.length;) {
      if (data[at] !== 0xff) { at++; continue; }
      const mark = data[at + 1]!;
      if (mark >= 0xc0 && mark <= 0xcf && mark !== 0xc4 && mark !== 0xc8 && mark !== 0xcc) return { width: view.getUint16(at + 7), height: view.getUint16(at + 5), mediaType: "image/jpeg" };
      at += mark === 0xff ? 1 : 2 + view.getUint16(at + 2);
    }
  }
  throw new Unreadable("Office takes pictures as PNG, JPEG or GIF.");
}
