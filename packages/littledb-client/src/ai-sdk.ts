import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { SpanInput, TraceInput } from "./contract.js";
import { type CaseMessage, caseMessages, words } from "./case.js";
import { currentEvalContext, evalRunOf, pinFor } from "./eval-context.js";
import type { Exporter, LittleDBErrorHandler } from "./exporter.js";
import { safeMessage } from "./network-diagnostics.js";
import type { Content, ContentSchema, Resolution, ResolveInput } from "./resolve.js";
import { boundedId, clipText, environmentFor, errorInfo, isRecord, providerName, stringValue, toLittleDBUsage } from "./util.js";
import type { EvalResult, EvalRun, EvalWorker, EvalWorkerOptions } from "./worker.js";

export type AISDKOptions<C extends Content = Content> = {
  /** The agent's name in LittleDB. */
  readonly slug: string;
  /** The configuration in your code, such as `{ system }`. It is version 1, and what runs when LittleDB is away. */
  readonly bootstrap: C;
  /** What your app can run. A version that does not match never runs. */
  readonly schema?: ContentSchema<C> | undefined;
  /** Set false to omit content. A client that disables content always takes precedence. */
  readonly captureContent?: boolean | undefined;
};

export type AISDKTurnOptions = {
  /** Your own unique id for this reply. Feedback names it as `traceId`. Default: a new id, in `turn.traceId`. */
  readonly id?: string | undefined;
  /** The chat this reply belongs to. A chat keeps the version it started with. */
  readonly sessionId?: string | undefined;
  /** Who asked, as LittleDB should see it: `hashUserId(id)`, never an email or a name. */
  readonly userId?: string | undefined;
  /** What the person wrote, when the first model call of this turn does not say it. */
  readonly input?: string | undefined;
  readonly tags?: readonly string[] | undefined;
  /** Omitted when content or input recording is off. */
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
};

/** Per-call telemetry. Event types stay open so neither AI SDK version is needed to load the client. */
export type AISDKTelemetry = {
  isEnabled?: boolean;
  recordInputs?: boolean;
  recordOutputs?: boolean;
  functionId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  integrations: Record<string, any>[];
};

export type AISDKTurn<C extends Content = Content> = {
  readonly traceId: string;
  /** Run this: the live version, a trial's candidate, or your bootstrap. */
  readonly content: C;
  readonly resolution: Resolution<C>;
  /** For AI SDK 7: `telemetry: turn.telemetry`. Integrations you registered yourself still run. */
  readonly telemetry: AISDKTelemetry;
  /**
   * For AI SDK 6 use `experimental_telemetry: turn.experimental_telemetry`.
   * It has no call IDs. Use it sequentially and never pass it to a model call inside a tool.
   */
  readonly experimental_telemetry: AISDKTelemetry;
  /**
   * Report application failures and caught SDK 6 errors before rethrowing.
   * In both versions pass `onError: ({ error }) => turn.fail(error)` to `streamText`:
   * a mid-stream error can bypass telemetry even in SDK 7.
   */
  fail(error: unknown): void;
};

/** One earlier message of a test case, in the AI SDK's shape. */
export type AISDKEvalWorkerOptions = Omit<EvalWorkerOptions, "subjects" | "run"> & {
  /** Answer the messages with your own code, the way the app does. Its `turn` runs the version under test. */
  readonly answer: (messages: CaseMessage[], run: EvalRun) => Promise<string | EvalResult>;
};

export type AISDKAgent<C extends Content = Content> = {
  readonly slug: string;
  /** Start one reply. Never rejects because of LittleDB. */
  turn(options?: AISDKTurnOptions): Promise<AISDKTurn<C>>;
  /** Try versions on recorded chats with your own answer function. Set `safeRuns` once it changes nothing outside a safe run. */
  evalWorker(options: AISDKEvalWorkerOptions): EvalWorker;
};

type Deps = {
  readonly resolve: <C>(input: ResolveInput<C>) => Promise<Resolution<C>>;
  readonly exporter: Exporter;
  readonly evalWorker: (options: EvalWorkerOptions) => EvalWorker;
  readonly onError: LittleDBErrorHandler;
  readonly captureContent: boolean;
};

type Fields = Readonly<Record<string, unknown>>;

