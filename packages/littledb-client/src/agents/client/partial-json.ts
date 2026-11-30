export const MAX_TOOL_INPUT_PREVIEW_LENGTH = 64 * 1024;
const MAX_DEPTH = 64;
const whitespace = /[ \t\n\r]*/y;
const stringContent = /(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*/y;
const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;

/** Repair only the unfinished end of a JSON prefix. JSON.parse still creates the data. */
export function parsePartialJson(text: string): unknown {
  if (text.length > MAX_TOOL_INPUT_PREVIEW_LENGTH) return undefined;
  let cursor = 0;
  let end = 0;
  let closing = "";

  function invalid(): never {
    throw new SyntaxError("Invalid tool input preview");
  }

  function skipWhitespace(): void {
    whitespace.lastIndex = cursor;
    whitespace.exec(text);
    cursor = whitespace.lastIndex;
  }

  function readString(): { end: number; closed: boolean } {
    stringContent.lastIndex = cursor + 1;
    stringContent.exec(text);
    const contentEnd = stringContent.lastIndex;
    if (text[contentEnd] === '"') {
      cursor = contentEnd + 1;
      return { end: cursor, closed: true };
    }
    // A split escape sequence has no value yet. Keep the preceding string content.
    if (contentEnd !== text.length && !/^\\(?:u[0-9a-fA-F]{0,3})?$/.test(text.slice(contentEnd))) invalid();
    cursor = text.length;
    return { end: contentEnd, closed: false };
  }

  function readValue(depth: number): void {
    skipWhitespace();
    const char = text[cursor];
    if (char === undefined) return;
    if (char === "{" || char === "[") {
      if (depth >= MAX_DEPTH) invalid();
      const object = char === "{";
      const close = object ? "}" : "]";
      end = ++cursor;
      skipWhitespace();
      if (text[cursor] === close) {
        end = ++cursor;
        return;
      }
      while (cursor < text.length) {
        if (object) {
          // Until the value starts, end still marks the last complete member.
          if (text[cursor] !== '"') invalid();
          if (!readString().closed) break;
          skipWhitespace();
          if (cursor === text.length) break;
          if (text[cursor++] !== ":") invalid();
        }
        readValue(depth + 1);
        skipWhitespace();
        if (cursor === text.length) break;
        const next = text[cursor++];
        if (next === close) {
          end = cursor;
          return;
        }
        if (next !== ",") invalid();
        skipWhitespace();
      }
      closing += close;
      return;
    }
    if (char === '"') {
      const string = readString();
      end = string.end;
      if (!string.closed) closing = '"';
      return;
    }
    const literal = char === "t" ? "true" : char === "f" ? "false" : char === "n" ? "null" : undefined;
    if (literal !== undefined) {
      if (text.startsWith(literal, cursor)) {
        cursor += literal.length;
        end = cursor;
      } else if (literal.startsWith(text.slice(cursor))) {
        cursor = text.length;
      } else {
        invalid();
      }
      return;
    }
    if (char === "-" && cursor + 1 === text.length) {
      cursor++;
      return;
    }
    number.lastIndex = cursor;
    if (!number.exec(text)) invalid();
    end = cursor = number.lastIndex;
    // A decimal point or exponent marker may arrive before its digits.
    if (/^(?:\.|[eE][+-]?)$/.test(text.slice(cursor))) cursor = text.length;
  }

  try {
    readValue(0);
    skipWhitespace();
    if (cursor === text.length && end !== 0) return JSON.parse(text.slice(0, end) + closing);
  } catch {
    // Malformed prefixes leave the last displayed input intact.
  }
  return undefined;
}
