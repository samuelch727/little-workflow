import { wrapLanguageModel, type LanguageModel, type ModelMessage, type PrepareStepFunction, type StopCondition } from "ai";
import { contextLanguageModel } from "../context-policy/prepare.js";
import { HarnessPersistenceError, HarnessTurnNotContinuableError } from "../errors.js";
import type { ToolReplay } from "../events/durability.js";
import type { SnapshotContinuationReceipts } from "../snapshot-capabilities.js";
import type { AgentContinuationPin } from "../sub-agents/turn.js";
import type { ShellTaskView } from "../runtime/shell-tasks.js";
import type { FileChangeSet, HarnessTurnMetadata } from "../types.js";
import { stableHash } from "../utils/canonical-hash.js";
import type { SavedArrival } from "./inbox.js";
import type { ClosingReason } from "./model-step-budget.js";
import { isParkedToolOutput } from "./park-resume.js";
import type { ParkedTurn } from "./parked-turns.js";
import { fromSaved, toSaved } from "./turn-journal-codec.js";
import { RERUN_STEP_ID } from "./waiting-tools.js";

/** One turn of a session. */
export type HarnessTurnRef = { readonly sessionId: string; readonly turnId: string };

/**
 * Where a host keeps what a running turn needs to go on after its process ends: the messages it
 * started with, every model answer, and what its tools returned. Private host data that holds the
 * conversation, also when the trace hides it. It is removed as soon as the turn ends.
 */
export type HarnessTurnJournal = {
  /**
   * Takes the turn for this run until `release`, across every process that shares the store.
   * Rejects with a `running` HarnessTurnNotContinuableError while another run has it. A process
   * that ended without a release no longer has it.
   */
  hold(turn: HarnessTurnRef): Promise<{ release(): Promise<void> }>;
  /** Saves one entry, replacing an earlier one with that name. Resolves once it survives a crash. */
  write(turn: HarnessTurnRef, entry: string, value: unknown): Promise<void>;
  read(turn: HarnessTurnRef): Promise<ReadonlyMap<string, unknown>>;
  remove(turn: HarnessTurnRef): Promise<void>;
  /** Turns with a journal, except those this process is running now. */
  list(sessionId?: string): Promise<readonly HarnessTurnRef[]>;
};

/** A persistent folder's edits that its store doesn't have yet, by `harnessDir`. */
export type UnsavedFolderChanges = Readonly<Record<string, FileChangeSet>>;

const VERSION = 1;
/** How often in a row a turn goes on without getting any further, before it fails. */
const MAX_STUCK = 3;
const MAX_ERROR_FIELDS = 20;

const INTERRUPTED_CALL = "This call was cut off by a restart. It may or may not have taken effect. Check before you do it again.";
const UNSAVED_RESULT = "This call finished, but a restart came before its result could be used. Check before you do it again.";

/** Everything a turn is decided from before its first model step. */
export type SavedStart = {
  readonly runId: string;
  /** The turn's `harness.session.started` event, which its sub-agents hang from. */
  readonly parentEventId: string;
  readonly system: string;
  readonly messages: readonly ModelMessage[];
  readonly type?: string | undefined;
  readonly pin?: unknown;
  readonly metadata?: HarnessTurnMetadata | undefined;
  readonly budgetRef?: unknown;
  readonly snapshotReceipts?: SnapshotContinuationReceipts | undefined;
  readonly agentPins?: readonly AgentContinuationPin[] | undefined;
  /** Set when this turn itself continues a parked one. */
  readonly continuationId?: string | undefined;
  /** The reply's id in the UI message stream. */
  readonly messageId?: string | undefined;
};

type MessageRange = readonly [from: number, to: number];
type SavedStep = {
  /** Which attempt at this step's model call this is, from 1. */
  readonly attempt: number;
  readonly model: { readonly provider: string; readonly modelId: string };
  readonly arrivals: readonly SavedArrival[];
  readonly toolCalls: number;
  readonly closing?: ClosingReason;
  /** The step's messages when a hook changed them: ranges of what it was given, and new ones. */
  readonly messages?: readonly (MessageRange | { readonly add: unknown })[];
  readonly instructions?: { readonly value: unknown } | { readonly sameAsStep: number };
  readonly activeTools?: readonly string[];
};

