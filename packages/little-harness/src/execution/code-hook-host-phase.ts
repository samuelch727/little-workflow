/** The remaining absolute deadline and cancellation signal for one trusted host operation. */
export type CodeHookHostIO = Readonly<{ deadlineAtMs: number; signal: AbortSignal }>;

export type RunCodeHookHostPhase = <T>(
  operation: (io: CodeHookHostIO) => T | Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

export async function runCodeHookHostPhase<T>(
  deadlineAtMs: number,
  parent: AbortSignal | undefined,
  operation: (io: CodeHookHostIO) => T | Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const expired = () => new Error("The code hook host phase expired.");
  signal.throwIfAborted();
  const remaining = deadlineAtMs - Date.now();
  if (remaining <= 0) throw expired();

  const timer = setTimeout(() => controller.abort(expired()), remaining);
  let onAbort: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const value = await Promise.race([
      cancelled,
      Promise.resolve().then(() => {
        signal.throwIfAborted();
        if (Date.now() >= deadlineAtMs) throw expired();
        return operation(Object.freeze({ deadlineAtMs, signal }));
      }),
    ]);
    signal.throwIfAborted();
    if (Date.now() >= deadlineAtMs) throw expired();
    return value;
  } finally {
    signal.removeEventListener("abort", onAbort!);
    clearTimeout(timer);
    // Close the host phase, including any work the adapter left outstanding.
    controller.abort();
  }
}
