import { admitRedacted, RedactionError, type Redact } from "./redact.js";
import { ScoreSchema, SpanSchema, TraceSchema, type IngestBatch, type ScoreInput, type SpanInput, type TraceInput } from "./contract.js";
import { isAway, LittleDBError, requireLittleDBAnswer, type Transport } from "./http.js";
import type { Outbox, Unsent } from "./outbox.js";
import { MAX_TIMER_MS } from "./util.js";

/** Something went wrong off the app's path: a dropped batch, a full queue, an unreachable server. */
export type LittleDBErrorHandler = (error: unknown, context: { readonly operation: string; readonly dropped?: number; readonly attempts?: number }) => void;

export const EXPORTER_FLUSH_INTERVAL_MS = 1_000;
export const EXPORTER_MAX_ATTEMPTS = 5;
export const EXPORTER_RETRY_BASE_MS = 500;

/** The upper end of the exporter's retry jitter, for a one-based failed attempt. */
export function exporterRetryDelayMs(attempt: number, baseMs = EXPORTER_RETRY_BASE_MS): number {
  return baseMs * 2 ** (attempt - 1);
}

export type ExporterOptions = {
  readonly redact?: Redact | undefined;
  readonly transport: Transport;
  /** Send what is queued at least this often. Default 1000 ms. */
  readonly flushIntervalMs?: number | undefined;
  /** Items (traces + spans + scores) per request. Default 500. */
  readonly maxBatch?: number | undefined;
  /** Items held in memory while LittleDB is slow or down; the oldest are dropped beyond it. Default 10 000. */
  readonly maxQueue?: number | undefined;
  /** Attempts per batch before it is dropped. Default 5. */
  readonly maxAttempts?: number | undefined;
  /** First retry delay; doubles each attempt, with jitter. Default 500 ms. */
  readonly retryBaseMs?: number | undefined;
  readonly onError: LittleDBErrorHandler;
  /** Where a batch waits when LittleDB does not take it. Without one it is dropped. */
  readonly outbox?: Promise<Outbox | undefined> | undefined;
  /** Test seam for the retry delay. */
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
};

export type ExporterStats = {
  /** Items waiting to be sent. */
  readonly queued: number;
  /** Items LittleDB accepted. */
  readonly sent: number;
  /** Items dropped: invalid, rejected by LittleDB, out of retries, or pushed out of a full queue. */
  readonly dropped: number;
  /** Only with a `dir`: items put there because LittleDB did not take them. They are not in LittleDB until a later send. */
  readonly saved?: number;
};

export type Exporter = {
  /** Queue traces, spans and scores. Never throws and never waits on the network. */
  enqueue(batch: IngestBatch): void;
  /**
   * Send everything queued so far (retrying as configured). Never throws. False when something
   * is not in LittleDB but waits: on disk, or still queued because LittleDB accepted no batch for
   * `quietMs`. Leave `quietMs` out where a run must be in before you go on.
   */
  flush(quietMs?: number): Promise<boolean>;
  /**
   * Flush, then stop; later items are dropped. Once LittleDB has accepted no batch for `quietMs`,
   * what is left goes to disk, or is dropped where there is none.
   */
  shutdown(quietMs?: number): Promise<void>;
  stats(): ExporterStats;
};

type Item =
  | { readonly kind: "trace"; readonly value: TraceInput }
  | { readonly kind: "span"; readonly value: SpanInput }
  | { readonly kind: "score"; readonly value: ScoreInput };

/**
 * The background half of the client: a bounded, ordered queue sent to `POST /v1/ingest` in
 * batches. Ingest is an upsert, so a batch whose response was lost can be sent again without
 * duplicating anything; that is what makes retrying safe.
 */
