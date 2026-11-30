import { UnauthorizedError } from "@ai-sdk/mcp";

/** Project diagnostics from scratch. SDK errors may contain raw URLs, response bodies and causes. */
export function mcpTransportError(server: string, endpoint: URL, operation: string, status?: number): Error {
  const error = new Error(`MCP ${operation} failed for ${server} (${endpoint.origin}${endpoint.pathname})${status === undefined ? "" : `, HTTP ${status}`}.`);
  return status === undefined ? error : Object.assign(error, { statusCode: status });
}

export function mcpHttpStatus(error: unknown): number | undefined {
  const seen = new Set<object>();
  try {
    while (error !== null && typeof error === "object" && !seen.has(error) && seen.size < 12) {
      seen.add(error);
      if (error instanceof UnauthorizedError) return 401;
      const { status, statusCode, response, cause } = error as {
        status?: unknown;
        statusCode?: unknown;
        response?: { status?: unknown };
        cause?: unknown;
      };
      for (const code of [statusCode, status, response?.status]) {
        if (typeof code === "number" && Number.isInteger(code) && code >= 400 && code <= 599) return code;
      }
      // The SDK's SSE startup path includes the numeric status only in this fixed prefix.
      const sse = error instanceof Error ? /^MCP SSE Transport Error: ([45]\d\d)\b/.exec(error.message)?.[1] : undefined;
      if (sse !== undefined) return Number(sse);
      error = cause;
    }
  } catch {
    // A custom fetch can throw an arbitrary object, including getters. Discard it.
  }
  return undefined;
}

/** Display diagnostics may include URLs from the resolver. Keep only their origin and path. */
export function mcpDisplayText(value: string): string {
  return value.replace(/https?:\/\/[^\s<>"']+/gi, (candidate) => {
    try {
      const url = new URL(candidate);
      return `${url.origin}${url.pathname}`;
    } catch {
      return "[redacted]";
    }
  });
}

// Known credentials (plan D17). A server's text is searched for these values and nothing else.

/** A credential part shorter than this cannot be searched for without damaging ordinary text. */
export const MCP_MIN_SEARCHED_LENGTH = 12;

export const MCP_DECLARED_TOO_SHORT =
  "The sign-in value for this server is shorter than 12 characters, so it cannot be protected. Use a longer one.";

const CREDENTIAL_WORDS = new Set([
  "authorization", "auth", "token", "key", "apikey", "secret", "password", "passwd", "pwd", "cookie",
  "session", "sessionid", "sid", "credential", "credentials", "signature", "sig", "jwt", "bearer", "pat",
]);

/** `Bearer x`, `Basic x`, `Token x`: the part after the scheme word is the credential. */
const SCHEME_VALUE = /^(?:bearer|basic|token)[ \t]+(\S[\s\S]*)$/i;
/** A header wired by hand is known by shape when it starts with one of these and a space. */
const AUTHORIZATION_SHAPE = /^(?:bearer|basic) /i;

/** The name cut into words at `-`, `_`, `.` and where a lower-case letter meets an upper-case one. */
export function mcpNameHasCredentialWord(name: string): boolean {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[-_.\s]+/)
    .some((word) => CREDENTIAL_WORDS.has(word.toLowerCase()));
}

function credentialPart(value: string): string {
  const trimmed = value.trim();
  return SCHEME_VALUE.exec(trimmed)?.[1]?.trim() ?? trimmed;
}

export type McpNotSearched = { readonly header: string } | { readonly parameter: string };

export type McpKnownCredentials = {
  /** Every literal to replace in what the server writes back, each at least 12 characters. */
  readonly values: readonly string[];
  /** The first header the resolver returned whose credential part is under 12 characters. */
  readonly declaredTooShort?: string;
  /** Values wired by hand that look like credentials but are too short to search for. */
  readonly notSearched: readonly McpNotSearched[];
};

