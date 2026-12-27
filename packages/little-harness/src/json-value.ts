import { HarnessInputError } from "./errors.js";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** A JSON Schema document. */
export type JsonSchema = Record<string, Json>;

export type Digest = `sha256:${string}`;

const MAX_NODES = 100_000;
const MAX_DEPTH = 32;
const MAX_TEXT = 1_048_576;
const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);

/** Copies plain JSON data. Anything else (a getter, a class instance, a broken surrogate) is refused, so a hash of the copy is stable. */
export function json(value: unknown): Json {
  return copy(value, "", 0, { nodes: 0 });
}

function copy(value: unknown, path: string, depth: number, budget: { nodes: number }): Json {
  if (++budget.nodes > MAX_NODES || depth > MAX_DEPTH) invalid(path, "JSON exceeds structural limits");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    if (value.length > MAX_TEXT) invalid(path, "Expected bounded text");
    checkUnicode(value, path);
    return value;
  }
  if (Array.isArray(value)) return copyArray(value, path, depth, budget);
  return Object.fromEntries(plainEntries(value, path)
    .map(([key, field]) => [key, copy(field, `${path}/${pointer(key)}`, depth + 1, budget)]));
}

function copyArray(value: unknown[], path: string, depth: number, budget: { nodes: number }): Json[] {
  if (Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_NODES || Object.getOwnPropertySymbols(value).length > 0) {
    invalid(path, "Expected a bounded JSON array");
  }
  const descriptors: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value);
  // An array's own keys are its items and `length`.
  if (Object.keys(descriptors).length !== value.length + 1) invalid(path, "Sparse or extended arrays are unsupported");
  return Array.from({ length: value.length }, (_, index) => {
    const item = descriptors[index];
    if (!item || item.get || item.set || !item.enumerable) invalid(`${path}/${index}`, "Expected an inert array item");
    return copy(item.value, `${path}/${index}`, depth + 1, budget);
  });
}

function plainEntries(value: unknown, path: string): [string, unknown][] {
  if (typeof value !== "object" || value === null || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    invalid(path, "Expected a plain object");
  }
  if (Object.getOwnPropertySymbols(value).length > 0) invalid(path, "Symbol fields are unsupported");
  return Object.entries(Object.getOwnPropertyDescriptors(value)).map(([key, field]) => {
    checkUnicode(key, path);
    if (UNSAFE_KEYS.has(key) || !field.enumerable || field.get || field.set) invalid(`${path}/${pointer(key)}`, "Unsupported field");
    return [key, field.value];
  });
}

/** Encoding replaces a lone surrogate, which would give two different texts one hash. */
function checkUnicode(text: string, path: string): void {
  if (/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) invalid(path, "Invalid Unicode");
}

function pointer(key: string): string {
  return key.replace(/~/g, "~0").replace(/\//g, "~1");
}

function invalid(path: string, message: string): never {
  throw new HarnessInputError(`${path || "/"}: ${message}`);
}
