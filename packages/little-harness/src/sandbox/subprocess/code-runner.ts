import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { posix } from "node:path";
import type {
  CodeBundle,
  CodeEntryPoint,
  LegacyCodeIO,
  CodeInvocationBroker,
  CodeInvocationInputs,
  CodeInvocationTiming,
  CodeRunner,
  CodeRunnerResult,
  CodeRunLimits,
} from "../../reviewer-code-contract.js";
import {
  boundedCodeJson,
  CODE_WORKER_FALLBACK_REASONS,
  codeToolReply,
  codeInvocationOperation,
  deadlineFailure,
  MAX_CODE_FRAME_BYTES,
  MAX_CODE_RESULT_BYTES,
  MAX_CODE_TOOL_CALLS,
  MAX_CODE_VALUE_BYTES,
  settleCodeJson,
  validCodeLimits,
  validCodeToolName,
  type CodeWorkerMessage,
  type CodeWorkerRequest,
  type CodeWorkerToolReply,
} from "./code-runner-protocol.js";
import type { Json } from "../../harness-contract-v1/harness.js";
import { compiledSubprocessWorkerCandidates } from "./worker-path.js";
import { checkedCodeInvocationInputs } from "../../execution/code-invocation-inputs.js";

const MAX_MODULES = 32;
const MAX_MODULE_BYTES = 256 * 1024;
const MAX_BUNDLE_BYTES = 512 * 1024;
const MAX_GUEST_HEAP_BYTES = 64 * 1024 * 1024;
const MAX_TIMER_MS = 2_147_483_647;
const unavailable = Object.freeze({ status: "fallback", reason: "runner_unavailable" } as const);

/**
 * Local runner with a fresh QuickJS/Wasm context in a fixed Node worker for every call.
 * The memory limit covers the guest heap. CPU is measured and interrupted at engine
 * checkpoints. Use a different adapter for hard whole-process CPU or RSS limits.
 */