export function createAISDK<C extends Content>(agent: AISDKOptions<C>, deps: Deps): AISDKAgent<C> {
  const capture = deps.captureContent && agent.captureContent !== false;
  const report = () => {
    try {
      deps.onError(new Error("Could not record an AI SDK event."), { operation: "aiSDK" });
    } catch {
      // Even a broken diagnostic hook must leave the reply alone.
    }
  };
  return {
    slug: agent.slug,
    async turn(options = {}) {
      let resolution: Resolution<C>;
      try {
        resolution = await deps.resolve<C>({
          kind: "harness", slug: agent.slug, stickyKey: options.sessionId, bootstrap: agent.bootstrap, schema: agent.schema,
        });
      } catch (error) {
        // A rejected experiment pin must never silently run a different version.
        if (pinFor("harness", agent.slug)) throw error;
        // The resolver already handles outages and last-known versions. An app's onError may itself throw.
        report();
        resolution = {
          kind: "harness", slug: agent.slug, channel: "production", subjectId: null, versionId: null,
          number: null, status: null, mode: "none", content: agent.bootstrap, fallback: "bootstrap",
        };
      }
      const recorder = record(agent.slug, options, resolution, capture, deps.exporter, report);
      // With content off, a call also asks the app's other integrations to leave it out. An app can
      // set both to true again: the recorder still leaves content out of LittleDB.
      const telemetry = {
        functionId: agent.slug,
        ...(capture ? {} : { recordInputs: false, recordOutputs: false }),
      };
      return {
        traceId: recorder.traceId,
        content: resolution.content ?? agent.bootstrap,
        resolution,
        // AI SDK 7 runs the integrations of a call instead of the registered ones, so name both.
        telemetry: { ...telemetry, isEnabled: true, integrations: [recorder.v7, ...registeredIntegrations()] },
        // In 6 these callbacks run independently. isEnabled would also turn on a
        // separate OpenTelemetry tracer, including its request header attributes.
        experimental_telemetry: { ...telemetry, integrations: [recorder.v6] },
        fail: recorder.fail,
      };
    },
    evalWorker({ answer, ...options }) {
      return deps.evalWorker({
        ...options,
        subjects: [{ kind: "harness", slug: agent.slug }],
        run: async (run) => {
          if (run.subject?.kind !== "harness" || run.subject.slug !== agent.slug || !run.version || !run.item) {
            throw new TypeError("Expected a case pinned to this agent.");
          }
          run.signal.throwIfAborted();
          const result = await answer(caseMessages(run.item.input), run);
          return typeof result === "string" ? { output: result } : result;
        },
      });
    },
  };
}

function registeredIntegrations(): AISDKTelemetry["integrations"] {
  const registered = (globalThis as { AI_SDK_TELEMETRY_INTEGRATIONS?: unknown }).AI_SDK_TELEMETRY_INTEGRATIONS;
  return Array.isArray(registered) ? registered : [];
}

type Call = {
  parentId: string;
  open: Map<string, SpanInput>;
  inputs: boolean;
  outputs: boolean;
  words: string[];
};

// A tool may call a model with the same telemetry. Scope the link to that turn AND
// the async execution of that tool, including when sibling tools run in parallel.
const executingTool = new AsyncLocalStorage<{ owner: symbol; spanId: string }>();

