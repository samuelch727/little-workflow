import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { asSchema, type ToolSet } from "ai";
import { z } from "zod";
import type { Json } from "../json-value.js";
import { toolEffect } from "../tool-effects.js";
import type { HarnessToolExecutionContext } from "../types.js";
import type { HarnessMcpConfig } from "../mcp.js";
import { paramsRefreshUnavailable } from "../connectors/tool-context.js";
import { findTriggerCaseCall, matchesTriggerCaseResult } from "./cases.js";
import type { TriggerCase, TriggerCheckContext, TriggerRunError, TriggerRunRecord } from "./contract.js";
import type { CheckWorkerInput, CheckWorkerMessage } from "./check-worker.js";
import { readTriggerMcpTool } from "./mcp-read.js";
import type { TriggerProgram, TriggerSource } from "./source.js";

/** How long one check may run. */
export const CHECK_LIMIT_MS = 10 * 60_000;

type CheckContext = Omit<TriggerCheckContext, "tools" | "log">;
type CheckCall = (name: string, input: Json, signal: AbortSignal) => Promise<Json>;
const resultShape = z.union([z.boolean(), z.strictObject({ fire: z.boolean(), data: z.json().optional(), state: z.json().optional(), note: z.string().optional() })]);
const refused = (name: string) => new CheckToolFailure("tool_refused", `Trigger check refused tool '${name}'. A check may only read. Mark a tool that changes nothing with withEffect(tool, "read"), and an MCP tool with \`tools.effects\` on its server.`);

class CheckToolFailure extends Error {
  constructor(readonly reason: "tool_refused" | "tool_failed", message: string) { super(message); }
}

export function readTriggerTools(
  tools: ToolSet,
  context: Omit<HarnessToolExecutionContext, "refreshParams" | "refreshedToolContext">,
  { unavailable, mcp }: { unavailable?: string | undefined; mcp?: HarnessMcpConfig | undefined } = {},
): CheckCall {
  return async (name, input, signal) => {
    if (unavailable) throw new CheckToolFailure("tool_refused", `Trigger check cannot use tool '${name}'. ${unavailable}`);
    const beforeCall = async () => {
      await context.beforeInvocation?.();
      signal.throwIfAborted();
      context.abortSignal?.throwIfAborted();
    };
    const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
    if (tool === undefined) {
      const read = await readTriggerMcpTool(mcp, name, input, {
        turn: { session: context.session.id, turnId: randomUUID(), extraBody: {}, signal }, beforeCall,
      });
      if (read.status === "refused") throw refused(name);
      if (read.status === "failed") throw new CheckToolFailure("tool_failed", read.message ?? `Tool '${name}' rejected the check input.`);
      await beforeCall();
      return read.value;
    }
    if (!tool.execute || tool.type === "provider" || toolEffect(tools, name, input) !== "read") throw refused(name);
    const schema = asSchema(tool.inputSchema);
    // Local checks cannot call through an unvalidated tool boundary.
    if (!schema.validate) throw new CheckToolFailure("tool_failed", `Tool '${name}' needs a valid input schema with a validator.`);
    const parsed = await schema.validate(input);
    if (!parsed.success) throw new CheckToolFailure("tool_failed", `Tool '${name}' rejected the check input.`);
    await beforeCall();
    if (toolEffect(tools, name, parsed.value) !== "read") throw refused(name);
    const toolOptions = {
      ...context, refreshParams: paramsRefreshUnavailable, abortSignal: signal, messages: [], context: {}, toolCallId: randomUUID(),
    };
    const result = await tool.execute(parsed.value, toolOptions);
    signal.throwIfAborted();
    context.abortSignal?.throwIfAborted();
    await context.beforeInvocation?.();
    return z.json().parse(result) as Json;
  };
}

function workerUrl(): URL {
  const sibling = new URL("./check-worker.js", import.meta.url);
  return existsSync(sibling) ? sibling : new URL("../../dist/triggers/check-worker.js", import.meta.url);
}

const platformError: TriggerRunError = { reason: "platform_limit", limit: "QuickJS/Wasm runtime", message: "The check reached a QuickJS/Wasm runtime limit." };
const deadlineError: TriggerRunError = { reason: "deadline", message: "The check exceeded the shared code wall time." };
const invalidError: TriggerRunError = { reason: "invalid_result", message: "Return a boolean or an object with a boolean fire field and JSON data and state. Await all tool calls." };
const scriptError: TriggerRunError = { reason: "threw", message: "The isolated check threw or its runner is unavailable." };