/**
 * Builds the known credentials for one server and one turn, exactly as plan D17 lists them:
 * every header value a resolver returned; a header or query value wired by hand whose name has
 * a credential word; a header value wired by hand that starts with `Bearer` or `Basic`.
 */
export function mcpKnownCredentials(
  endpoint: URL,
  wiredHeaders: Readonly<Record<string, string>> | undefined,
  declaredHeaders: Readonly<Record<string, string>> | undefined,
): McpKnownCredentials {
  const values = new Set<string>();
  const notSearched: McpNotSearched[] = [];
  const reported = new Set<string>();
  let declaredTooShort: string | undefined;
  const add = (value: string, encoded: boolean): boolean => {
    const part = credentialPart(value);
    if (part.length < MCP_MIN_SEARCHED_LENGTH) return false;
    for (const literal of [value, value.trim(), part]) {
      values.add(literal);
      if (encoded) values.add(encodeURIComponent(literal));
    }
    return true;
  };

  const declaredNames = new Set<string>();
  for (const [name, raw] of Object.entries(declaredHeaders ?? {})) {
    declaredNames.add(name.toLowerCase());
    if (!add(typeof raw === "string" ? raw : String(raw), false)) declaredTooShort ??= name.toLowerCase();
  }

  for (const [name, raw] of Object.entries(wiredHeaders ?? {})) {
    // A resolver header replaces a header of the same name: the wired value is never sent.
    if (declaredNames.has(name.toLowerCase())) continue;
    const value = typeof raw === "string" ? raw : String(raw);
    if (!mcpNameHasCredentialWord(name) && !AUTHORIZATION_SHAPE.test(value.trimStart())) continue;
    if (!add(value, false) && !reported.has(`header:${name.toLowerCase()}`)) {
      reported.add(`header:${name.toLowerCase()}`);
      notSearched.push({ header: name });
    }
  }

  for (const [name, value, written] of queryEntries(endpoint)) {
    if (!mcpNameHasCredentialWord(name)) continue;
    if (add(value, true)) {
      if (written.length >= MCP_MIN_SEARCHED_LENGTH) values.add(written);
    } else if (!reported.has(`parameter:${name}`)) {
      reported.add(`parameter:${name}`);
      notSearched.push({ parameter: name });
    }
  }

  return {
    values: [...values],
    ...(declaredTooShort === undefined ? {} : { declaredTooShort }),
    notSearched,
  };
}

/** Each query parameter's decoded name and value, and the value as written in the URL. */
function queryEntries(endpoint: URL): [name: string, value: string, written: string][] {
  const entries: [string, string, string][] = [];
  for (const pair of endpoint.search.slice(1).split("&")) {
    if (pair === "") continue;
    const at = pair.indexOf("=");
    const written = at < 0 ? "" : pair.slice(at + 1);
    for (const [name, value] of new URLSearchParams(pair)) entries.push([name, value, written]);
  }
  return entries;
}

export type McpRedactor = {
  /** Replaces every exact copy of a known credential with `[redacted]`. */
  readonly text: (text: string) => string;
  /** The same for every string in a JSON value; a number equal to a known value becomes `0`. */
  readonly value: <T>(value: T) => T;
};

const IDENTITY: McpRedactor = { text: (text) => text, value: (value) => value };

export function mcpRedactor(values: readonly string[]): McpRedactor {
  const literals = [...new Set(values)].filter((value) => value.length >= MCP_MIN_SEARCHED_LENGTH);
  if (literals.length === 0) return IDENTITY;
  const pattern = new RegExp(
    literals
      .sort((a, b) => b.length - a.length)
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("|"),
    "g",
  );
  const known = new Set(literals);
  const text = (input: string) => input.replace(pattern, "[redacted]");
  const walk = (input: unknown, seen: WeakSet<object>): unknown => {
    if (typeof input === "string") return text(input);
    // Only an exact match: a number that merely contains a known value is ordinary data.
    if (typeof input === "number") return known.has(String(input)) ? 0 : input;
    if (input === null || typeof input !== "object") return input;
    const isArray = Array.isArray(input);
    if (!isArray && Object.prototype.toString.call(input) !== "[object Object]") return input;
    if (seen.has(input)) return "[circular]";
    seen.add(input);
    // Member names never change. fromEntries keeps a `__proto__` member an own property.
    const output = isArray
      ? input.map((entry) => walk(entry, seen))
      : Object.fromEntries(Object.entries(input).map(([name, entry]) => [name, walk(entry, seen)]));
    seen.delete(input);
    return output;
  };
  return { text, value: <T>(input: T) => walk(input, new WeakSet()) as T };
}