export function createSubprocessCodeRunner(): CodeRunner {
  async function run(
    bundle: CodeBundle, entry: CodeEntryPoint, input: Json,
    io: LegacyCodeIO | CodeInvocationBroker, limits: Readonly<CodeRunLimits>, timing?: CodeInvocationTiming,
    inputs?: CodeInvocationInputs,
  ): Promise<CodeRunnerResult> {
      if (!validCodeLimits(limits)) return { status: "fallback", reason: "invalid_input" };
      const { deadlineAtMs, outputBytes } = limits;
      const deadline = performance.now() + Math.max(0, deadlineAtMs - Date.now());
      const remaining = timing?.remainingMs ?? (() => Math.min(deadlineAtMs - Date.now(), deadline - performance.now()));
      if (timing?.signal.aborted || remaining() <= 0) return deadlineFailure("confirmed");
      if (limits.memoryBytes > MAX_GUEST_HEAP_BYTES || limits.outputBytes > MAX_CODE_RESULT_BYTES) {
        return unavailable;
      }
      const modules = validatedModules(bundle, entry);
      const inputJson = boundedCodeJson(input, MAX_CODE_VALUE_BYTES);
      if (modules === undefined || inputJson.status !== "ok") {
        return { status: "fallback", reason: "invalid_input" };
      }
      let deterministicInputs: CodeInvocationInputs | undefined;
      if (typeof io === "function") {
        try {
          if (!inputs) return { status: "fallback", reason: "invalid_input" };
          deterministicInputs = checkedCodeInvocationInputs(inputs);
        } catch {
          return { status: "fallback", reason: "invalid_input" };
        }
      }
      const request: CodeWorkerRequest = {
        entry: { file: entry.file, export: entry.export },
        modules,
        inputJson: inputJson.json,
        ...(deterministicInputs === undefined ? {} : { format: 3, inputs: deterministicInputs }),
        ...(timing === undefined ? {} : { trackWaits: true }),
        limits: { ...limits },
      };
      const wire = JSON.stringify(request);
      let workerPath: string | undefined;
      try {
        workerPath = compiledSubprocessWorkerCandidates("code-runner-worker.js", import.meta.url).find(existsSync);
      } catch {
        return unavailable;
      }
      if (timing?.signal.aborted || remaining() <= 0) return deadlineFailure("confirmed");
      if (workerPath === undefined) return unavailable;
      try {
        const child = spawn(process.execPath, [workerPath], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
        return await superviseWorker(child, wire, io, outputBytes, remaining, timing);
      } catch {
        return unavailable;
      }
  }
  return { run, runFormat3: run };
}

function validatedModules(bundle: CodeBundle, entry: CodeEntryPoint): Record<string, string> | undefined {
  const modules = Object.create(null) as Record<string, string>;
  const paths = Object.keys(bundle.modules);
  if (paths.length > MAX_MODULES || !validCodeToolName(entry.export)) return;
  let total = 0;
  for (const path of paths) {
    if (Buffer.byteLength(path) > 256 || !path.endsWith(".ts") || path.includes("\0") ||
        path.includes("\\") || posix.isAbsolute(path) || posix.normalize(path) !== path || path.startsWith("../")) return;
    const source = bundle.modules[path];
    if (typeof source !== "string" || source.length > MAX_MODULE_BYTES || source.includes("\0")) return;
    const bytes = Buffer.byteLength(source);
    total += bytes;
    if (bytes > MAX_MODULE_BYTES || total > MAX_BUNDLE_BYTES) return;
    modules[path] = source;
  }
  return Object.hasOwn(modules, entry.file) ? modules : undefined;
}

function superviseWorker(
  child: ChildProcessWithoutNullStreams,
  wire: string,
  io: LegacyCodeIO | CodeInvocationBroker,
  outputBytes: number,
  remaining: () => number,
  timing?: CodeInvocationTiming,
): Promise<CodeRunnerResult> {
  return new Promise((resolve) => {
    let open = true;
    let toolCalls = 0;
    let messageId = 0;
    let exited = false;
    let timer: ReturnType<typeof setTimeout>;
    let parts: Buffer[] = [];
    const pending = new Set<string>();
    let frameBytes = 0;

    function finish(result: CodeRunnerResult): void {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      timing?.signal.removeEventListener("abort", expire);
      timing?.waitForAgents([]);
      parts = [];
      child.stdin.destroy();
      if (!exited) child.kill("SIGKILL");
      resolve(result);
    }

    function expire(): boolean {
      if (!timing?.signal.aborted && remaining() > 0) return false;
      finish(deadlineFailure(exited || child.pid === undefined ? "confirmed" : "unconfirmed"));
      return true;
    }

    function scheduleDeadline(): void {
      if (!expire()) timer = setTimeout(scheduleDeadline, Math.min(MAX_TIMER_MS, Math.ceil(remaining())));
    }

    async function handleTool(message: Extract<CodeWorkerMessage, { type: "tool" }>): Promise<void> {
      if (!open || expire() || typeof io === "function") return;
      const args = settleCodeJson(message.argsJson, MAX_CODE_VALUE_BYTES);
      let json = '{"status":"error","reason":"invalid_args"}';
      if (validCodeToolName(message.name) && args.status === "ok") {
        if (!open || expire()) return;
        try {
          const result = await io.callTool(message.name, args.value);
          if (!open || expire()) return;
          json = codeToolReply(result);
        } catch {
          json = '{"status":"error","reason":"unavailable"}';
        }
      }
      if (open && !expire()) {
        const reply: CodeWorkerToolReply = { id: message.id, json };
        child.stdin.write(`${JSON.stringify(reply)}\n`);
      }
    }

    async function handleInvocation(message: Extract<CodeWorkerMessage, { type: "invoke" }>): Promise<void> {
      if (!open || expire() || typeof io !== "function") return;
      const decoded = settleCodeJson(message.operationJson, MAX_CODE_VALUE_BYTES);
      if (decoded.status !== "ok") throw new Error();
      const operation = codeInvocationOperation(decoded.value);
      if (operation.kind === "callTool" && ++toolCalls > MAX_CODE_TOOL_CALLS) throw new Error();
      if (pending.has(operation.position)) throw new Error();
      pending.add(operation.position);
      const result = await io(operation);
      pending.delete(operation.position);
      timing?.waitForAgents([]);
      if (!open || expire()) return;
      const encoded = boundedCodeJson(result, MAX_CODE_VALUE_BYTES);
      if (encoded.status !== "ok") throw new Error();
      const reply: CodeWorkerToolReply = { id: message.id, json: encoded.json };
      child.stdin.write(`${JSON.stringify(reply)}\n`);
    }

    function handleFrame(frame: Buffer): void {
      if (!open || expire()) return;
      try {
        const message = JSON.parse(frame.toString("utf8")) as CodeWorkerMessage;
        switch (message.type) {
          case "result": {
            const result = settleCodeJson(message.json, outputBytes);
            if (!expire()) finish(result);
            break;
          }
          case "fallback":
            finish({
              status: "fallback",
              reason: CODE_WORKER_FALLBACK_REASONS.includes(message.reason) ? message.reason : "execution_failed",
            });
            break;
          case "tool":
            if (typeof io === "function" || ++toolCalls > MAX_CODE_TOOL_CALLS || message.id !== toolCalls) {
              finish({ status: "fallback", reason: "resource_limit" });
            } else {
              void handleTool(message).catch(() => finish({ status: "fallback", reason: "execution_failed" }));
            }
            break;
          case "invoke":
            if (typeof io !== "function" || message.id !== ++messageId) {
              finish({ status: "fallback", reason: "execution_failed" });
            } else {
              void handleInvocation(message).catch(() => finish({ status: "fallback", reason: "execution_failed" }));
            }
            break;
          case "waiting": {
            if (!timing || !Array.isArray(message.positions)) break;
            const positions = new Set(message.positions);
            if (positions.size === pending.size && [...positions].every(position => pending.has(position)))
              timing.waitForAgents([...positions]);
            break;
          }
          default:
            finish({ status: "fallback", reason: "execution_failed" });
        }
      } catch {
        finish({ status: "fallback", reason: "execution_failed" });
      }
    }

    child.stdin.on("error", () => {});
    child.stderr.resume(); // Never expose candidate or runtime diagnostics.
    child.on("error", () => finish(unavailable));
    child.on("exit", () => { exited = true; });
    child.on("close", (code, signal) => {
      exited = true;
      if (!open || expire()) return;
      finish({
        status: "fallback",
        reason: signal !== null ? "resource_limit" : code === 0 ? "execution_failed" : "runner_unavailable",
      });
    });
    child.stdout.on("data", (chunk: Buffer) => {
      let start = 0;
      while (open && start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        frameBytes += end - start;
        if (frameBytes > MAX_CODE_FRAME_BYTES) {
          finish({ status: "fallback", reason: "resource_limit" });
          return;
        }
        parts.push(chunk.subarray(start, end));
        if (newline === -1) return;
        const frame = Buffer.concat(parts, frameBytes);
        parts = [];
        frameBytes = 0;
        handleFrame(frame);
        start = newline + 1;
      }
    });
    if (timing) {
      timing.signal.addEventListener("abort", expire, { once: true });
      expire();
    } else scheduleDeadline();
    if (open) child.stdin.write(`${wire}\n`);
  });
}
