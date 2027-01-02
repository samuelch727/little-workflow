/**
 * Goes on reading a reply when the page's own connection breaks.
 *
 * The agent goes on without the page, and repeats the reply from its start for a page that comes back.
 * So the page asks for it again, and leaves out what it has already.
 */
import type { UIMessage } from "ai";
import type { UIMessageChunk } from "./index.js";

/** A reply as one connection carries it. `over` says whether it came to its end, or only the connection did. */
export type Connection = { readonly chunks: ReadableStream<UIMessageChunk>; over(): boolean };

export type ReplySource = {
  /**
   * The reply from its start, given the id that the page knows it by. "later" when it can't be had before it ends,
   * and undefined when the agent doesn't have it.
   */
  again(replyId: string | undefined): Promise<Connection | "later" | undefined>;
  /** Whether an error of `again` is the agent's own answer. Any other means that it can't be reached now. */
  refused(error: unknown): boolean;
  readonly signal?: AbortSignal | undefined;
};

/** Often at first: the agent waits ten seconds for its page before it goes on without the page's tools. */
const RETRY_AFTER_MS = [0, 500, 1_000, 2_000, 2_000, 2_000, 2_000, 2_000, 5_000];
const RETRY_MS = 10_000;
/** About five minutes. A device that says that it is offline waits for as long as it is. */
const TRIES = 45;
/** A reply that ended just now can take a moment to be in the chat. */
const TRIES_WITHOUT_REPLY = 5;
/** A connection that breaks again sooner is not made again at once. */
const STEADY_MS = 2_000;
/** A quiet reply carries a heartbeat every 30 s. A connection without it is dead, and nobody says so. */
const SILENT_MS = 100_000;

/** Asks for a reply until the agent has it. Throws `broken` when it isn't to be had any more. */
async function comeBack(source: ReplySource, broken: unknown, replyId: string | undefined, stops: readonly AbortSignal[], pace: { tries: number }, most = TRIES) {
  for (let missing = 0; pace.tries < most && missing < TRIES_WITHOUT_REPLY;) {
    if (await pause(RETRY_AFTER_MS[pace.tries] ?? RETRY_MS, stops)) pace.tries++;
    let found: Awaited<ReturnType<ReplySource["again"]>>;
    try {
      found = await source.again(replyId);
    } catch (error) {
      if (stops.some(({ aborted }) => aborted) || source.refused(error)) throw error;
      continue;
    }
    if (found === undefined) missing++;
    else if (found === "later") pace.tries = RETRY_AFTER_MS.length;
    else return found;
  }
  throw broken;
}

/**
 * The connection broke before the reply began, and the message can have arrived all the same. This
 * ends sooner: it can also be a wrong address. What the service says to this is no answer to the
 * message, so without a reply the page gets the error of the message.
 */
export async function lostReply(source: ReplySource, broken: unknown): Promise<Connection> {
  const stops = source.signal === undefined ? [] : [source.signal];
  try {
    return await comeBack(source, broken, undefined, stops, { tries: 0 }, RETRY_AFTER_MS.length);
  } catch (error) {
    throw source.signal?.aborted ? error : broken;
  }
}

export function steadyReply(first: Connection, source: ReplySource): ReadableStream<UIMessageChunk> {
  const page = new PageReply();
  const left = new AbortController();
  const stops = source.signal === undefined ? [left.signal] : [left.signal, source.signal];
  const stopped = () => stops.some(({ aborted }) => aborted);
  const pace = { tries: 0 };
  let connection = first;
  let reader = first.chunks.getReader();
  let since = Date.now();

  return new ReadableStream<UIMessageChunk>({
    async pull(controller) {
      while (!left.signal.aborted) {
        let cut = false;
        try {
          const { done, value } = await reader.read();
          if (!done) {
            const chunks = page.take(value);
            for (const chunk of chunks) controller.enqueue(chunk);
            if (chunks.length > 0) return;
            continue;
          }
          if (connection.over()) return controller.close();
          cut = true;
          throw new Error("The connection to the agent broke.");
        } catch (broken) {
          if (left.signal.aborted) return;
          if (stopped()) throw broken;
          if (broken instanceof OtherReply) {
            void reader.cancel().catch(() => {});
            throw broken.cause;
          }
          if (Date.now() - since >= STEADY_MS) pace.tries = 0;
          try {
            connection = await comeBack(source, broken, page.replyId, stops, pace);
          } catch (error) {
            if (left.signal.aborted) return;
            // The stream only ended. With nobody who knows more, that was the end of the reply.
            if (cut && !stopped()) return controller.close();
            throw error;
          }
          reader = connection.chunks.getReader();
          since = Date.now();
          page.repeat(broken);
          if (stopped()) void reader.cancel().catch(() => {});
        }
      }
    },
    cancel(reason) {
      left.abort(reason);
      return reader.cancel(reason).catch(() => {});
    },
  }, { highWaterMark: 0 });
}

