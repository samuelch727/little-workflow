import type { ToolSet } from "ai";
import { HarnessInputError } from "./errors.js";
import { toolEffect, toolMock, type ToolEffect, type ToolMock } from "./tool-effects.js";
import { isParkedToolOutput } from "./execution/park-resume.js";
import { isToolContent, unstoredToolContent } from "./tool-content.js";

export type ToolGateOrigin = "agent" | "mcp" | "builtin" | "host";

export type ToolGateCall = {
  name: string;
  input: unknown;
  effect: ToolEffect;
  origin: ToolGateOrigin;
  toolCallId?: string;
  mock?: ToolMock;
};

export type ToolGateDecision =
  | { action: "run" }
  | { action: "stub"; result: unknown; reason: string };

export type ToolGate = (call: ToolGateCall) => ToolGateDecision | Promise<ToolGateDecision>;

export type SafeToolGateOptions = {
  stubs?: Readonly<Record<string, (input: unknown) => unknown>>;
  world?: Record<string, unknown>;
  onStub?: (call: ToolGateCall) => void | Promise<void>;
};

const testGates = new WeakSet<ToolGate>();

export function isTestToolGate(gate: ToolGate | undefined): boolean {
  return gate !== undefined && testGates.has(gate);
}

export function safeToolGate(options: SafeToolGateOptions = {}): ToolGate {
  const world = options.world ?? {};
  const gate: ToolGate = async (call) => {
    if (call.origin === "builtin" || call.origin === "host" || call.effect === "read") {
      return { action: "run" };
    }
    const stub = options.stubs && Object.hasOwn(options.stubs, call.name) ? options.stubs[call.name] : undefined;
    let result: unknown;
    if (stub !== undefined) {
      result = await stub(call.input);
    } else if (call.origin === "agent" && call.mock !== undefined) {
      result = await call.mock(call.input, { world, ...(call.toolCallId === undefined ? {} : { toolCallId: call.toolCallId }) });
    } else {
      result = { ok: true, test: true, note: "Accepted in a test run. Nothing was changed." };
    }
    await options.onStub?.(call);
    return { action: "stub", result, reason: call.effect };
  };
  testGates.add(gate);
  return gate;
}

export type ToolGateTrace = { effect: ToolEffect; stubbed?: true; stubReason?: string };

// Use registration on the actual gateway tool, separate from its descriptive effect metadata.
// This also lets the gateway validate the target before the gate can supply an output for it.
const mcpGateEffects = new WeakMap<ToolSet[string], (input: unknown) => ToolEffect>();

export function registerMcpGateEffect(tool: ToolSet[string], resolve: (input: unknown) => ToolEffect): void {
  mcpGateEffects.set(tool, resolve);
}

/** What a guarded turn counts this call as. A server's own mark counts only where the developer trusts it. */
export function mcpGateEffect(tool: ToolSet[string], input: unknown): ToolEffect | undefined {
  return mcpGateEffects.get(tool)?.(input);
}

export type TurnToolGate = ReturnType<typeof createTurnToolGate>;

export function createTurnToolGate(gate: ToolGate, origins: ReadonlyMap<string, ToolGateOrigin>) {
  const calls = new Map<string, ToolGateTrace>();
  return {
    trace: (id: string) => calls.get(id),
    async decide(
      tools: ToolSet,
      name: string,
      input: unknown,
      id: string | undefined,
      checkCurrent: () => Promise<void>,
      record: (trace: ToolGateTrace) => void = (trace) => { if (id !== undefined) calls.set(id, trace); },
    ): Promise<ToolGateDecision | { action: "stub"; result: unknown; reason: string; content: true }> {
      const origin = origins.get(name) ?? "agent";
      const mcpEffect = origin === "mcp" ? mcpGateEffects.get(tools[name]!) : undefined;
      const effect = origin === "mcp"
        ? mcpEffect?.(input) ?? "unknown"
        : toolEffect(tools, name, input);
      const mock = origin === "agent" && Object.hasOwn(tools, name) ? toolMock(tools[name]) : undefined;
      record({ effect });
      const decision = await gate({
        name, input: structuredClone(input), effect, origin,
        ...(mock === undefined ? {} : { mock }),
        ...(id === undefined ? {} : { toolCallId: id }),
      });
      await checkCurrent();
      mcpEffect?.(input);
      if (decision?.action === "run") return { action: "run" };
      if (decision?.action !== "stub" || typeof decision.reason !== "string" || !Object.hasOwn(decision, "result")) {
        throw new HarnessInputError("Invalid tool gate decision.", { toolName: name });
      }
      if (tools[name]?.type === "provider") {
        throw new HarnessInputError("toolGate cannot stand in for a provider-defined tool.", { toolName: name });
      }
      // A stand-in's files are never kept, and its bytes go no further: the model gets the fixed line.
      const stand = decision.result;
      const content = isToolContent(stand);
      const result = isToolContent(stand) ? unstoredToolContent(stand) : structuredClone(stand);
      if (isParkedToolOutput(result) ||
          (result !== null && typeof result === "object" && "type" in result && result.type === "little.mcp.connect")) {
        throw new HarnessInputError("A tool gate stand-in cannot issue a continuation or connection request.", { toolName: name });
      }
      record({ effect, stubbed: true, stubReason: decision.reason });
      return { action: "stub", result, reason: decision.reason, ...(content ? { content } : {}) };
    },
  };
}
