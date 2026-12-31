import type { LocalFont } from "@zumer/snapdom";

/** The fonts that an editor registers in code. A picture is drawn outside the page, where only what it takes along is there. */
const files = new WeakMap<FontFace, BufferSource>();

// A `FontFace` does not give back its file, so it is kept from the start.
if (typeof FontFace === "function") {
  const Before = FontFace;
  globalThis.FontFace = class extends Before {
    constructor(family: string, source: string | BufferSource, descriptors?: FontFaceDescriptors) {
      super(family, source, descriptors);
      if (typeof source !== "string") files.set(this, source);
    }
  };
}

const plain = (family: string) => family.trim().replace(/^["']|["']$/gu, "");

/** The fonts in an element that no style sheet has. */
export function fontsIn(element: Element): LocalFont[] {
  const used = new Set([element, ...element.querySelectorAll("*")].flatMap(each => getComputedStyle(each).fontFamily.split(",").map(plain)));
  return [...document.fonts].flatMap(face => {
    const file = files.get(face), family = plain(face.family);
    return file && used.has(family) ? [{ family, src: addressOf(file), weight: face.weight, style: face.style }] : [];
  });
}

const addresses = new WeakMap<BufferSource, string>();
function addressOf(file: BufferSource) {
  const known = addresses.get(file);
  if (known) return known;
  const bytes = ArrayBuffer.isView(file) ? new Uint8Array(file.buffer, file.byteOffset, file.byteLength) : new Uint8Array(file);
  let letters = "";
  for (let at = 0; at < bytes.length; at += 0x8000) letters += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  const address = `data:font/ttf;base64,${btoa(letters)}`;
  addresses.set(file, address);
  return address;
}