type Model = Parameters<typeof wrapLanguageModel>[0]["model"] & { specificationVersion: "v4" };
type ModelAnswer = Awaited<ReturnType<Model["doGenerate"]>>;
type SavedAnswer = Pick<ModelAnswer, "content" | "finishReason" | "usage" | "warnings" | "providerMetadata"> & {
  readonly response?: Pick<NonNullable<ModelAnswer["response"]>, "id" | "modelId" | "timestamp">;
};
type ModelStream = Awaited<ReturnType<Model["doStream"]>>["stream"];
type StreamPart = ModelStream extends ReadableStream<infer Part> ? Part : never;

type SavedResult =
  | { readonly output?: unknown; readonly stubbed?: true; readonly pin?: AgentContinuationPin }
  | { readonly error: Readonly<Record<string, unknown>> }
  | { readonly unsaved: true };
/** An attempt at a step's model call whose answer never came. */
export type InterruptedModelCall = {
  readonly step: number;
  readonly model: SavedStep["model"];
  readonly callId: string;
  readonly occurrenceId: string;
};
type Continued = { readonly count: number; readonly progress: string; readonly stuck: number };

export type ToolOutcome = { readonly output: unknown; readonly stubbed?: boolean } | { readonly error: unknown };

/** What a cut-off turn had finished, as its journal has it. */
export type SavedTurn = Awaited<ReturnType<typeof loadSavedTurn>>;

/**
 * Loads a cut-off turn to go on with, and counts that it does. The caller holds the turn.
 */
export async function loadSavedTurn(journal: HarnessTurnJournal, turn: HarnessTurnRef) {
  const entries = await journal.read(turn);
  const start = entries.get("start") as { readonly version?: unknown } | undefined;
  if (start === undefined) {
    throw new HarnessTurnNotContinuableError("not_found",
      "There is nothing to continue: the turn ended, or it never got to its first model step.", { ...turn });
  }
  if (start.version !== VERSION) {
    throw new HarnessTurnNotContinuableError("unsupported",
      "The turn was started by a release that saves turns in another way.", { ...turn });
  }
  const saved = readSavedTurn(turn, entries);
  const before = entries.get("continued") as Continued | undefined;
  const progress = `${saved.answered}.${saved.results}`;
  const continued: Continued = {
    count: (before?.count ?? 0) + 1,
    progress,
    stuck: before?.progress === progress ? before.stuck + 1 : 1,
  };
  await journal.write(turn, "continued", continued);
  return { ...saved, count: continued.count, stuck: continued.stuck > MAX_STUCK };
}

/** What a turn started from, without the rest of its journal. */
export async function savedStartOf(journal: HarnessTurnJournal, turn: HarnessTurnRef): Promise<SavedStart | undefined> {
  const start = (await journal.read(turn)).get("start") as { readonly version?: unknown } | undefined;
  return start?.version === VERSION ? fromSaved(start) as SavedStart : undefined;
}

