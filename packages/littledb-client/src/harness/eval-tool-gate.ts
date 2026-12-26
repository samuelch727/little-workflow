import { safeToolGate, type ToolGate, type ToolGateCall } from "@little-stack/harness";
import { isRecord } from "../util.js";
import { registerEvalToolStubReport, type EvalRun } from "../worker.js";
import type { HarnessEventLike } from "./tracer.js";

function unmarkedToolName({ name, origin, input }: ToolGateCall): string {
  if (origin === "mcp" && name === "mcp_call_tool" && input !== null && typeof input === "object" &&
      "server" in input && typeof input.server === "string" && "tool" in input && typeof input.tool === "string") {
    return `${input.server}/${input.tool}`;
  }
  return name;
}

type SafeEvalTools = { toolGate: ToolGate; world: Record<string, unknown>; observe: (event: HarnessEventLike) => void };
const toolsByRun = new WeakMap<AbortSignal, SafeEvalTools>();

export function safeEvalTools(run: EvalRun): SafeEvalTools {
  const existing = toolsByRun.get(run.signal);
  if (existing !== undefined) return existing;

  let stubbedToolCalls = 0;
  const unmarkedTools = new Set<string>();
  const pendingMcp = new Map<string, string[]>();
  const observedMcp = new Set<string>();
  const world: Record<string, unknown> = {};
  const tools = {
    world,
    toolGate: safeToolGate({ world, onStub(call) {
      stubbedToolCalls++;
      if (call.effect !== "unknown") return;
      const name = unmarkedToolName(call);
      if (call.origin === "mcp" && call.toolCallId !== undefined) {
        // Calls from different turns may reuse a model call ID. Count each occurrence.
        const key = JSON.stringify([call.name, call.toolCallId]);
        const pending = pendingMcp.get(key) ?? [];
        pending.push(name);
        pendingMcp.set(key, pending);
      } else {
        unmarkedTools.add(name);
      }
    } }),
    observe(event: HarnessEventLike) {
      const meta = event.metadata;
      if (meta?.stubbed !== true || meta.effect !== "unknown" || typeof meta.toolCallId !== "string" || typeof meta.toolName !== "string") return;
      const mcp = meta.mcp;
      if (!isRecord(mcp) || typeof mcp.server !== "string" || typeof mcp.tool !== "string") return;
      const key = JSON.stringify([meta.toolName, meta.toolCallId]);
      const observedKey = JSON.stringify([event.sessionId, event.turnId, key]);
      const pending = pendingMcp.get(key);
      if (pending === undefined || observedMcp.has(observedKey)) return;
      observedMcp.add(observedKey);
      pending.shift();
      if (pending.length === 0) pendingMcp.delete(key);
      unmarkedTools.add(`${mcp.server}/${mcp.tool}`);
    },
  };
  toolsByRun.set(run.signal, tools);
  registerEvalToolStubReport(run, () => ({
    stubbedToolCalls,
    unmarkedTools: [...new Set([...unmarkedTools, ...Array.from(pendingMcp.values()).flat()])].sort(),
  }));
  return tools;
}

/** Return the run's shared Harness gate for safe claims and undefined for live claims. */
export function evalToolGate(run: EvalRun): ToolGate | undefined {
  return run.tools === "safe" ? safeEvalTools(run).toolGate : undefined;
}

/** The local object shared by this safe run's tool mocks. Live runs have no test world. */
export function evalToolWorld(run: EvalRun): Record<string, unknown> | undefined {
  return run.tools === "safe" ? safeEvalTools(run).world : undefined;
}