// A server's own error (plan D17). The harness passes on a JSON-RPC error's code and message
// only when its own fetch wrapper saw that answer arrive. Nothing is read from an SDK error
// except a whole-number `code` and a `message`, compared with what was seen on the wire.

/** A body or one event of an event stream larger than this is not read. */
export const MCP_WIRE_READ_LIMIT = 64 * 1024;
const MCP_SERVER_ERROR_LIMIT = 500;

export type McpErrorNote = { readonly code: number; readonly message: string };

export type McpWireNotes = {
  /** Wraps a transport `fetch`: notes `tools/call` ids sent and JSON-RPC errors answered to them. */
  readonly wrap: (fetchImpl: typeof fetch) => typeof fetch;
  /** Uses up the note that matches this error's whole-number `code` and `message`, if any. */
  readonly take: (error: unknown) => McpErrorNote | undefined;
};

export function mcpWireNotes(): McpWireNotes {
  const sent = new Set<string | number>();
  const notes: McpErrorNote[] = [];

  const noteRequest = (body: unknown) => {
    if (typeof body !== "string") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return;
    }
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if (message === null || typeof message !== "object") continue;
      const { method, id } = message as { method?: unknown; id?: unknown };
      if (method === "tools/call" && (typeof id === "number" || typeof id === "string")) sent.add(id);
    }
  };

  const noteAnswer = (parsed: unknown) => {
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
      if (message === null || typeof message !== "object" || Array.isArray(message)) continue;
      const answer = message as { jsonrpc?: unknown; id?: unknown; method?: unknown; error?: unknown; result?: unknown };
      if (answer.jsonrpc !== "2.0" || "method" in answer) continue;
      if ((typeof answer.id !== "number" && typeof answer.id !== "string") || !sent.has(answer.id)) continue;
      if (!("error" in answer) && !("result" in answer)) continue;
      sent.delete(answer.id);
      const error = answer.error;
      if (error === null || typeof error !== "object") continue;
      const { code, message: text } = error as { code?: unknown; message?: unknown };
      if (typeof code === "number" && Number.isInteger(code) && typeof text === "string") notes.push({ code, message: text });
    }
  };

  const watch = (response: Response): Response => {
    if (response.status < 200 || response.status > 299 || response.status === 204 || response.status === 205) return response;
    if (response.body === null) return response;
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    const reader = type.includes("text/event-stream") ? eventStreamReader(noteAnswer)
      : type.includes("application/json") ? jsonReader(noteAnswer)
        : undefined;
    if (reader === undefined) return response;
    // Pass every chunk on first, then read it: the stream is never held back.
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        try {
          reader.push(chunk);
        } catch {
          reader.stop();
        }
      },
      flush() {
        try {
          reader.end();
        } catch {
          // An answer that cannot be read leaves no note.
        }
      },
    }));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  };

  return {
    wrap: (fetchImpl) => async (input, init) => {
      noteRequest(init?.body);
      return watch(await fetchImpl(input, init));
    },
    take: (error) => {
      if (error === null || typeof error !== "object") return undefined;
      let code: unknown;
      let message: unknown;
      try {
        ({ code, message } = error as { code?: unknown; message?: unknown });
      } catch {
        return undefined;
      }
      if (typeof code !== "number" || !Number.isInteger(code) || typeof message !== "string") return undefined;
      const index = notes.findIndex((note) => note.code === code && note.message === message);
      return index < 0 ? undefined : notes.splice(index, 1)[0];
    },
  };
}

