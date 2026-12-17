import { AsyncLocalStorage, createHook } from "node:async_hooks";
import type { Json } from "../../harness-contract-v1/harness.js";
import { checkedCodeInvocationInputs } from "../../execution/code-invocation-inputs.js";
import { createCodeInvocationIO, type CodeBranchContext } from "./code-invocation-io.js";
import type {
  CodeBundle,
  CodeEntryPoint,
  CodeIO,
  CodeInvocationBroker,
  CodeInvocationInputs,
  CodeInvocationTiming,
  CodeRunLimits,
  LegacyCodeIO,
  CodeModuleExport,
  CodeRunner,
  CodeRunnerResult,
} from "../../reviewer-code-contract.js";
import {
  boundedCodeJson,
  codeToolReply,
  deadlineFailure,
  MAX_CODE_RESULT_BYTES,
  MAX_CODE_TOOL_CALLS,
  MAX_CODE_VALUE_BYTES,
  validCodeLimits,
  validCodeToolName,
} from "./code-runner-protocol.js";

/** Track fixture callbacks and pending non-promise work separately from trusted broker work. */
function fixtureActivity(timing: CodeInvocationTiming) {
  const fixture = new AsyncLocalStorage<true>();
  const owned = new Set<number>();
  const scheduled = new Set<number>();
  const pending = new Map<string, boolean>();
  let executing = 0;
  const update = () => fixture.exit(() => {
    const waiting = executing === 0 && scheduled.size === 0 && [...pending.values()].every(Boolean);
    timing.waitForAgents(waiting ? [...pending.keys()] : []);
  });
  const hook = createHook({
    init(id, type) {
      if (!fixture.getStore()) return;
      owned.add(id);
      if (type !== "PROMISE") scheduled.add(id);
    },
    before(id) {
      if (owned.has(id)) {
        executing++;
        update();
      }
    },
    after(id) {
      if (owned.has(id)) {
        executing--;
        update();
      }
    },
    destroy(id) {
      owned.delete(id);
      if (scheduled.delete(id)) update();
    },
  }).enable();
  return {
    run<T>(work: () => T): T {
      executing++;
      try { return fixture.run(true, work); }
      finally { executing--; update(); }
    },
    host<T>(position: string, work: () => Promise<T>): Promise<T> {
      pending.set(position, false);
      return fixture.exit(async () => {
        try { return await work(); }
        finally { pending.delete(position); update(); }
      });
    },
    observe(position: string) {
      if (pending.has(position)) {
        pending.set(position, true);
        update();
      }
    },
    close() {
      hook.disable();
      timing.waitForAgents([]);
    },
  };
}

/**
 * Trusted function fixtures only. This adapter does not evaluate bundle source,
 * isolate JavaScript, enforce CPU or memory budgets, or interrupt synchronous work.
 */