function readSavedTurn(turn: HarnessTurnRef, entries: ReadonlyMap<string, unknown>) {
  const step = (index: number) => fromSaved(entries.get(`step-${index}`)) as SavedStep | undefined;
  const answer = (index: number) => fromSaved(entries.get(`answer-${index}`)) as SavedAnswer | undefined;
  let answered = 0;
  while (entries.has(`step-${answered}`) && entries.has(`answer-${answered}`)) answered += 1;
  // An answer to an earlier attempt can't be there: a step's entry is replaced only when it has none.
  const names = [...entries.keys()];
  const results = names.filter(name => name.startsWith("result-"));
  const open = names.filter(name => name.startsWith("call-") && !entries.has(`result-${name.slice("call-".length)}`));
  const repeated = open.filter(name => (entries.get(name) as { repeat?: true }).repeat === true);
  return {
    turn,
    start: fromSaved(entries.get("start")) as SavedStart,
    folders: fromSaved(entries.get("folders")) as UnsavedFolderChanges | undefined,
    /** The turn's first steps whose answers are saved. The model is asked again from the next one. */
    answered,
    step,
    answer,
    results: results.length,
    calls: { reused: results.length, repeated: repeated.length, unknown: open.length - repeated.length },
    /** The commands that ran in the background, with what became of the finished ones. */
    shellTasks: new Map(names.filter(name => name.startsWith("task-")).map(name => {
      const taskId = name.slice("task-".length);
      return [taskId, entries.get(`output-${taskId}`) as ShellTaskView | undefined];
    })),
    /** Whether the model was asked for this step before, with or without a saved answer. */
    asked: (index: number) => entries.has(`step-${index}`),
    call: (key: string) => entries.get(`call-${key}`) as { readonly repeat?: true } | undefined,
    result: (key: string) => entries.get(`result-${key}`) as SavedResult | undefined,
    /** Calls of one step that don't go through the turn's tool budget again. */
    settledCalls: (stepId: string) => names.filter(name =>
      name.startsWith(`result-${stepId}-`) || (name.startsWith(`call-${stepId}-`) && open.includes(name) && !repeated.includes(name))).length,
  };
}

/** The saved start in the shape a parked turn has, so both continue through the same code. */
export function savedAsParkedTurn(saved: SavedTurn): ParkedTurn {
  const { start } = saved;
  return {
    continuationId: start.continuationId ?? saved.turn.turnId,
    system: start.system,
    messages: [...start.messages],
    ...(start.type === undefined ? {} : { type: start.type }),
    ...(start.budgetRef === undefined ? {} : { budgetRef: start.budgetRef }),
    ...(start.agentPins === undefined ? {} : { agentPins: start.agentPins }),
  };
}

export type TurnRecorder = ReturnType<typeof turnRecorder>;

/**
 * Records a running turn in its journal, and plays back what an earlier run of it recorded.
 * `saved` is set when this run continues a cut-off one: the model loop starts from the first step
 * again, finished steps give their saved answers and results, and the first unfinished one is live.
 */