export async function runTriggerCheck(program: TriggerProgram, context: CheckContext, call: CheckCall, signal?: AbortSignal) {
  const started = performance.now();
  const abort = new AbortController();
  const calls = new Map<number, TriggerRunRecord["calls"][number]>();
  const logs: Json[] = [];
  const recorded = new Map<number, TriggerCase["tools"][number]>();
  const pending = new Set<number>();
  let failure: TriggerRunError | undefined;

  const result = await new Promise<z.infer<typeof resultShape> | undefined>(resolve => {
    let open = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let worker: Worker | undefined;
    function finish(value?: z.infer<typeof resultShape>, error?: TriggerRunError) {
      if (!open) return;
      open = false;
      failure ??= error;
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      abort.abort();
      void worker?.terminate().catch(() => {});
      resolve(value);
    }
    function stop() { finish(undefined, deadlineError); }
    if (signal?.aborted) return stop();

    async function toolCall(message: Extract<CheckWorkerMessage, { type: "call" }>) {
      pending.add(message.id);
      const started = performance.now();
      let input: Json = null;
      let response;
      try {
        input = z.json().parse(JSON.parse(message.input)) as Json;
        const value = await call(message.name, input, abort.signal);
        if (!open) return;
        recorded.set(message.id, { tool: message.name, input, output: value });
        response = { ok: true, value };
      } catch (error) {
        if (!open) return;
        const reason = error instanceof CheckToolFailure ? error.reason : "tool_failed";
        const text = error instanceof CheckToolFailure ? error.message : `Tool '${message.name}' failed during the check.`;
        failure ??= { reason, message: text };
        response = { ok: false, reason, message: text };
      }
      calls.set(message.id, { tool: message.name, input, ms: performance.now() - started, ok: response.ok });
      pending.delete(message.id);
      worker?.postMessage({ id: message.id, value: JSON.stringify(response) });
    }

    try {
      worker = new Worker(workerUrl(), {
        workerData: { program: { entry: program.entry, imports: program.imports, modules: program.modules }, context: JSON.stringify(context), deadline: Date.now() + CHECK_LIMIT_MS } satisfies CheckWorkerInput,
        env: {},
        execArgv: [],
      });
      worker.on("error", error => finish(undefined, (error as NodeJS.ErrnoException).code === "ERR_WORKER_OUT_OF_MEMORY" ? platformError : scriptError));
      worker.on("exit", () => finish(undefined, scriptError));
      worker.on("message", (message: CheckWorkerMessage) => {
        if (!open) return;
        try {
          switch (message.type) {
            case "call": void toolCall(message).catch(() => finish(undefined, scriptError)); break;
            case "log": logs.push(...z.array(z.json()).parse(JSON.parse(message.values)) as Json[]); break;
            case "result": {
              if (pending.size > 0) return finish(undefined, invalidError);
              finish(resultShape.parse(JSON.parse(message.value)));
              break;
            }
            case "failed":
              finish(undefined, message.reason === "deadline" ? deadlineError : message.reason === "platform_limit" ? platformError :
                message.reason === "invalid_result" ? invalidError : scriptError);
              break;
          }
        } catch { finish(undefined, invalidError); }
      });
      signal?.addEventListener("abort", stop, { once: true });
      timer = setTimeout(stop, CHECK_LIMIT_MS);
    } catch { finish(undefined, scriptError); }
  });

  const normalized = typeof result === "boolean" ? { fire: result } : result;
  const state = failure || normalized?.state === undefined ? context.state : normalized.state as Json;
  const output = normalized === undefined ? undefined : {
    fire: normalized.fire,
    ...(normalized.data === undefined ? {} : { data: normalized.data as Json }),
    ...(normalized.note === undefined ? {} : { note: normalized.note }),
  };
  const record: TriggerRunRecord = {
    at: context.now, ms: performance.now() - started, status: failure === undefined ? "ok" : "failed",
    ...(failure === undefined && output !== undefined ? { result: output } : {}),
    ...(failure === undefined ? {} : { error: failure }), calls: ordered(calls), logs, fired: false,
  };
  const saved: TriggerCase | null = record.result ? {
    name: "recorded check", args: context.args, state: context.state,
    ...(context.event ? { event: context.event } : {}),
    tools: ordered(recorded), expect: { fire: record.result.fire, ...(record.result.data === undefined ? {} : { data: record.result.data }), state },
  } : null;
  return { record, state, case: saved };
}

function ordered<T>(calls: Map<number, T>): T[] {
  return [...calls].sort(([left], [right]) => left - right).map(([, call]) => call);
}

export async function runTriggerCase(source: TriggerSource, saved: TriggerCase, context: CheckContext, signal?: AbortSignal) {
  const recordings = [...saved.tools];
  const result = await runTriggerCheck(source.program, {
    ...context, args: saved.args ?? null, state: saved.state ?? null, ...(saved.event ? { event: saved.event } : {}),
  }, async (tool, input) => {
    const index = findTriggerCaseCall(recordings, { tool, input });
    if (index < 0) throw new CheckToolFailure("tool_refused", `No saved call for tool '${tool}' with this input.`);
    return recordings.splice(index, 1)[0]!.output;
  }, signal);
  return { ...result, passed: result.record.result !== undefined && matchesTriggerCaseResult(saved.expect, { ...result.record.result, state: result.state }) };
}

export function checkContext(id: string, now: string, input: { args?: Json; state?: Json; event?: TriggerCheckContext["event"] } = {}): CheckContext {
  return { trigger: { id, fires: 0 }, now, args: input.args ?? null, state: input.state ?? null, ...(input.event ? { event: input.event } : {}) };
}