/** Waits, and a device that is offline until it is back. Returns whether it was online. */
async function pause(ms: number, stops: readonly AbortSignal[]): Promise<boolean> {
  for (const signal of stops) signal.throwIfAborted();
  const online = globalThis.navigator?.onLine !== false;
  await new Promise<void>((resolve, reject) => {
    const end = () => {
      clearTimeout(timer);
      for (const signal of stops) signal.removeEventListener("abort", stop);
      globalThis.removeEventListener?.("online", now);
    };
    const now = () => { end(); resolve(); };
    const stop = () => { end(); reject(stops.find(({ aborted }) => aborted)?.reason as Error); };
    // Many pages can lose their connection at once. And a device can be wrong about being offline.
    const timer = setTimeout(now, online ? ms * (0.5 + Math.random() / 2) : 30_000);
    for (const signal of stops) signal.addEventListener("abort", stop, { once: true });
    globalThis.addEventListener?.("online", now, { once: true });
  });
  return online;
}

/** The same bytes. It fails once the connection is silent for so long that it must be dead. */
export function untilSilent(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const silent = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("The connection to the agent went silent.")), SILENT_MS);
      });
      try {
        const { done, value } = await Promise.race([reader.read(), silent]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        void reader.cancel(error).catch(() => {});
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  }, { highWaterMark: 0 });
}