export function turnRecorder(input: {
  readonly journal: HarnessTurnJournal;
  readonly turn: HarnessTurnRef;
  readonly saved?: SavedTurn | undefined;
  /** What a call that parked needs to use its sub-agents again. */
  readonly pinOf: (toolCallId: string) => AgentContinuationPin | undefined;
  /** The edits in the turn's persistent folders that wait for its end. */
  readonly unsavedFolders: () => Promise<UnsavedFolderChanges | undefined>;
  /** A lost entry could make a call run twice, so a failed write has to end the turn. */
  readonly onFailure: (error: unknown) => void;
}) {
  const { journal, turn, saved } = input;
  const answered = saved?.answered ?? 0;
  const attempts = new Map<number, number>();
  let closed = false;
  let instructions: { readonly step: number; readonly value: string } | undefined;
  let folders = saved?.folders === undefined ? undefined : JSON.stringify(toSaved(saved.folders));
  let folderWrites: Promise<void> = Promise.resolve();

  async function write(entry: string, value: unknown): Promise<void> {
    // A call that outlives its turn must not bring the removed journal back.
    if (closed) return;
    try {
      await journal.write(turn, entry, value);
    } catch (cause) {
      // The entry holds the conversation, so neither it nor the store's own message is repeated here.
      const error = new HarnessPersistenceError("The turn's progress could not be saved, so the turn stopped.", { entry: entry.split("-", 1)[0] });
      error.cause = cause;
      input.onFailure(error);
      throw error;
    }
  }

  const id = (...parts: readonly unknown[]) => `evt_${stableHash([turn.turnId, ...parts], { format: "hex" }).slice(0, 40)}`;
  const callKey = (stepId: string, toolCallId: string) =>
    `${stepId}-${stableHash(toolCallId, { format: "base32hex" }).slice(0, 32)}`;
  const attemptOf = (step: number) => attempts.get(step) ?? 1;

  function saveAnswer(step: number, answer: SavedAnswer): Promise<void> {
    return write(`answer-${step}`, toSaved(answer));
  }

  /** Saves the model's answer before the turn sees all of it, so no tool runs on an unsaved one. */
  function recording(model: LanguageModel, step: number): LanguageModel {
    return wrapLanguageModel({
      model: model as Parameters<typeof wrapLanguageModel>[0]["model"],
      middleware: {
        specificationVersion: "v4",
        async wrapGenerate({ doGenerate }) {
          const result = await doGenerate();
          const { content, finishReason, usage, warnings, providerMetadata, response } = result;
          await saveAnswer(step, { content, finishReason, usage, warnings,
            ...(providerMetadata === undefined ? {} : { providerMetadata }),
            ...(response === undefined ? {} : { response: responseIdentity(response) }) });
          return result;
        },
        async wrapStream({ doStream }) {
          const result = await doStream();
          return { ...result, stream: result.stream.pipeThrough(answerCollector(answer => saveAnswer(step, answer))) };
        },
      },
    });
  }

  function savedInstructions(value: unknown, step: number): Pick<SavedStep, "instructions"> {
    if (value === undefined) return {};
    const text = JSON.stringify(toSaved(value));
    if (instructions?.value === text) return { instructions: { sameAsStep: instructions.step } };
    instructions = { step, value: text };
    return { instructions: { value } };
  }

  function playedInstructions(step: SavedStep, index: number): unknown {
    if (step.instructions === undefined) return undefined;
    if ("sameAsStep" in step.instructions) {
      const origin = saved!.step(step.instructions.sameAsStep)!.instructions as { readonly value: unknown };
      return origin.value;
    }
    instructions = { step: index, value: JSON.stringify(toSaved(step.instructions.value)) };
    return step.instructions.value;
  }

  /**
   * Saves the persistent folders' edits that wait for the end of the turn. Their checkout is loaded
   * again when the turn goes on, while the calls that made the edits don't run again.
   */
  function saveFolders(): Promise<void> {
    const next = folderWrites.catch(() => undefined).then(async () => {
      const changes = toSaved(await input.unsavedFolders());
      const text = JSON.stringify(changes);
      if (changes === undefined || text === folders) return;
      await write("folders", changes);
      folders = text;
    });
    folderWrites = next;
    return next;
  }

  return {
    /** Set when this run continues a cut-off turn. */
    saved,
    /** Saves what the turn starts from. A continued turn keeps what it has. */
    async start(start: SavedStart): Promise<void> {
      if (saved === undefined) await write("start", { ...turn, version: VERSION, ...(toSaved(start) as object) });
    },
    /** The turn ended. A call that is still running writes nothing more. */
    close() { closed = true; },
    modelEventIds: (step: number, attempt = attemptOf(step)) =>
      ({ callId: id("model-call", step, attempt), occurrenceId: id("model", step, attempt) }),
    toolOccurrenceId: (stepId: string, toolCallId: string) => id("tool", stepId, toolCallId),
    /** The model answered this step before the restart, so nobody asks it again. */
    playsBack: (step: number) => step < answered,
    /** The earlier run got to the step after this one, so every event of this one is recorded. */
    hasEvents: (step: number) => saved?.asked(step + 1) === true,
    /** What the earlier run knew about this call. */
    toolReplay(stepId: string, toolCallId: string): ToolReplay {
      const key = callKey(stepId, toolCallId);
      const result = saved?.result(key);
      if (result !== undefined) {
        if ("unsaved" in result) return { kind: "failed", callId: toolCallId, error: { name: "Error", message: UNSAVED_RESULT } };
        if ("error" in result) return { kind: "failed", callId: toolCallId, error: fromSaved(result.error) };
        return { kind: "completed", callId: toolCallId, result: fromSaved(result.output), ...(result.stubbed ? { stubbed: true } : {}) };
      }
      const call = saved?.call(key);
      if (call === undefined) return { kind: "none" };
      return call.repeat === true
        ? { kind: "inflight", callId: toolCallId }
        : { kind: "failed", callId: toolCallId, error: { name: "ToolCallInterrupted", message: INTERRUPTED_CALL } };
    },
    /** Whether the earlier run recorded that this call started. */
    hasToolStart: (stepId: string, toolCallId: string) => {
      const key = callKey(stepId, toolCallId);
      return saved?.call(key) !== undefined || saved?.result(key) !== undefined;
    },
    /** Right before a call that could change something runs. */
    toolStarted: (stepId: string, toolCallId: string, repeat: boolean) =>
      write(`call-${callKey(stepId, toolCallId)}`, repeat ? { repeat: true } : {}),
    /** Before the model gets the id of a command that goes on in the background. */
    shellTaskStarted: (taskId: string) => write(`task-${taskId}`, {}),
    shellTaskEnded: (view: ShellTaskView) => write(`output-${view.taskId}`, view),
    /** Before the model sees the outcome. `wrote` calls could have changed the persistent folders. */
    async toolEnded(stepId: string, toolCallId: string, outcome: ToolOutcome, wrote: boolean): Promise<void> {
      if (saved?.result(callKey(stepId, toolCallId)) !== undefined) return;
      if (wrote) await saveFolders();
      let result: SavedResult;
      if ("error" in outcome) {
        result = { error: errorEnvelope(outcome.error) };
      } else {
        try {
          const pin = isParkedToolOutput(outcome.output) ? input.pinOf(toolCallId) : undefined;
          result = { output: toSaved(outcome.output), ...(outcome.stubbed ? { stubbed: true } : {}), ...(pin ? { pin } : {}) };
          JSON.stringify(result);
        } catch {
          result = { unsaved: true };
        }
      }
      await write(`result-${callKey(stepId, toolCallId)}`, result);
    },
    /**
     * Wraps the turn's whole step preparation. A step whose answer is saved gets that answer from
     * a stand-in model; the first live one tells `interrupted` about an attempt that was cut off.
     */
    prepareStep(prepare: PrepareStepFunction<any>, run: {
      readonly model: LanguageModel;
      readonly arrivals: (step: number) => readonly SavedArrival[];
      readonly closing: { reason(): ClosingReason | undefined; restore(reason: ClosingReason): void };
      readonly toolCalls: { used(): number; restore(calls: number): void };
      readonly interrupted: (attempt: InterruptedModelCall) => Promise<void>;
      /** A saved answer calls no model, so nothing else would ask whether the turn may still show it. */
      readonly beforeSavedAnswer?: (() => Promise<void>) | undefined;
    }): PrepareStepFunction<any> {
      return async event => {
        const index = event.stepNumber ?? 0;
        const before = saved?.step(index);
        if (before?.closing !== undefined) run.closing.restore(before.closing);
        if (before !== undefined && index < answered) {
          await run.beforeSavedAnswer?.();
          attempts.set(index, before.attempt);
          run.toolCalls.restore(before.toolCalls + saved!.settledCalls(`step_${index + 1}`));
          const system = playedInstructions(before, index);
          return {
            model: savedAnswerModel(before.model, saved!.answer(index)!),
            ...(before.messages === undefined ? {} : { messages: playedMessages(before.messages, event.messages) }),
            ...(system === undefined ? {} : { instructions: system as string }),
            ...(before.activeTools === undefined ? {} : { activeTools: [...before.activeTools] }),
          };
        }
        if (before !== undefined) {
          await run.interrupted({ step: index, model: before.model, callId: id("model-call", index, before.attempt),
            occurrenceId: id("model", index, before.attempt) });
          attempts.set(index, before.attempt + 1);
        }
        const result = await prepare(event);
        const model = contextLanguageModel(result?.model ?? run.model);
        const closing = run.closing.reason();
        const messages = result?.messages === undefined ? undefined : changedMessages(event.messages, result.messages);
        const step: SavedStep = {
          attempt: attemptOf(index),
          model: { provider: (model as Model).provider, modelId: (model as Model).modelId },
          arrivals: run.arrivals(index),
          toolCalls: run.toolCalls.used(),
          ...(closing === undefined ? {} : { closing }),
          ...(messages === undefined ? {} : { messages }),
          ...savedInstructions(result?.instructions ?? result?.system, index),
          ...(result?.activeTools === undefined ? {} : { activeTools: result.activeTools as string[] }),
        };
        await write(`step-${index}`, toSaved(step));
        return { ...result, model: recording(model, index) };
      };
    },
    /** The earlier run went on after each step it answered, so only the last one can end the turn. */
    stopWhen<T extends StopCondition<any> | StopCondition<any>[] | undefined>(conditions: T): T {
      if (answered < 2 || conditions === undefined) return conditions;
      const after = (condition: StopCondition<any>): StopCondition<any> => event =>
        event.steps.length < answered ? false : condition(event);
      return (Array.isArray(conditions) ? conditions.map(after) : after(conditions)) as T;
    },
    /** Each inbox message and automatic note the earlier run put in front of a step. */
    savedArrivals(): readonly SavedArrival[] {
      const out: SavedArrival[] = [];
      for (let index = 0; saved?.asked(index); index += 1) out.push(...saved.step(index)!.arrivals);
      return out;
    },
    rerunCalls: saved?.settledCalls(RERUN_STEP_ID) ?? 0,
    /** The sub-agent pins of calls that parked before the restart. */
    savedPins: (stepId: string, toolCallIds: readonly string[]): readonly AgentContinuationPin[] =>
      toolCallIds.flatMap(toolCallId => {
        const result = saved?.result(callKey(stepId, toolCallId));
        return result !== undefined && "pin" in result && result.pin !== undefined ? [result.pin] : [];
      }),
  };
}

