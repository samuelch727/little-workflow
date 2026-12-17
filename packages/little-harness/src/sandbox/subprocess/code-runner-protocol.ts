import { types } from "node:util";
import type {
  CodeEntryPoint,
  CodeInvocationInputs,
  CodeInvocationOperation,
  CodeRunLimits,
  CodeRunnerResult,
  CodeToolCallResult,
} from "../../reviewer-code-contract.js";

export const MAX_CODE_VALUE_BYTES = 256 * 1024;
export const MAX_CODE_RESULT_BYTES = 1024 * 1024;
export const MAX_CODE_TOOL_CALLS = 32;
export const MAX_CODE_FRAME_BYTES = MAX_CODE_RESULT_BYTES * 2 + 1024;
const MAX_JSON_DEPTH = 64;

export type CodeWorkerRequest = {
  entry: CodeEntryPoint;
  modules: Record<string, string>;
  inputJson: string;
  format?: 3;
  inputs?: CodeInvocationInputs;
  trackWaits?: true;
  limits: CodeRunLimits;
};

export const CODE_WORKER_FALLBACK_REASONS = [
  "cpu_limit",
  "resource_limit",
  "invalid_input",
  "invalid_output",
  "result_too_large",
  "execution_failed",
  "runner_unavailable",
] as const;

export type CodeWorkerMessage =
  | { type: "result"; json: string }
  | { type: "fallback"; reason: typeof CODE_WORKER_FALLBACK_REASONS[number] }
  | { type: "tool"; id: number; name: string; argsJson: string }
  | { type: "invoke"; id: number; operationJson: string }
  | { type: "waiting"; positions: string[] };

export type CodeWorkerToolReply = { id: number; json: string };

export function validCodeLimits(limits: Readonly<CodeRunLimits>): boolean {
  return [limits.cpuMs, limits.memoryBytes, limits.outputBytes, limits.deadlineAtMs]
    .every((value) => Number.isSafeInteger(value) && value > 0);
}

export function deadlineFailure(cancellation: "confirmed" | "unconfirmed"): CodeRunnerResult {
  return { status: "fallback", reason: "deadline_exceeded", cancellation };
}

export function settleCodeJson(json: unknown, outputBytes: number): CodeRunnerResult {
  if (typeof json !== "string") return { status: "fallback", reason: "invalid_output" };
  if (Buffer.byteLength(json) > outputBytes) return { status: "fallback", reason: "result_too_large" };
  try {
    const value = JSON.parse(json);
    const encoded = boundedCodeJson(value, outputBytes);
    if (encoded.status === "ok") return { status: "ok", value };
    if (encoded.status === "too_large") return { status: "fallback", reason: "result_too_large" };
  } catch {
    // Parsing can fail if a worker emits an incomplete result.
  }
  return { status: "fallback", reason: "invalid_output" };
}

export function validCodeToolName(name: unknown): name is string {
  return typeof name === "string" && name.length > 0 && name.length <= 256 && !name.includes("\0");
}

export function codeToolReply(result: CodeToolCallResult): string {
  if (result.status === "ok") {
    const encoded = boundedCodeJson(result.value, MAX_CODE_VALUE_BYTES);
    if (encoded.status === "ok") return `{"status":"ok","value":${encoded.json}}`;
  } else if (["denied", "invalid_args", "expired", "unavailable", "effect_uncertain"].includes(result.reason)) {
    return JSON.stringify({ status: "error", reason: result.reason });
  }
  return '{"status":"error","reason":"unavailable"}';
}

type EncodedCodeJson =
  | { status: "ok"; json: string }
  | { status: "invalid" | "too_large" };

/** Same JSON encoding as canonicalJson, with incremental byte and depth checks at the boundary. */
export function boundedCodeJson(value: unknown, maxBytes: number): EncodedCodeJson {
  const chunks: string[] = [];
  const active = new WeakSet<object>();
  const tooLarge = new Error();
  let remaining = maxBytes;

  function emit(text: string): void {
    remaining -= Buffer.byteLength(text);
    if (remaining < 0) throw tooLarge;
    chunks.push(text);
  }

  function scalar(value: string | number | boolean | null): void {
    if (typeof value === "string" && value.length > remaining) throw tooLarge;
    emit(JSON.stringify(value));
  }

  function visit(value: unknown, depth: number): void {
    if (value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) {
      scalar(value);
      return;
    }
    if (typeof value !== "object" || depth >= MAX_JSON_DEPTH || types.isProxy(value) || active.has(value)) {
      throw new Error();
    }
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) throw new Error();
    if (Object.getOwnPropertySymbols(value).length !== 0) throw new Error();
    if (array && value.length > remaining) throw tooLarge;

    const keys = Object.getOwnPropertyNames(value);
    if (array) {
      if (keys.pop() !== "length" || keys.length !== value.length) throw new Error();
    } else {
      keys.sort();
    }
    active.add(value);
    emit(array ? "[" : "{");
    for (const [index, key] of keys.entries()) {
      if (array && key !== String(index)) throw new Error();
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property?.enumerable || !Object.hasOwn(property, "value")) throw new Error();
      if (index > 0) emit(",");
      if (!array) {
        scalar(key);
        emit(":");
      }
      visit(property.value, depth + 1);
    }
    emit(array ? "]" : "}");
    active.delete(value);
  }

  try {
    visit(value, 0);
    return { status: "ok", json: chunks.join("") };
  } catch (error) {
    return { status: error === tooLarge ? "too_large" : "invalid" };
  }
}

export function codeInvocationOperation(value: unknown): CodeInvocationOperation {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error();
  const raw = value as Record<string, unknown>;
  if (typeof raw.position !== "string" || (Object.hasOwn(raw, "phase") && typeof raw.phase !== "string"))
    throw new Error();
  const common = ["position", "phase", "kind"];
  const fields = (...additional: string[]) => {
    if (Object.keys(raw).some((key) => !common.includes(key) && !additional.includes(key)) ||
        additional.some((key) => !Object.hasOwn(raw, key))) throw new Error();
  };
  switch (raw.kind) {
    case "callTool":
      fields("name", "args");
      if (!validCodeToolName(raw.name)) throw new Error();
      break;
    case "run":
    case "generate":
      fields("request");
      break;
    case "models":
    case "budget":
      fields();
      break;
    case "parallel":
      fields("cardinality");
      if (typeof raw.cardinality !== "number" || !Number.isSafeInteger(raw.cardinality) || raw.cardinality < 0)
        throw new Error();
      break;
    default:
      throw new Error();
  }
  return raw as CodeInvocationOperation;
}
