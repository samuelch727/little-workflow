import type {
  CodeBundle,
  CodeEntryPoint,
  CodeIO,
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

/**
 * Trusted function fixtures only. This adapter does not evaluate bundle source,
 * isolate JavaScript, enforce CPU or memory budgets, or interrupt synchronous work.
 */
export function createInProcessCodeRunnerForTests(
  resolveFixture: (hash: CodeBundle["hash"], entry: CodeEntryPoint) => CodeModuleExport | undefined,
): CodeRunner {
  return {
    async run(bundle, entry, input, io, limits) {
      if (!validCodeLimits(limits)) return { status: "fallback", reason: "invalid_input" };
      const { deadlineAtMs, outputBytes } = limits;
      if (Date.now() >= deadlineAtMs) return deadlineFailure("confirmed");
      const encoded = boundedCodeJson(input, MAX_CODE_VALUE_BYTES);
      if (Date.now() >= deadlineAtMs) return deadlineFailure("confirmed");
      if (encoded.status !== "ok") return { status: "fallback", reason: "invalid_input" };
      let open = true;
      let calls = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<CodeRunnerResult>((resolve) => {
        const check = () => {
          const remaining = deadlineAtMs - Date.now();
          if (remaining > 0) {
            timer = setTimeout(check, Math.min(remaining, 2_147_483_647));
          } else {
            open = false;
            resolve(deadlineFailure("unconfirmed"));
          }
        };
        check();
      });
      const current = () => open && Date.now() < deadlineAtMs;
      const run = async (): Promise<CodeRunnerResult> => {
        if (!current()) return deadlineFailure("confirmed");
        try {
          const fixture = resolveFixture(bundle.hash, entry);
          if (!current()) return deadlineFailure("confirmed");
          if (fixture === undefined) return { status: "fallback", reason: "invalid_input" };
          const value = await fixture(JSON.parse(encoded.json), Object.freeze<CodeIO>({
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
          }));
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
      }
    },
  };
}