/** Ranges of the messages the step was given, and the ones a hook added. Undefined when it changed nothing. */
function changedMessages(given: readonly ModelMessage[], used: readonly ModelMessage[]): SavedStep["messages"] {
  if (given === used) return undefined;
  let texts: string[] | undefined;
  const text = (message: ModelMessage) => JSON.stringify(toSaved(message));
  const out: (MessageRange | { add: unknown })[] = [];
  let from = 0;
  for (const message of used) {
    let index = given.indexOf(message, from);
    if (index < 0) {
      // Installed hooks answer with copies of the messages they were given.
      texts ??= given.map(text);
      index = texts.indexOf(text(message), from);
    }
    if (index < 0) {
      out.push({ add: message });
      continue;
    }
    const last = out.at(-1);
    if (Array.isArray(last) && last[1] === index) out[out.length - 1] = [last[0] as number, index + 1];
    else out.push([index, index + 1]);
    from = index + 1;
  }
  const only = out.length === 1 ? out[0] : undefined;
  return Array.isArray(only) && only[0] === 0 && only[1] === given.length ? undefined : out;
}

function playedMessages(saved: NonNullable<SavedStep["messages"]>, given: readonly ModelMessage[]): ModelMessage[] {
  return saved.flatMap(entry => "add" in entry ? [entry.add as ModelMessage] : given.slice(entry[0], entry[1]));
}