/** A reply from the chat's history, as its stream would have carried it. Its tool calls are only there to be shown. */
export function repeated({ id, parts, metadata }: UIMessage): ReadableStream<UIMessageChunk> {
  const chunks: UIMessageChunk[] = [{ type: "start", messageId: id }];
  let inStep = false;
  const endStep = () => {
    if (inStep) chunks.push({ type: "finish-step" });
    inStep = false;
  };
  for (const [index, part] of (parts as readonly StoredPart[]).entries()) {
    const { type, toolCallId } = part;
    if (type === "step-start") {
      endStep();
      chunks.push({ type: "start-step" });
      inStep = true;
    } else if (type === "text" || type === "reasoning") {
      const words = { id: part.id ?? `${type}-${index}`, ...(part.providerMetadata === undefined ? {} : { providerMetadata: part.providerMetadata }) };
      chunks.push({ type: `${type}-start`, ...words }, { type: `${type}-delta`, id: words.id, delta: part.text ?? "" }, { type: `${type}-end`, ...words });
    } else if (toolCallId !== undefined) {
      const dynamic = type === "dynamic-tool";
      const call = { toolCallId, toolName: dynamic ? part.toolName : type.slice("tool-".length), ...(dynamic ? { dynamic } : {}) };
      if (part.state === "input-streaming") {
        chunks.push({ type: "tool-input-start", ...call });
        continue;
      }
      chunks.push({ type: "tool-input-available", ...call, input: part.input, providerExecuted: true });
      if (part.state === "approval-requested") chunks.push({ type: "tool-approval-request", toolCallId, approvalId: part.approval?.id });
      else if (part.state === "output-available") chunks.push({ type: "tool-output-available", toolCallId, output: part.output });
      else if (part.state === "output-error") chunks.push({ type: "tool-output-error", toolCallId, errorText: part.errorText });
      else if (part.state === "output-denied") chunks.push({ type: "tool-output-denied", toolCallId });
    } else chunks.push(part);
  }
  endStep();
  chunks.push({ type: "finish", ...(metadata === undefined ? {} : { messageMetadata: metadata }) });
  return new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

/** What `repeated` reads of a part. */
type StoredPart = UIMessageChunk & { readonly id?: string; readonly text?: string; readonly providerMetadata?: unknown; readonly toolCallId?: string; readonly toolName?: string;
  readonly state?: string; readonly input?: unknown; readonly output?: unknown; readonly errorText?: string; readonly approval?: { readonly id: string } };

/** The agent has another reply now, so this page's is not to be had there. */
class OtherReply extends Error {}

type Chunk = UIMessageChunk & { readonly id?: string; readonly delta?: string; readonly toolCallId?: string; readonly messageId?: string;
  readonly preliminary?: boolean; readonly transient?: boolean };
/** Words that arrive bit by bit: the answer, and the reasoning when the agent shows it. */
type Kind = "text" | "reasoning";
type TextPart = { readonly kind: Kind; readonly id: string; text: string; open: boolean };
type Step = { started: boolean; readonly texts: TextPart[]; readonly tools: Set<string>; readonly others: Map<string, number> };

const WORDS = /^(text|reasoning)-(start|delta|end)$/u;
const emptyStep = (): Step => ({ started: false, texts: [], tools: new Set(), others: new Map() });

/** What the page has of its reply. A finished step is only counted: the agent repeats it as it was. */
class PageReply {
  #replyId: string | undefined;
  #steps = 0;
  #step = emptyStep();
  /** Where a repeated reply is, until it comes to what the page doesn't have. */
  #repeat: { readonly cause: unknown; steps: number; texts: number; text?: { readonly id: string; readonly had: TextPart; text: string };
    readonly others: Map<string, number> } | undefined;

  /** The id of the message that the page shows. */
  get replyId(): string | undefined { return this.#replyId; }

  repeat(cause: unknown): void {
    this.#repeat = { cause, steps: 0, texts: 0, others: new Map() };
  }

  /** What the page needs of this chunk, which can be nothing. */
  take(chunk: UIMessageChunk): readonly UIMessageChunk[] {
    const needed = this.#repeat === undefined ? [chunk as Chunk] : this.#unknown(chunk as Chunk);
    for (const part of needed) this.#has(part);
    return needed;
  }

  #has(chunk: Chunk): void {
    const step = this.#step;
    const { type } = chunk;
    const [, kind, at] = WORDS.exec(type) ?? [];
    if (type === "start") this.#replyId = chunk.messageId;
    else if (type === "start-step") step.started = true;
    else if (type === "finish-step") {
      this.#steps++;
      this.#step = emptyStep();
    } else if (at === "start") step.texts.push({ kind: kind as Kind, id: chunk.id!, text: "", open: true });
    else if (kind !== undefined) {
      const text = step.texts.find((part) => part.open && part.kind === kind && part.id === chunk.id);
      if (text === undefined) return;
      if (at === "end") text.open = false;
      else text.text += chunk.delta;
    } else if (chunk.toolCallId !== undefined) {
      // Another output of the same call follows a preliminary one.
      if (!chunk.preliminary) step.tools.add(`${type} ${chunk.toolCallId}`);
    }
    else step.others.set(type, (step.others.get(type) ?? 0) + 1);
  }

  /** The part of a repeated chunk that the page doesn't have yet. */
  #unknown(chunk: Chunk): readonly Chunk[] {
    const repeat = this.#repeat!;
    const step = this.#step;
    const { type } = chunk;
    // A question to the page about right now, or how the whole reply ends.
    if (chunk.transient || type === "message-metadata" || type === "error" || type === "abort" || type === "finish") return [chunk];
    if (type === "start") {
      if (this.#replyId === undefined) return [chunk];
      if (this.#replyId === chunk.messageId) return [];
      // The turn began anew, before the page had anything of it.
      if (this.#steps === 0 && !step.started) return [chunk];
      throw new OtherReply("The chat has another reply.", { cause: repeat.cause });
    }
    if (repeat.steps < this.#steps) {
      if (type === "finish-step") repeat.steps++;
      return [];
    }
    if (type === "start-step") return step.started ? [] : [chunk];
    if (type === "finish-step") {
      this.#repeat = undefined;
      return [chunk];
    }
    const [, kind, at] = WORDS.exec(type) ?? [];
    if (at === "start") {
      const had = step.texts[repeat.texts++];
      if (had === undefined) return [chunk];
      if (had.kind !== kind) return this.#anew([chunk]);
      repeat.text = { id: chunk.id!, had, text: "" };
      return [];
    }
    if (repeat.text !== undefined && repeat.text.had.kind === kind && repeat.text.id === chunk.id) {
      const { id, had } = repeat.text;
      const text = repeat.text.text += chunk.delta ?? "";
      if (at === "delta" && had.text.startsWith(text)) return [];
      if (at === "delta" && had.open && text.startsWith(had.text)) return [{ ...chunk, id: had.id, delta: text.slice(had.text.length) }];
      if (at === "end" && text === had.text) {
        delete repeat.text;
        return had.open ? [{ ...chunk, id: had.id }] : [];
      }
      return this.#anew([{ type: `${kind}-start`, id }, { type: `${kind}-delta`, id, delta: text }, ...(at === "end" ? [chunk] : [])]);
    }
    if (chunk.toolCallId !== undefined) return step.tools.has(`${type} ${chunk.toolCallId}`) ? [] : [chunk];
    if (kind !== undefined) return [chunk];
    const nth = (repeat.others.get(type) ?? 0) + 1;
    repeat.others.set(type, nth);
    return nth <= (step.others.get(type) ?? 0) ? [] : [chunk];
  }

  /** The model was asked again and says it in other words, so its answer comes whole from here. */
  #anew(chunks: readonly Chunk[]): readonly Chunk[] {
    this.#repeat = undefined;
    return [...this.#step.texts.filter(({ open }) => open).map(({ kind, id }) => ({ type: `${kind}-end`, id })), ...chunks];
  }
}
