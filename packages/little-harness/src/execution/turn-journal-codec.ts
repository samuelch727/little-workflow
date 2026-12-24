/** Marks a value JSON has no form for. An object that uses this key itself is wrapped too. */
const TAG = "$harness";

/**
 * A value as JSON that `fromSaved` turns back into the same one, with bytes, dates and URLs. Other
 * class instances become what `JSON.stringify` makes of them, which is also what a model is sent.
 */
export function toSaved(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Uint8Array) return { [TAG]: "bytes", value: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
  if (value instanceof ArrayBuffer) return { [TAG]: "buffer", value: Buffer.from(value).toString("base64") };
  if (value instanceof Date) return { [TAG]: "date", value: value.getTime() };
  if (value instanceof URL) return { [TAG]: "url", value: value.href };
  if (Array.isArray(value)) return value.map(toSaved);
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return toSaved((value as { toJSON(key: string): unknown }).toJSON(""));
  }
  const entries = Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)
    .map(([key, entry]) => [key, toSaved(entry)]));
  return Object.hasOwn(value, TAG) ? { [TAG]: "object", value: entries } : entries;
}

export function fromSaved(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(fromSaved);
  if (Object.hasOwn(value, TAG)) {
    const tagged = value as { readonly [TAG]: unknown; readonly value: never };
    switch (tagged[TAG]) {
      case "bytes": return new Uint8Array(Buffer.from(tagged.value, "base64"));
      case "buffer": return new Uint8Array(Buffer.from(tagged.value, "base64")).buffer;
      case "date": return new Date(tagged.value);
      case "url": return new URL(tagged.value);
      default: return entriesFromSaved(tagged.value);
    }
  }
  return entriesFromSaved(value);
}

function entriesFromSaved(value: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, fromSaved(entry)]));
}