/** Stands in for the model that gave this answer before the restart. It calls nobody. */
function savedAnswerModel(identity: SavedStep["model"], answer: SavedAnswer): LanguageModel {
  const model: Model = {
    specificationVersion: "v4",
    ...identity,
    // Nothing is sent, so nothing has to be downloaded for it.
    supportedUrls: { "*/*": [/^/u] },
    doGenerate: async () => answer,
    doStream: async () => ({ stream: answerStream(answer) }),
  };
  return model;
}

function answerStream(answer: SavedAnswer): ModelStream {
  const parts: StreamPart[] = [{ type: "stream-start", warnings: answer.warnings }];
  if (answer.response !== undefined) parts.push({ type: "response-metadata", ...answer.response });
  answer.content.forEach((part, index) => {
    if (part.type !== "text" && part.type !== "reasoning") {
      parts.push(part);
      return;
    }
    const id = `saved-${index}`;
    const metadata = part.providerMetadata === undefined ? {} : { providerMetadata: part.providerMetadata };
    parts.push({ type: `${part.type}-start`, id, ...metadata });
    if (part.text.length > 0) parts.push({ type: `${part.type}-delta`, id, delta: part.text });
    parts.push({ type: `${part.type}-end`, id, ...metadata });
  });
  parts.push({ type: "finish", finishReason: answer.finishReason, usage: answer.usage,
    ...(answer.providerMetadata === undefined ? {} : { providerMetadata: answer.providerMetadata }) });
  return new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
}