export function createInProcessCodeRunnerForTests(
  resolveFixture: (hash: CodeBundle["hash"], entry: CodeEntryPoint, inputs?: CodeInvocationInputs) => CodeModuleExport | undefined,
): CodeRunner {
  async function run(
    bundle: CodeBundle, entry: CodeEntryPoint, input: Json,
    io: LegacyCodeIO | CodeInvocationBroker, limits: Readonly<CodeRunLimits>, timing?: CodeInvocationTiming,
    inputs?: CodeInvocationInputs,
  ): Promise<CodeRunnerResult> {
      if (!validCodeLimits(limits)) return { status: "fallback", reason: "invalid_input" };
      let deterministicInputs: CodeInvocationInputs | undefined;
      if (typeof io === "function") {
        try {
          if (!inputs) return { status: "fallback", reason: "invalid_input" };
          deterministicInputs = checkedCodeInvocationInputs(inputs);
        } catch {
          return { status: "fallback", reason: "invalid_input" };
        }
      }
      const { deadlineAtMs, outputBytes } = limits;
      const remainingMs = timing?.remainingMs ?? (() => deadlineAtMs - Date.now());
      if (timing?.signal.aborted || remainingMs() <= 0) return deadlineFailure("confirmed");
      const encoded = boundedCodeJson(input, MAX_CODE_VALUE_BYTES);
      if (timing?.signal.aborted || remainingMs() <= 0) return deadlineFailure("confirmed");
      if (encoded.status !== "ok") return { status: "fallback", reason: "invalid_input" };
      let open = true;
      let calls = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      const timeout = new Promise<CodeRunnerResult>((resolve) => {
        const stop = () => { open = false; resolve(deadlineFailure("unconfirmed")); };
        const check = () => {
          const remaining = remainingMs();
          if (remaining > 0) timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
          else stop();
        };
        if (timing) {
          onAbort = stop;
          timing.signal.addEventListener("abort", stop, { once: true });
        } else check();
      });
      const current = () => open && !timing?.signal.aborted && remainingMs() > 0;
      const activity = timing && fixtureActivity(timing);
      const run = async (): Promise<CodeRunnerResult> => {
        if (!current()) return deadlineFailure("confirmed");
        try {
          const fixture = resolveFixture(bundle.hash, entry, deterministicInputs);
          if (!current()) return deadlineFailure("confirmed");
          if (fixture === undefined) return { status: "fallback", reason: "invalid_input" };
          let guestIO: LegacyCodeIO | CodeIO;
          if (typeof io === "function") {
            const context = new AsyncLocalStorage<Parameters<CodeBranchContext["run"]>[0]>();
            const dispatch: CodeInvocationBroker = async operation => {
              if (!current()) throw new Error("Code invocation has expired.");
              const encodedOp = boundedCodeJson(operation, MAX_CODE_VALUE_BYTES);
              if (encodedOp.status !== "ok") throw new Error("Invalid code operation.");
              if (operation.kind === "callTool" && ++calls > MAX_CODE_TOOL_CALLS)
                return { status: "error", reason: "unavailable" };
              const value = await io(JSON.parse(encodedOp.json));
              if (!current()) throw new Error("Code invocation has expired.");
              const reply = boundedCodeJson(value, MAX_CODE_VALUE_BYTES);
              if (reply.status !== "ok") throw new Error("Invalid code operation result.");
              return JSON.parse(reply.json);
            };
            guestIO = createCodeInvocationIO(
              activity ? operation => activity.host(operation.position, () => dispatch(operation)) : dispatch,
              { get: () => context.getStore(), run: (branch, work) => context.run(branch, work) },
              activity?.observe,
            );
          } else guestIO = Object.freeze<LegacyCodeIO>({
            async callTool(name, args) {
              if (!current()) return { status: "error", reason: "expired" };
              if (calls >= MAX_CODE_TOOL_CALLS) return { status: "error", reason: "unavailable" };
              const encodedArgs = boundedCodeJson(args, MAX_CODE_VALUE_BYTES);
              if (!validCodeToolName(name) || encodedArgs.status !== "ok") {
                return { status: "error", reason: "invalid_args" };
              }
              if (!current()) return { status: "error", reason: "expired" };
              calls += 1;
              try {
                const reply = await io.callTool(name, JSON.parse(encodedArgs.json));
                if (current()) return JSON.parse(codeToolReply(reply));
              } catch {
                if (current()) return { status: "error", reason: "unavailable" };
              }
              return { status: "error", reason: "expired" };
            },
          });
          const invoke = () => fixture(JSON.parse(encoded.json), guestIO as CodeIO);
          const value = await (activity ? activity.run(invoke) : invoke());
          const result = boundedCodeJson(value, Math.min(outputBytes, MAX_CODE_RESULT_BYTES));
          if (!current()) return deadlineFailure("unconfirmed");
          if (result.status === "ok") return { status: "ok", value: JSON.parse(result.json) };
          return { status: "fallback", reason: result.status === "too_large" ? "result_too_large" : "invalid_output" };
        } catch {
          return current() ? { status: "fallback", reason: "execution_failed" } : deadlineFailure("unconfirmed");
        }
      };
      try {
        return await Promise.race([run(), timeout]);
      } finally {
        open = false;
        clearTimeout(timer);
        if (onAbort) timing?.signal.removeEventListener("abort", onAbort);
        activity?.close();
      }
  }
  return { run, runFormat3: run };
}