function record<C>(
  slug: string, options: AISDKTurnOptions, resolution: Resolution<C>,
  capture: boolean, exporter: Exporter, report: () => void,
) {
  const evalRun = evalRunOf("harness", slug)?.trace;
  const caller = evalRun === undefined ? currentEvalContext() : undefined;
  const traceId = evalRun?.traceId ?? options.id ?? randomUUID();
  const rootId = evalRun === undefined ? "turn" : `turn:${randomUUID()}`;
  const prefix = evalRun === undefined ? [] : [rootId];
  const owner = Symbol();
  const calls = new Map<string, Call>();
  const toolIds = new Set<string>();
  const reported = new WeakSet<Error>();
  let detachedOutputs = capture;
  let failures = 0;
  let legacy: Call | undefined;
  let root: SpanInput | undefined;
  let steps = 0;

  function begin(event: Fields, at: string): Call {
    const parent = executingTool.getStore();
    const call: Call = {
      parentId: parent?.owner === owner ? parent.spanId : rootId, open: new Map(), words: [],
      inputs: capture && event.recordInputs !== false,
      outputs: capture && event.recordOutputs !== false,
    };
    // A later turn.fail() has no call ID. Never restore an earlier call's excluded output.
    if (!call.outputs) detachedOutputs = false;
    if (root !== undefined) return call;
    const input = call.inputs ? options.input ?? lastSaid(event.messages) : undefined;
    root = {
      traceId, id: rootId, name: slug, type: "agent", status: "running", startTime: at,
      ...(input === undefined ? {} : { input }),
      ...(options.sessionId === undefined ? {} : { attributes: { sessionId: options.sessionId } }),
    };
    const { traceId: _, ...experiment } = evalRun ?? {};
    const metadata = call.inputs ? plain(options.metadata) : undefined;
    const trace: TraceInput = {
      id: traceId, name: slug, kind: evalRun === undefined ? "turn" : "experiment", harness: slug, startTime: at,
      environment: environmentFor(undefined, resolution.mode),
      ...(resolution.versionId === null ? {} : { versionId: resolution.versionId }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.userId === undefined ? {} : { userId: options.userId }),
      ...(options.tags === undefined ? {} : { tags: [...options.tags] }),
      ...(isRecord(metadata) ? { metadata } : {}),
      ...experiment,
      ...(caller === undefined ? {} : { parentTraceId: caller.traceId }),
    };
    exporter.enqueue({ traces: [trace], spans: [root] });
    return call;
  }

  function start(call: Call, key: string, span: SpanInput): void {
    call.open.set(key, span);
    exporter.enqueue({ spans: [span] });
  }

  function close(call: Call, key: string, at: string, extra: Partial<SpanInput>): void {
    const span = call.open.get(key);
    if (!span) return;
    call.open.delete(key);
    exporter.enqueue({ spans: [{
      ...span, status: "ok", endTime: span.endTime ?? at, ...extra,
      attributes: { ...span.attributes, ...extra.attributes },
    }] });
  }

  function failure(call: Call, error: unknown): Partial<SpanInput> {
    // Never serialize a provider's error envelope (headers, request body, etc.).
    if (!call.outputs) return { status: "error" };
    const { message, type } = typeof error === "string" ? { message: error, type: undefined } : error instanceof Error ? errorInfo(error) : {};
    return { status: "error", ...(message ? { error: { message: safeMessage(message), ...(type ? { type } : {}) } } : {}) };
  }

  function end(call: Call, at: string, error?: unknown): void {
    if (error instanceof Error) {
      if (!call.open.size && call.outputs && !reported.has(error)) {
        exporter.enqueue({ spans: [{
          traceId, parentId: call.parentId, id: boundedId("error", ...prefix, String(failures++)),
          name: "error", type: "event", startTime: at, endTime: at, ...failure(call, error),
        }] });
      }
      reported.add(error);
    }
    for (const key of call.open.keys()) close(call, key, at, failure(call, error ?? "Unfinished when the reply ended."));
    if (call.parentId !== rootId || !root) return;
    // The store coalesces error across upserts. Put details on children only:
    // a successful fallback can update the reply's status, but cannot clear an old error.
    root = {
      ...root, endTime: at, status: error === undefined ? "ok" : "error",
      ...(call.words.length ? { output: call.words.join("\n\n") } : {}),
    };
    exporter.enqueue({ spans: [root] });
  }

  function modelStart(call: Call, event: Fields, at: string, model: Fields): void {
    const step = steps++;
    const modelId = stringValue(model.modelId);
    const provider = providerName(model.provider);
    start(call, "llm", {
      traceId, parentId: call.parentId, status: "running", type: "llm", startTime: at,
      id: boundedId("llm", ...prefix, String(step)), name: clipText(modelId || "model", 500),
      ...(modelId === undefined ? {} : { model: clipText(modelId, 200) }),
      ...(provider === undefined ? {} : { provider: clipText(provider, 200) }),
      ...(call.inputs && Array.isArray(event.messages) ? { input: {
        ...system(event.instructions ?? event.system),
        messages: event.messages.filter((m) => call.outputs || (isRecord(m) && m.role === "user")).map(message),
      } } : {}),
      attributes: { step },
    });
  }

  function modelEnd(call: Call, event: Fields, at: string): void {
    const parts = call.outputs && Array.isArray(event.content) ? event.content.filter(isRecord) : [];
    const modelWords = (type: string) => parts.filter((part) => part.type === type && typeof part.text === "string").map((part) => part.text).join("");
    const text = modelWords("text");
    const reasoning = modelWords("reasoning");
    const tools = parts.filter((part) => part.type === "tool-call");
    const usage = toLittleDBUsage(event.usage);
    close(call, "llm", at, {
      ...(event.finishReason === "error" ? { status: "error" } : {}),
      ...(usage === undefined ? {} : { usage }),
      ...(call.outputs ? { output: {
        text,
        ...(reasoning === "" ? {} : { reasoning }),
        ...(tools.length === 0 ? {} : { toolCalls: tools.map((tool) => ({
          toolName: tool.toolName, ...(call.inputs ? { input: plain(tool.input) } : {}), ...(tool.invalid === true ? { invalid: true } : {}),
        })) }),
      } } : {}),
      attributes: typeof event.finishReason === "string" ? { finishReason: event.finishReason } : {},
    });
    if (text.trim() !== "") call.words.push(text);
  }

  function toolStart(call: Call, event: Fields, at: string): void {
    const tool = isRecord(event.toolCall) ? event.toolCall : {};
    const id = stringValue(tool.toolCallId);
    if (!id) return;
    // Tool IDs are unique within a call, not necessarily across the whole trace.
    const candidate = boundedId("tool", ...prefix, id);
    const spanId = toolIds.has(candidate) ? boundedId("tool", ...prefix, randomUUID()) : candidate;
    toolIds.add(spanId);
    start(call, `tool:${id}`, {
      traceId, parentId: call.parentId, status: "running", type: "tool", startTime: at,
      id: spanId, name: clipText(stringValue(tool.toolName) || "tool", 500),
      ...(call.inputs && tool.input !== undefined ? { input: plain(tool.input) } : {}),
      attributes: { toolCallId: id },
    });
  }

  function toolEnd(call: Call, event: Fields, at: string, ok: boolean, output: unknown, error: unknown): void {
    const id = isRecord(event.toolCall) ? stringValue(event.toolCall.toolCallId) : undefined;
    if (!id) return;
    close(call, `tool:${id}`, at, ok ? (call.outputs && output !== undefined ? { output: plain(output) } : {}) : failure(call, error));
  }

  const safely = (handle: (event: Fields, at: string) => void) => (event: unknown) => {
    try {
      if (isRecord(event)) handle(event, new Date(typeof event.timestamp === "number" ? event.timestamp : Date.now()).toISOString());
    } catch {
      report();
    }
  };
  const active = (handle: (call: Call, event: Fields, at: string) => void) => safely((event, at) => {
    const call = typeof event.callId === "string" ? calls.get(event.callId) : undefined;
    if (call) handle(call, event, at);
  });
  const finish = (error: (event: Fields) => unknown) => active((call, event, at) => {
    calls.delete(event.callId as string);
    end(call, at, error(event));
  });
  const v7 = {
    onStart: safely((event, at) => {
      if (typeof event.callId !== "string" || (event.operationId !== "ai.generateText" && event.operationId !== "ai.streamText")) return;
      calls.set(event.callId, begin(event, at));
    }),
    onLanguageModelCallStart: active((call, event, at) => modelStart(call, event, at, event)),
    onLanguageModelCallEnd: active(modelEnd),
    onToolExecutionStart: active(toolStart),
    onToolExecutionEnd: active((call, event, at) => {
      const result = isRecord(event.toolOutput) ? event.toolOutput : {};
      toolEnd(call, event, at, result.type !== "tool-error", result.output, result.error);
    }),
    executeTool<T>({ callId, toolCallId, execute }: { callId: string; toolCallId: string; execute: () => PromiseLike<T> }) {
      const span = calls.get(callId)?.open.get(`tool:${toolCallId}`);
      // Delegate exactly once. Tool failures and cancellation belong to the SDK.
      return span ? executingTool.run({ owner, spanId: span.id }, execute) : execute();
    },
    onEnd: finish((event) => event.finishReason === "error" ? "Model call failed." : undefined),
    onAbort: finish(() => "Stopped before the reply was finished."),
    onError: finish((event) => event.error ?? "Model call failed."),
  };

  // AI SDK 6 ends each step after its tools. The first tool marks the end of model time.
  const step = (handle: (call: Call, event: Fields, at: string) => void) => safely((event, at) => {
    if (event.callId === undefined && legacy) handle(legacy, event, at);
  });
  const v6 = {
    onStepStart: safely((event, at) => {
      if (event.callId !== undefined) return;
      legacy ??= begin(event, at);
      modelStart(legacy, event, at, isRecord(event.model) ? event.model : {});
    }),
    onToolCallStart: step((call, event, at) => {
      const model = call.open.get("llm");
      if (model && !model.endTime) call.open.set("llm", { ...model, endTime: at });
      toolStart(call, event, at);
    }),
    onToolCallFinish: step((call, event, at) => toolEnd(call, event, at, event.success === true, event.output, event.error)),
    onStepFinish: step(modelEnd),
    onFinish: step((call, event, at) => {
      legacy = undefined;
      end(call, at, event.finishReason === "error" ? "Model call failed." : undefined);
    }),
  };
  const fail = safely((event, at) => {
    // A catch block can repeat an SDK error, even after a fallback already succeeded.
    if (!calls.size && !legacy && event.error instanceof Error && reported.has(event.error)) return;
    // An explicit application failure ends this turn's outstanding work. Late
    // events are ignored, but a new call can still recover the reply.
    const pending = [...calls.values()];
    calls.clear();
    if (legacy) pending.push(legacy);
    legacy = undefined;
    if (!pending.some((call) => call.parentId === rootId)) pending.push(begin({ recordOutputs: detachedOutputs }, at));
    for (const call of pending) end(call, at, event.error ?? "Reply failed.");
  });
  return { traceId, v6, v7, fail: (error: unknown) => fail({ error }) };
}

