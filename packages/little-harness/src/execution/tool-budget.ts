import { AsyncLocalStorage } from "node:async_hooks";
import type { StopCondition } from "ai";
import type { HarnessWarning, HarnessWorkflowBudgets } from "../types.js";
import { parkedThisStep } from "./park-resume.js";

const TOOL_BUDGET = Symbol("Harness turn tool budget");
type Frame = { gate: ToolBudget; children: Semaphore; signal: AbortSignal };
const execution = new AsyncLocalStorage<Frame>();
const modelRefusals = new WeakMap<Error, string>();

class Semaphore {
  private active = 0;
  private waiting: Array<() => void> = [];
  private idleWaiters: Array<() => void> = [];
  idle(): Promise<void> {
    return this.active === 0 ? Promise.resolve() : new Promise((resolve) => this.idleWaiters.push(resolve));
  }
  constructor(private readonly limit: number) {}
  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.active >= this.limit) {
      await new Promise<void>((resolve, reject) => {
        const ready = () => { signal.removeEventListener("abort", abort); resolve(); };
        const abort = () => {
          this.waiting = this.waiting.filter((item) => item !== ready);
          reject(signal.reason);
        };
        this.waiting.push(ready);
        signal.addEventListener("abort", abort, { once: true });
      });
    } else this.active++;
    if (signal.aborted) { this.release(); signal.throwIfAborted(); }
    return () => this.release();
  }
  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else {
      this.active--;
      if (this.active === 0) this.idleWaiters.splice(0).forEach((resolve) => resolve());
    }
  }
}

class ToolBudget {
  private calls = 0;
  private readonly warned = new Set<string>();
  private readonly slots: Semaphore;
  constructor(private readonly budgets: HarnessWorkflowBudgets, private readonly warnings: HarnessWarning[]) {
    this.slots = new Semaphore(budgets.maxConcurrentToolCalls);
  }
  used(): number { return this.calls; }
  restore(calls: number): void { this.calls = calls; }
  async run<T>(name: string, signal: AbortSignal | undefined, invoke: (signal: AbortSignal) => Promise<T>, modelToolCallId?: string): Promise<T> {
    signal?.throwIfAborted();
    if (++this.calls > this.budgets.maxToolCallsPerTurn) {
      const error = new Error("The turn's tool-call budget is spent.");
      if (modelToolCallId !== undefined) modelRefusals.set(error, modelToolCallId);
      this.warn(name, error.message, "maxToolCallsPerTurn");
      throw error;
    }
    const controller = new AbortController();
    const parent = execution.getStore();
    const parents = [...new Set([signal, parent?.gate === this ? parent.signal : undefined].filter((s): s is AbortSignal => !!s))];
    const abort = () => controller.abort(parents.find((s) => s.aborted)?.reason);
    for (const source of parents) source.addEventListener("abort", abort, { once: true });
    if (parents.some((s) => s.aborted)) abort();
    // Include queue time so a non-cooperative timed-out call cannot strand later calls.
    const timer = this.budgets.toolDeadlineMs === undefined ? undefined : setTimeout(() => {
      const error = new Error(`Tool ${name} exceeded toolDeadlineMs (${this.budgets.toolDeadlineMs} ms).`);
      this.warn(name, error.message, "toolDeadlineMs");
      controller.abort(error);
    }, this.budgets.toolDeadlineMs);
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      for (const source of parents) source.removeEventListener("abort", abort);
    };
    let release: (() => void) | undefined;
    try {
      // A bash/bridge or workflow child belongs to its caller's execution chain. Serializing
      // sibling children avoids both max=1 deadlock and a nested fan-out bypass.
      release = await (parent?.gate === this ? parent.children : this.slots).acquire(controller.signal);
      controller.signal.throwIfAborted();
      const frame = { gate: this, children: new Semaphore(1), signal: controller.signal };
      const running = execution.run(frame, () =>
        Promise.resolve().then(() => { controller.signal.throwIfAborted(); return invoke(controller.signal); }));
      const held = release;
      release = undefined;
      // Retain the physical slot until the underlying promise settles. Timeout only abandons
      // its result; it cannot terminate arbitrary JavaScript or undo external effects.
      const releaseChain = async () => { await frame.children.idle(); held(); };
      void running.then(releaseChain, releaseChain);
      return await new Promise<T>((resolve, reject) => {
        const stopped = () => reject(controller.signal.reason);
        if (controller.signal.aborted) { stopped(); return; }
        controller.signal.addEventListener("abort", stopped, { once: true });
        void running.then(resolve, reject).finally(() => controller.signal.removeEventListener("abort", stopped));
      });
    } finally { release?.(); cleanup(); }
  }
  private warn(toolName: string, message: string, policy: string): void {
    if (this.warned.has(policy)) return;
    this.warned.add(policy);
    this.warnings.push({ code: "policy_warning", message, metadata: { toolName, policy } });
  }
}

export function turnToolBudget(budgets: HarnessWorkflowBudgets, warnings: HarnessWarning[]) {
  return { [TOOL_BUDGET]: new ToolBudget(budgets, warnings) };
}

/** The turn's tool-call count, so that a run which continues a cut-off turn goes on from its count. */
export function turnToolCalls(context: object) {
  const gate = (context as { [TOOL_BUDGET]?: ToolBudget })[TOOL_BUDGET];
  return { used: () => gate?.used() ?? 0, restore: (calls: number) => { gate?.restore(calls); } };
}

/** Whether the budget refused this call before it ran. */
export function refusedByToolBudget(error: unknown): boolean {
  return error instanceof Error && modelRefusals.has(error);
}

/** Preserve the parent's gate without copying any of its invocation-specific capabilities. */
export function inheritTurnToolBudget(context: object) {
  const gate = (context as { [TOOL_BUDGET]?: ToolBudget })[TOOL_BUDGET];
  return gate === undefined ? {} : { [TOOL_BUDGET]: gate };
}

export function executeWithToolBudget<T>(context: object, name: string, signal: AbortSignal | undefined,
  invoke: (signal: AbortSignal | undefined) => Promise<T>, modelToolCallId?: string): Promise<T> {
  const gate = (context as { [TOOL_BUDGET]?: ToolBudget })[TOOL_BUDGET];
  return gate ? gate.run(name, signal, invoke, modelToolCallId) : invoke(signal);
}

/** A refused model step gets a follow-up. Only direct refusals from the budget count. */
export function snapshotToolBudgetStop(maxToolCalls: number) {
  let exhausted: number | undefined;
  const stopWhen: StopCondition<any> = (event) => {
    const { steps } = event;
    const previous = steps.at(-2);
    if (!steps.at(-1)?.toolCalls.length || !previous?.toolCalls.length || parkedThisStep(event)) return false;
    const refused = new Set(previous.content.flatMap(part =>
      part.type === "tool-error" && part.error instanceof Error && modelRefusals.get(part.error) === part.toolCallId
        ? [part.toolCallId] : [],
    ));
    if (!previous.toolCalls.every(call => !call.providerExecuted && refused.has(call.toolCallId))) return false;
    exhausted = maxToolCalls;
    return true;
  };
  return { stopWhen, exhausted: () => exhausted };
}

/** Preserve the execution signal as well as the turn signal, even without a budget gate. */
export function combineToolSignals(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const parents = [...new Set(signals.filter((signal): signal is AbortSignal => signal !== undefined))];
  return parents.length === 0 ? undefined : parents.length === 1 ? parents[0] : AbortSignal.any(parents);
}
