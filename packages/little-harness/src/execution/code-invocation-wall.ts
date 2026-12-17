import type { CodeInvocationTiming } from "../reviewer-code-contract.js";

/** Charge the guest wall except while a qualified runner is blocked on admitted agent work. */
export function createCodeInvocationWall(deadline: number, ownerDeadline: number | undefined, parent?: AbortSignal) {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const started = performance.now();
  const ownerRemaining = ownerDeadline === undefined ? Infinity : ownerDeadline - Date.now();
  const admitted = new Set<string>();
  let waiting: readonly string[] = [];
  let remaining = deadline - Date.now();
  let runningSince: number | undefined = started;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function remainingMs() {
    const now = performance.now();
    const guest = remaining - (runningSince === undefined ? 0 : now - runningSince);
    return Math.min(guest, ownerRemaining - (now - started), (ownerDeadline ?? Infinity) - Date.now());
  }
  function update() {
    clearTimeout(timer);
    if (closed || signal.aborted) return;
    if (remainingMs() <= 0) {
      controller.abort(new Error("The code invocation deadline expired."));
      return;
    }
    const now = performance.now();
    if (runningSince !== undefined) remaining -= now - runningSince;
    const paused = waiting.length > 0 && waiting.every((position) => admitted.has(position));
    runningSince = paused ? undefined : now;
    const left = paused
      ? Math.min(ownerRemaining - (now - started), (ownerDeadline ?? Infinity) - Date.now())
      : remainingMs();
    if (left !== Infinity) timer = setTimeout(update, Math.max(0, Math.min(2_147_483_647, Math.ceil(left))));
  }

  const timing: CodeInvocationTiming = {
    signal,
    remainingMs,
    waitForAgents(positions) {
      waiting = positions;
      update();
    },
  };
  update();
  return {
    timing,
    async run<T>(work: () => Promise<T>): Promise<T> {
      signal.throwIfAborted();
      let onAbort!: () => void;
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        const result = await Promise.race([Promise.resolve().then(() => { signal.throwIfAborted(); return work(); }), aborted]);
        signal.throwIfAborted();
        if (remainingMs() <= 0) throw new Error("The code invocation deadline expired.");
        return result;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
    },
    admitAgent(position: string) {
      admitted.add(position);
      update();
      return () => {
        admitted.delete(position);
        update();
      };
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}