function system(value: unknown): { system?: string } {
  const texts = (Array.isArray(value) ? value : [value]).flatMap((part) => (typeof part === "string" ? [part] : isRecord(part) && typeof part.content === "string" ? [part.content] : []));
  return texts.length === 0 ? {} : { system: texts.join("\n") };
}

/** Keep just the message fields used by the transcript. Never copy file data or provider options. */
function message(value: unknown): unknown {
  if (!isRecord(value)) return undefined;
  const { role, content } = value;
  if (typeof content === "string") return { role, content };
  if (!Array.isArray(content)) return { role };
  const parts = content.filter(isRecord);
  if (parts.every((part) => part.type === "text")) return { role, content: words(parts) };
  return { role, content: parts.map(({ type, text, toolCallId, toolName, input, output, mediaType, filename }) =>
    plain({ type, text, toolCallId, toolName, input, output, mediaType, filename })) };
}

/** The reply input is text. Only the first model span needs the preceding chat. */
function lastSaid(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const entry: unknown = messages[index];
    if (isRecord(entry) && entry.role === "user") return words(entry.content);
  }
  return undefined;
}

const CREDENTIAL = /^(authorization|cookie|api[_-]?key|password|secret|(?:access[_-]?|refresh[_-]?)token)$/i;
const FILE_BYTES = /^(data|image|url|href|base64)$/i;

