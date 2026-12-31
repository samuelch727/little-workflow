import { diagnoseNetworkError, safeMessage, type NetworkDiagnostic, type NetworkProblem } from "./network-diagnostics.js";
import { retryAfterSeconds } from "./retry-after.js";
import { isRecord } from "./util.js";

/** A LittleDB request that failed: an HTTP error status, a timeout, or no connection at all. */
export class LittleDBError extends Error {
  /** The HTTP status, or 0 when no response arrived (connection refused, DNS, timeout). */
  readonly status: number;
  /** LittleDB's error code (`not_found`, `bad_request`, ...), `network` or `timeout`. */
  readonly code: string;
  readonly details?: unknown;
  /** Classified connection failure, when no HTTP response arrived. */
  readonly problem?: NetworkProblem;
  /** Safe, actionable connection guidance. */
  readonly hint?: string;
  /** The service's Retry-After for a rate limit, in seconds, when supplied. */
  readonly retryAfterSeconds?: number;

  constructor(message: string, status: number, code: string, details?: unknown, diagnostic?: NetworkDiagnostic & { readonly cause: unknown }, retryAfter?: number) {
    super(message, diagnostic === undefined ? undefined : { cause: diagnostic.cause });
    this.name = "LittleDBError";
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
    if (retryAfter !== undefined) this.retryAfterSeconds = retryAfter;
    if (diagnostic !== undefined) {
      this.problem = diagnostic.problem;
      if (diagnostic.hint !== undefined) this.hint = diagnostic.hint;
    }
  }

  /** Worth trying again: no response, a timeout, 408, 429 or a 5xx. */
  get retryable(): boolean {
    return retryableStatus(this.status);
  }
}

function retryableStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

export function isLittleDBProblem(body: unknown): body is { error: { code: string; message: string } } {
  return isRecord(body) && isRecord(body.error) && typeof body.error.code === "string" && typeof body.error.message === "string";
}

/** LittleDB answers with a JSON object, and refuses with its own error code. A sign-in or block page in between does neither. */
export function isLittleDBAnswer(status: number, body: unknown): boolean {
  return status >= 200 && status < 300 ? isRecord(body) : isLittleDBProblem(body);
}

/** For a request that is sent again until LittleDB itself takes or refuses it. A 413 is about the request, whoever says it. */
export function requireLittleDBAnswer(status: number, body: unknown): void {
  if (isLittleDBAnswer(status, body) || status === 413 || retryableStatus(status)) return;
  throw new LittleDBError(`Something answered HTTP ${status}, but not as LittleDB does.`, status, "unexpected_response");
}

/** LittleDB did not take the request, but may later: no answer, one worth trying again, or one that isn't LittleDB's. */
export function isAway(error: unknown): boolean {
  return !(error instanceof LittleDBError) || error.retryable || error.code === "unexpected_response";
}

export type RequestOptions = {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Keep calls carrying a signed-in person's identity on the configured origin. */
  readonly redirect?: "manual";
  /** Sent beside the key and the content type, which they can't replace. */
  readonly headers?: Readonly<Record<string, string>>;
};

/** Runs before HTTP fallback errors can include an untrusted response body. */
type ResponseValidator = (status: number, body: unknown, headers: Headers) => void;

export type Transport = {
  /** The API base, ending in `/v1`. */
  readonly baseUrl: string;
  stream(path: string, options?: RequestOptions): Promise<ReadableStream<Uint8Array>>;
  request<T>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown, options?: RequestOptions, validateResponse?: ResponseValidator): Promise<T>;
};

