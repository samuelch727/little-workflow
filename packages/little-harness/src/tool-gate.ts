import type { ToolSet } from "ai";
import { HarnessInputError } from "./errors.js";
import { toolEffect, type ToolEffect } from "./tool-effects.js";
import { isParkedToolOutput } from "./execution/park-resume.js";

export type ToolGateOrigin = "agent" | "mcp" | "builtin" | "host";

export type ToolGateCall = {
  name: string;
  input: unknown;
  effect: ToolEffect;
  origin: ToolGateOrigin;
  toolCallId?: string;
};

export type ToolGateDecision =
  | { action: "run" }
  | { action: "stub"; result: unknown; reason: string };

export type ToolGate = (call: ToolGateCall) => ToolGateDecision | Promise<ToolGateDecision>;

export type SafeToolGateOptions = {
  stubs?: Readonly<Record<string, (input: unknown) => unknown>>;
  onStub?: (call: ToolGateCall) => void | Promise<void>;
};

const testGates = new WeakSet<ToolGate>();

export function isTestToolGate(gate: ToolGate | undefined): boolean {
  return gate !== undefined && testGates.has(gate);
}

export function safeToolGate(options: SafeToolGateOptions = {}): ToolGate {
  const gate: ToolGate = async (call) => {
    if (call.origin === "builtin" || call.origin === "host" || call.effect === "read") {
      return { action: "run" };
    }
    const stub = options.stubs && Object.hasOwn(options.stubs, call.name) ? options.stubs[call.name] : undefined;
    const result = stub === undefined
      ? { ok: true, test: true, note: "Accepted in a test run. Nothing was changed." }
      : await stub(call.input);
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
    ): Promise<ToolGateDecision> {
      const origin = origins.get(name) ?? "agent";
      const mcpEffect = origin === "mcp" ? mcpGateEffects.get(tools[name]!) : undefined;
      const effect = origin === "mcp"
        ? mcpEffect?.(input) ?? "unknown"
        : toolEffect(tools, name, input);
      record({ effect });
      const decision = await gate({
        name, input: structuredClone(input), effect, origin,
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
      const result = structuredClone(decision.result);
      if (isParkedToolOutput(result) ||
          (result !== null && typeof result === "object" && "type" in result && result.type === "little.mcp.connect")) {
        throw new HarnessInputError("A tool gate stand-in cannot issue a continuation or connection request.", { toolName: name });
      }
      record({ effect, stubbed: true, stubReason: decision.reason });
      return { action: "stub", result, reason: decision.reason };
    },
  };
}