/** Snapshot values now, before the caller can mutate them. Omit the bytes and links of files, and credentials. */
function plain(value: unknown): unknown {
  if (value === undefined || typeof value === "string") return value;
  try {
    return JSON.parse(JSON.stringify(value, function (this: unknown, key, item: unknown) {
      if (CREDENTIAL.test(key)) return undefined;
      // A request's headers can hold a credential under any name. A table's are its columns, and it has rows.
      if (/^headers$/i.test(key) && !(isRecord(this) && Array.isArray(this.rows) && isColumns(item))) return undefined;
      if (ArrayBuffer.isView(item) || item instanceof ArrayBuffer || isJsonBytes(item)) return undefined;
      if (isRecord(item) && typeof item.type === "string" && /^(Buffer|file|image)(-|$)/.test(item.type)) {
        return Object.fromEntries(Object.entries(item).filter(([name, field]) => typeof field !== "object" && !FILE_BYTES.test(name)));
      }
      return item;
    })) as unknown;
  } catch {
    return undefined;
  }
}

const isColumns = (value: unknown) => Array.isArray(value) && value.every((name) => typeof name === "string");

/** AI SDK 7 hands a tool's typed array to the next step as `{ "0": 231, "1": 232 }`. */
function isJsonBytes(value: unknown): boolean {
  return isRecord(value) && "0" in value && Object.keys(value).every((key, index) => key === String(index) && typeof value[key] === "number");
}