/** Passes a model's stream on, and saves the answer it adds up to before its last part. */
function answerCollector(save: (answer: SavedAnswer) => Promise<void>): TransformStream<StreamPart, StreamPart> {
  const content: SavedAnswer["content"] = [];
  type OpenPart = { type: "text" | "reasoning"; text: string; providerMetadata?: Record<string, any> };
  const open = new Map<string, OpenPart>();
  let warnings: SavedAnswer["warnings"] = [];
  let response: SavedAnswer["response"];
  let failed = false;
  return new TransformStream({
    async transform(part, controller) {
      switch (part.type) {
        case "stream-start": warnings = part.warnings; break;
        case "response-metadata": response = { ...response, ...responseIdentity(part) }; break;
        case "error": failed = true; break;
        case "raw": case "tool-input-start": case "tool-input-delta": case "tool-input-end": break;
        case "text-start": case "reasoning-start": {
          const started: OpenPart = { type: part.type === "text-start" ? "text" : "reasoning", text: "" };
          if (part.providerMetadata !== undefined) started.providerMetadata = part.providerMetadata;
          open.set(`${started.type}:${part.id}`, started);
          content.push(started);
          break;
        }
        case "text-delta": case "reasoning-delta": case "text-end": case "reasoning-end": {
          const current = open.get(`${part.type.startsWith("text") ? "text" : "reasoning"}:${part.id}`);
          if (current === undefined) break;
          if ("delta" in part) current.text += part.delta;
          if (part.providerMetadata !== undefined) current.providerMetadata = part.providerMetadata;
          break;
        }
        case "finish":
          if (!failed) {
            await save({ content, finishReason: part.finishReason, usage: part.usage, warnings,
              ...(response === undefined ? {} : { response }),
              ...(part.providerMetadata === undefined ? {} : { providerMetadata: part.providerMetadata }) });
          }
          break;
        default: content.push(part);
      }
      controller.enqueue(part);
    },
  });
}

function responseIdentity(response: { id?: string; modelId?: string; timestamp?: Date }): NonNullable<SavedAnswer["response"]> {
  const { id, modelId, timestamp } = response;
  return {
    ...(id === undefined ? {} : { id }),
    ...(modelId === undefined ? {} : { modelId }),
    ...(timestamp === undefined ? {} : { timestamp }),
  };
}

/** What a tool threw, as `errorFromReplayEnvelope` reads it. */
function errorEnvelope(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    try {
      return { name: "Error", message: typeof error === "string" ? error : JSON.stringify(error) ?? String(error) };
    } catch {
      return { name: "Error", message: String(error) };
    }
  }
  const envelope: Record<string, unknown> = { name: error.name || "Error", message: error.message };
  for (const [key, value] of Object.entries(error).slice(0, MAX_ERROR_FIELDS)) {
    if (key in envelope || key === "cause" || key === "stack") continue;
    if (value === null || ["string", "number", "boolean"].includes(typeof value)) envelope[key] = value;
  }
  return envelope;
}
