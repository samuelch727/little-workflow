import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { posix } from "node:path";
import type {
  CodeBundle,
  CodeEntryPoint,
  CodeIO,
  CodeRunner,
  CodeRunnerResult,
  CodeRunLimits,
} from "../../reviewer-code-contract.js";
import {
  boundedCodeJson,
  CODE_WORKER_FALLBACK_REASONS,
  codeToolReply,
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
import { compiledSubprocessWorkerCandidates } from "./worker-path.js";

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
  return {
    async run(bundle, entry, input, io, limits) {
      if (!validCodeLimits(limits)) return { status: "fallback", reason: "invalid_input" };
      const { deadlineAtMs, outputBytes } = limits;
      const deadline = performance.now() + Math.max(0, deadlineAtMs - Date.now());
      const remaining = () => Math.min(deadlineAtMs - Date.now(), deadline - performance.now());
      if (remaining() <= 0) return deadlineFailure("confirmed");
      if (limits.memoryBytes > MAX_GUEST_HEAP_BYTES || limits.outputBytes > MAX_CODE_RESULT_BYTES) {
        return unavailable;
      }
      const modules = validatedModules(bundle, entry);
      const inputJson = boundedCodeJson(input, MAX_CODE_VALUE_BYTES);
      if (modules === undefined || inputJson.status !== "ok") {
        return { status: "fallback", reason: "invalid_input" };
      }
      const request: CodeWorkerRequest = {
        entry: { file: entry.file, export: entry.export },
        modules,
        inputJson: inputJson.json,
        limits: { ...limits },
      };
      const wire = JSON.stringify(request);
      let workerPath: string | undefined;
      try {
        workerPath = compiledSubprocessWorkerCandidates("code-runner-worker.js", import.meta.url).find(existsSync);
      } catch {
        return unavailable;
      }
      if (remaining() <= 0) return deadlineFailure("confirmed");
      if (workerPath === undefined) return unavailable;
      try {
        const child = spawn(process.execPath, [workerPath], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
        return await superviseWorker(child, wire, io, outputBytes, remaining);
      } catch {
        return unavailable;
      }
    },
  };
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
  io: CodeIO,
  outputBytes: number,
  remaining: () => number,
): Promise<CodeRunnerResult> {
  return new Promise((resolve) => {
    let open = true;
    let toolCalls = 0;
    let exited = false;
    let timer: ReturnType<typeof setTimeout>;
    let parts: Buffer[] = [];
    let frameBytes = 0;

    function finish(result: CodeRunnerResult): void {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      parts = [];
      child.stdin.destroy();
      if (!exited) child.kill("SIGKILL");
      resolve(result);
    }

    function expire(): boolean {
      if (remaining() > 0) return false;
      finish(deadlineFailure(exited || child.pid === undefined ? "confirmed" : "unconfirmed"));
      return true;
    }

    function scheduleDeadline(): void {
      if (!expire()) timer = setTimeout(scheduleDeadline, Math.min(MAX_TIMER_MS, Math.ceil(remaining())));
    }

    async function handleTool(message: Extract<CodeWorkerMessage, { type: "tool" }>): Promise<void> {
      if (!open || expire()) return;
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
            if (++toolCalls > MAX_CODE_TOOL_CALLS || message.id !== toolCalls) {
              finish({ status: "fallback", reason: "resource_limit" });
            } else {
              void handleTool(message).catch(() => finish({ status: "fallback", reason: "execution_failed" }));
            }
            break;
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
    scheduleDeadline();
    if (open) child.stdin.write(`${wire}\n`);
  });
}
