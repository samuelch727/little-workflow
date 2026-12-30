import { AsyncLocalStorage } from "node:async_hooks";
import type { HarnessWarning, HarnessWorkflowBudgets } from "../types.js";

const TOOL_BUDGET = Symbol("Harness turn tool budget");
type Frame = { gate: ToolBudget; lent: Semaphore; signal: AbortSignal };
const execution = new AsyncLocalStorage<Frame>();
const modelRefusals = new WeakSet<Error>();

class Semaphore {
  private active = 0;
  private waiting: Array<(slot: Semaphore) => void> = [];
  private idleWaiters: Array<() => void> = [];
  idle(): Promise<void> {
    return this.active === 0 ? Promise.resolve() : new Promise((resolve) => this.idleWaiters.push(resolve));
  }
  constructor(private readonly limit: number) {}
  /** Takes a slot from the first of these to have one free. */
  static async acquire(slots: readonly Semaphore[], signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    let taken = slots.find((slot) => slot.active < slot.limit);
    if (taken) taken.active++;
    else {
      taken = await new Promise<Semaphore>((resolve, reject) => {
        const stop = () => {
          signal.removeEventListener("abort", abort);
          for (const slot of slots) slot.waiting = slot.waiting.filter((item) => item !== ready);
        };
        const ready = (slot: Semaphore) => { stop(); resolve(slot); };
        const abort = () => { stop(); reject(signal.reason); };
        for (const slot of slots) slot.waiting.push(ready);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
    const slot = taken;
    if (signal.aborted) { slot.release(); signal.throwIfAborted(); }
    return () => slot.release();
  }
  private release(): void {
    const next = this.waiting.shift();
    if (next) next(this);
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
      if (modelToolCallId !== undefined) modelRefusals.add(error);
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
      // A caller that waits for its children lends its own slot to one of them, so a limit of 1
      // can't deadlock. Siblings that run at the same time take the turn's free slots, so a
      // script or workflow never runs more at once than the limit allows.
      release = await Semaphore.acquire(parent?.gate === this ? [parent.lent, this.slots] : [this.slots], controller.signal);
      controller.signal.throwIfAborted();
      const frame = { gate: this, lent: new Semaphore(1), signal: controller.signal };
      const running = execution.run(frame, () =>
        Promise.resolve().then(() => { controller.signal.throwIfAborted(); return invoke(controller.signal); }));
      const held = release;
      release = undefined;
      // Retain the physical slot until the underlying promise settles. Timeout only abandons
      // its result; it cannot terminate arbitrary JavaScript or undo external effects.
      const releaseChain = async () => { await frame.lent.idle(); held(); };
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

/** Preserve the execution signal as well as the turn signal, even without a budget gate. */
export function combineToolSignals(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const parents = [...new Set(signals.filter((signal): signal is AbortSignal => signal !== undefined))];
  return parents.length === 0 ? undefined : parents.length === 1 ? parents[0] : AbortSignal.any(parents);
}