export function createExporter(options: ExporterOptions): Exporter {
  const flushIntervalMs = options.flushIntervalMs ?? EXPORTER_FLUSH_INTERVAL_MS;
  const maxBatch = Math.max(1, options.maxBatch ?? 500);
  const maxQueue = Math.max(maxBatch, options.maxQueue ?? 10_000);
  const maxAttempts = Math.max(1, options.maxAttempts ?? EXPORTER_MAX_ATTEMPTS);
  const retryBaseMs = options.retryBaseMs ?? EXPORTER_RETRY_BASE_MS;

  const queue: Item[] = [];
  let sent = 0;
  let dropped = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let draining: Promise<void> | undefined;
  let overflowReported = false;
  let saved = 0;
  /** When LittleDB last accepted a batch. */
  let acceptedAt = 0;
  /** Another process is sending what waits on disk. */
  let busy = false;
  let exiting = false;
  /** Why `shutdown` stopped waiting; nothing is sent after it. */
  let stopped: LittleDBError | undefined;
  /** Ends the request or the retry delay in flight. */
  let interrupt: (() => void) | undefined;

  /** The retry delay. Its timer ends with it, so it never holds a process that is done waiting. */
  const pause = (ms: number) => options.sleep?.(ms) ?? new Promise<void>((resolve) => {
    const delay = setTimeout(resolve, ms);
    interrupt = () => {
      clearTimeout(delay);
      resolve();
    };
  });

  const schedule = (delay: number) => {
    if (timer !== undefined || closed) return;
    timer = setTimeout(() => {
      timer = undefined;
      void drain();
    }, delay);
    // Tracing never keeps a process alive; call flush() or shutdown() before exiting.
    timer.unref?.();
  };

  const push = (item: Item) => {
    queue.push(item);
    if (queue.length > maxQueue) {
      const excess = queue.length - maxQueue;
      queue.splice(0, excess);
      dropped += excess;
      if (!overflowReported) {
        overflowReported = true;
        options.onError(new Error(`LittleDB ingest queue is full (${maxQueue} items); dropping the oldest.`), {
          operation: "ingest",
        });
      }
    }
  };

  const accept = (kind: Item["kind"], value: unknown): void => {
    const schema = kind === "trace" ? TraceSchema : kind === "span" ? SpanSchema : ScoreSchema;
    let parsed;
    try { parsed = schema.safeParse(value); }
    catch (error) {
      if (options.redact === undefined) throw error;
      // A throwing accessor is a copy failure, not a schema validation result.
      dropped += 1;
      options.onError(new RedactionError(kind, "not_json"), { operation: "redact" });
      return;
    }
    if (!parsed.success) {
      dropped += 1;
      options.onError(
        new Error(`Dropped an invalid ${kind}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`),
        { operation: "ingest" },
      );
      return;
    }
    if (options.redact !== undefined) {
      try { push({ kind, value: admitRedacted(kind, parsed.data, options.redact) } as Item); }
      catch (error) { dropped += 1; options.onError(error, { operation: "redact" }); }
      return;
    }
    // Keep the caller's value (dates as given), not the parsed copy.
    push({ kind, value } as Item);
  };

  /**
   * LittleDB upserts each row once per request, so the same trace, span or score twice in one batch
   * (a span sent as running and then finished, a score sent again) is merged here first, the way
   * the server would merge them across requests.
   */
  function bodyOf(items: readonly Item[]): IngestBatch {
    const traces = new Map<string, TraceInput>();
    const spans = new Map<string, SpanInput>();
    const scores = new Map<string, ScoreInput>();
    let anonymous = 0;
    for (const item of items) {
      if (item.kind === "trace") {
        const seen = traces.get(item.value.id);
        traces.set(item.value.id, seen === undefined ? item.value : mergeTrace(seen, item.value));
      } else if (item.kind === "span") {
        const key = `${item.value.traceId}\u0000${item.value.id}`;
        const seen = spans.get(key);
        spans.set(key, seen === undefined ? item.value : mergeSpan(seen, item.value));
      } else {
        scores.set(item.value.id ?? `\u0000${anonymous++}`, item.value);
      }
    }
    return {
      ...(traces.size === 0 ? {} : { traces: [...traces.values()] }),
      ...(spans.size === 0 ? {} : { spans: [...spans.values()] }),
      ...(scores.size === 0 ? {} : { scores: [...scores.values()] }),
    };
  }

  /** Send one request, trying again while LittleDB is away. `error` is why it was given up. */
  async function deliver(
    path: Unsent["path"], body: unknown,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown; readonly attempts?: number }> {
    for (let attempt = 1; ; attempt += 1) {
      if (stopped !== undefined) return { ok: false, error: stopped };
      const request = new AbortController();
      interrupt = () => request.abort();
      try {
        await options.transport.request("POST", path, body, { signal: request.signal }, requireLittleDBAnswer);
        acceptedAt = Date.now();
        overflowReported = false;
        return { ok: true };
      } catch (error) {
        // On the way out one try is enough when the disk can keep the rest.
        const enough = stopped !== undefined || attempt >= maxAttempts || (exiting && options.outbox !== undefined);
        if (!isAway(error) || enough) return { ok: false, error: stopped ?? error, attempts: attempt };
        const delay = exporterRetryDelayMs(attempt, retryBaseMs);
        await pause(delay / 2 + Math.random() * (delay / 2));
      }
    }
  }

  function lost(items: number, error: unknown, attempts?: number): void {
    dropped += items;
    options.onError(error, { operation: "ingest", dropped: items, ...(attempts === undefined ? {} : { attempts }) });
  }

  /** Put a batch and everything behind it on disk, in order, so nothing newer overtakes it. */
  function keepAll(outbox: Outbox, items: readonly Item[], error: unknown, attempts?: number): void {
    for (let batch = items; batch.length > 0; batch = queue.splice(0, maxBatch)) {
      if (outbox.save({ path: "/ingest", body: bodyOf(batch) })) saved += batch.length;
      else lost(batch.length, error, attempts);
    }
  }

  function drain(): Promise<void> {
    if (draining !== undefined) return draining;
    // Nothing to send. (A drain that started on an empty queue used to finish before it was
    // stored, so it stayed stored: later sends never started and `flush()` spun on it forever.)
    if (queue.length === 0 && options.outbox === undefined) return Promise.resolve();
    // A `finally` callback always runs on a later tick, so it clears what was stored here.
    draining = sendQueued().finally(() => {
      draining = undefined;
      interrupt = undefined;
    });
    return draining;
  }

  async function sendQueued(): Promise<void> {
    const outbox = await options.outbox;
    // What an earlier process or an outage left goes first: it is older. Feedback goes last, since
    // LittleDB refuses feedback that names a session until the run it is about is there.
    if (outbox !== undefined && !(await sendWaiting(outbox, "/ingest"))) return;
    while (queue.length > 0) {
      const items = queue.splice(0, maxBatch);
      const result = await deliver("/ingest", bodyOf(items));
      if (result.ok) {
        sent += items.length;
      } else if (outbox !== undefined && isAway(result.error)) {
        keepAll(outbox, items, result.error, result.attempts);
        outbox.warn(result.error);
        return;
      } else {
        // Once stopped, nothing more is tried: what is left is one loss.
        lost(items.length + (stopped === undefined ? 0 : queue.splice(0).length), result.error, result.attempts);
      }
    }
    if (outbox !== undefined) await sendWaiting(outbox, "/feedback");
  }

  /** False when the queue was put behind what waits, because LittleDB is away or another process is sending. */
  async function sendWaiting(outbox: Outbox, path: Unsent["path"]): Promise<boolean> {
    let away: unknown;
    const result = await outbox.send(path, async (body) => {
      const delivery = await deliver(path, body);
      if (delivery.ok) {
        if (path === "/ingest") sent += rowsIn(body as IngestBatch);
        return true;
      }
      if (isAway(delivery.error)) {
        away = delivery.error;
        return false;
      }
      options.onError(delivery.error, { operation: "unsent" });
      // A key that LittleDB doesn't know says nothing about the request, so it stays.
      return !(delivery.error instanceof LittleDBError && delivery.error.status === 401);
    });
    busy = result === "busy";
    if (away === undefined && !busy) return true;
    keepAll(outbox, queue.splice(0, maxBatch), away ?? new Error("Another process is sending what waits, and this could not be put behind it."));
    if (!busy) outbox.warn(away);
    else if (!exiting) schedule(flushIntervalMs);
    return false;
  }

  /** False when something still waits, on disk. */
  async function sendAll(): Promise<boolean> {
    for (;;) {
      // An in-flight drain may finish before items queued after it started; drain until empty.
      do {
        await drain();
      } while (draining !== undefined || queue.length > 0);
      if (!busy || exiting) return (await options.outbox)?.waiting() !== true;
      await new Promise((resolve) => setTimeout(resolve, EXPORTER_FLUSH_INTERVAL_MS));
    }
  }

  /** What `work` settles to, or undefined once LittleDB has accepted no batch for `ms`. */
  async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
    const started = Date.now();
    let quiet: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([work, new Promise<undefined>((resolve) => {
        const check = () => {
          const left = Math.max(started, acceptedAt) + ms - Date.now();
          if (left <= 0) resolve(undefined);
          else quiet = setTimeout(check, Math.min(left, MAX_TIMER_MS));
        };
        check();
      })]);
    } finally {
      clearTimeout(quiet);
    }
  }

  return {
    enqueue(batch) {
      if (closed) {
        dropped += rowsIn(batch);
        return;
      }
      try {
        for (const trace of batch.traces ?? []) accept("trace", trace);
        for (const span of batch.spans ?? []) accept("span", span);
        for (const score of batch.scores ?? []) accept("score", score);
      } catch (error) {
        options.onError(error, { operation: "ingest" });
      }
      if (queue.length >= maxBatch) {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        void drain();
      } else if (queue.length > 0) {
        schedule(flushIntervalMs);
      }
    },
    async flush(quietMs) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      const work = sendAll();
      return quietMs === undefined ? work : (await within(work, quietMs)) ?? false;
    },
    async shutdown(quietMs) {
      exiting = true;
      const work = this.flush();
      if (quietMs !== undefined && (await within(work, quietMs)) === undefined) {
        stopped = new LittleDBError(`LittleDB accepted nothing for ${quietMs} ms.`, 0, "timeout");
        interrupt?.();
      }
      // Once stopped, what is left is saved or reported without another wait on the network.
      await work;
      closed = true;
    },
    stats() {
      return { queued: queue.length, sent, dropped, ...(options.outbox === undefined ? {} : { saved }) };
    },
  };
}

function rowsIn(batch: IngestBatch): number {
  return (batch.traces?.length ?? 0) + (batch.spans?.length ?? 0) + (batch.scores?.length ?? 0);
}

/** A later trace row over an earlier one: set fields win, metadata merges, tags add up. */
function mergeTrace(earlier: TraceInput, later: TraceInput): TraceInput {
  const merged: TraceInput = { ...earlier, ...later };
  if (earlier.metadata !== undefined || later.metadata !== undefined) merged.metadata = { ...earlier.metadata, ...later.metadata };
  if (earlier.tags !== undefined || later.tags !== undefined) merged.tags = [...new Set([...(earlier.tags ?? []), ...(later.tags ?? [])])];
  return merged;
}

/** A later state of a span over an earlier one: set fields win, attributes merge. */
function mergeSpan(earlier: SpanInput, later: SpanInput): SpanInput {
  const merged: SpanInput = { ...earlier, ...later };
  if (earlier.attributes !== undefined || later.attributes !== undefined) merged.attributes = { ...earlier.attributes, ...later.attributes };
  return merged;
}