/** The error a tool call fails with when the server's own JSON-RPC error was seen on the wire. */
export function mcpServerError(server: string, endpoint: URL, note: McpErrorNote, redactor: McpRedactor): Error {
  let message = redactor.text(note.message);
  if (message.length > MCP_SERVER_ERROR_LIMIT) {
    message = message.slice(0, MCP_SERVER_ERROR_LIMIT);
    // Never end on half of a surrogate pair.
    if (/[\uD800-\uDBFF]$/.test(message)) message = message.slice(0, -1);
  }
  return new Error(`MCP tool call failed for ${server} (${endpoint.origin}${endpoint.pathname}): ${note.code} ${message}`);
}

type WireReader = { push(chunk: Uint8Array): void; end(): void; stop(): void };

function concat(parts: readonly Uint8Array[], size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
}

function isBytes(chunk: unknown): chunk is Uint8Array {
  return chunk instanceof Uint8Array;
}

/** A JSON body is read once, at its end. */
function jsonReader(onMessage: (parsed: unknown) => void): WireReader {
  let parts: Uint8Array[] = [];
  let size = 0;
  let stopped = false;
  const stop = () => {
    stopped = true;
    parts = [];
  };
  return {
    push(chunk) {
      if (stopped) return;
      if (!isBytes(chunk)) return stop();
      size += chunk.byteLength;
      if (size > MCP_WIRE_READ_LIMIT) return stop();
      parts.push(chunk.slice());
    },
    end() {
      if (stopped) return;
      const text = new TextDecoder().decode(concat(parts, size));
      stop();
      onMessage(JSON.parse(text));
    },
    stop,
  };
}

const LF = 0x0a;
const CR = 0x0d;

/** An event stream is read event by event, as each event's blank line passes. */
function eventStreamReader(onMessage: (parsed: unknown) => void): WireReader {
  let parts: Uint8Array[] = [];
  let size = 0;
  let oversized = false;
  let stopped = false;
  let lineLength = 0;
  let afterCR = false;
  const add = (bytes: Uint8Array) => {
    if (oversized || bytes.byteLength === 0) return;
    size += bytes.byteLength;
    if (size > MCP_WIRE_READ_LIMIT) {
      oversized = true;
      parts = [];
      return;
    }
    parts.push(bytes.slice());
  };
  const dispatch = () => {
    const bytes = oversized ? undefined : concat(parts, size);
    parts = [];
    size = 0;
    oversized = false;
    if (bytes === undefined || bytes.byteLength === 0) return;
    let type = "";
    const data: string[] = [];
    for (const line of new TextDecoder().decode(bytes).split(/\r\n|\r|\n/)) {
      if (line === "" || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "data") data.push(value);
      else if (field === "event") type = value;
    }
    if (data.length === 0 || (type !== "" && type !== "message")) return;
    try {
      onMessage(JSON.parse(data.join("\n")));
    } catch {
      // Not JSON: no note.
    }
  };
  return {
    push(chunk) {
      if (stopped) return;
      if (!isBytes(chunk)) {
        stopped = true;
        parts = [];
        return;
      }
      let start = 0;
      for (let index = 0; index < chunk.byteLength; index += 1) {
        const byte = chunk[index];
        if (byte === LF && afterCR) {
          // The second half of CRLF: the CR already ended the line.
          afterCR = false;
          continue;
        }
        if (byte === LF || byte === CR) {
          afterCR = byte === CR;
          if (lineLength === 0) {
            add(chunk.subarray(start, index));
            dispatch();
            start = index + 1;
          }
          lineLength = 0;
        } else {
          afterCR = false;
          lineLength += 1;
        }
      }
      add(chunk.subarray(start));
    },
    end() {
      // An event without its closing blank line is not dispatched, as in an event stream parser.
      parts = [];
      stopped = true;
    },
    stop() {
      stopped = true;
      parts = [];
    },
  };
}