/** `http://host:7340`, `http://host:7340/` and `http://host:7340/v1` all mean the same API. */
export function apiBase(url: string): string {
  const trimmed = url.trim().replace(/\/+$/u, "");
  if (trimmed.length === 0) throw new TypeError("LittleDB url is empty.");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

export function createTransport(options: {
  readonly url: string;
  readonly apiKey: string;
  readonly fetch?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
}): Transport {
  const baseUrl = apiBase(options.url);
  const doFetch = options.fetch ?? globalThis.fetch;
  const defaultTimeout = options.timeoutMs ?? 10_000;
  // Kept in a closure, never on the returned object, so it cannot end up in a log line.
  const authorization = `Bearer ${options.apiKey}`;

  const safe = (value: unknown) => safeMessage(value, [options.apiKey]).replace(/\s+/g, " ").trim();

  function networkError(method: string, path: string, error: unknown, timedOut: boolean, timeoutMs: number): LittleDBError {
    const diagnostic = diagnoseNetworkError(error, { url: baseUrl, customFetch: options.fetch !== undefined, timedOut });
    const reason = safe(diagnostic.reason);
    const hint = diagnostic.hint === undefined ? undefined : safe(diagnostic.hint);
    return new LittleDBError(
      safe(`LittleDB ${method} ${path} ${timedOut ? `timed out after ${timeoutMs} ms` : "failed"}: ${reason}${hint ? `. ${hint}` : ""}`),
      0,
      timedOut ? "timeout" : "network",
      undefined,
      { ...diagnostic, reason, ...(hint === undefined ? {} : { hint }), cause: error },
    );
  }

  function parseResponse(method: string, path: string, response: Response, text: string, validateResponse?: ResponseValidator): unknown {
    let json: unknown;
    try { json = JSON.parse(text); } catch { /* Some proxies return plain text. */ }
    validateResponse?.(response.status, json, response.headers);
    if (!response.ok) {
      const error = (json as { error?: { code?: unknown; message?: unknown; details?: unknown } } | undefined)?.error;
      const message = typeof error?.message === "string" ? error.message : text.slice(0, 300) || response.statusText;
      throw new LittleDBError(
        safe(`LittleDB ${method} ${path} → HTTP ${response.status}: ${message}`),
        response.status,
        typeof error?.code === "string" ? safe(error.code) : `http_${response.status}`,
        error?.details,
        undefined,
        response.status === 429 ? retryAfterSeconds(response.headers) : undefined,
      );
    }
    return json;
  }

  return {
    baseUrl,
    async stream(path, requestOptions = {}) {
      const timeoutMs = requestOptions.timeoutMs ?? defaultTimeout;
      const timeout = new AbortController();
      const signal = requestOptions.signal === undefined
        ? timeout.signal
        : AbortSignal.any([timeout.signal, requestOptions.signal]);
      const timer = setTimeout(() => timeout.abort(new DOMException("Timed out", "TimeoutError")), timeoutMs);
      let response: Response;
      let errorBody: string | undefined;
      try {
        signal.throwIfAborted();
        response = await doFetch(`${baseUrl}${path}`, {
          headers: { authorization, accept: "text/event-stream" },
          signal,
        });
        if (!response.ok) errorBody = await response.text();
      } catch (error) {
        throw networkError("GET", path, error, timeout.signal.aborted && signal.reason === timeout.signal.reason, timeoutMs);
      } finally {
        clearTimeout(timer);
      }
      if (errorBody !== undefined) parseResponse("GET", path, response, errorBody);
      if (response.body === null) {
        throw new LittleDBError("LittleDB returned an empty event stream.", response.status, "unexpected_response");
      }
      return response.body;
    },
    async request<T>(
      method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
      path: string,
      body?: unknown,
      requestOptions: RequestOptions = {},
      validateResponse?: ResponseValidator,
    ): Promise<T> {
      const timeoutMs = requestOptions.timeoutMs ?? defaultTimeout;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = requestOptions.signal === undefined ? timeout : AbortSignal.any([timeout, requestOptions.signal]);
      let response: Response;
      let text: string;
      try {
        signal.throwIfAborted();
        response = await doFetch(`${baseUrl}${path}`, {
          method,
          ...(requestOptions.redirect ? { redirect: requestOptions.redirect } : {}),
          headers: {
            ...requestOptions.headers,
            authorization,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal,
        });
        text = await response.text();
      } catch (error) {
        const timedOut = (timeout.aborted && signal.reason === timeout.reason) || (error instanceof Error && error.name === "TimeoutError");
        throw networkError(method, path, error, timedOut, timeoutMs);
      }
      return parseResponse(method, path, response, text, validateResponse) as T;
    },
  };
}
