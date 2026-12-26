import type { InferToolInput, Tool, ToolSet } from "ai";
import { HarnessInputError } from "./errors.js";

export type ToolEffect = "read" | "write" | "unknown";
export type ToolMockContext = { world: Record<string, unknown>; toolCallId?: string };
export type ToolMock<Input = unknown> = (input: Input, test: ToolMockContext) => unknown | Promise<unknown>;

export const ONCE = Symbol.for("little-harness.once");
const EFFECT = Symbol.for("little-harness.tool-effect");
const MOCK = Symbol.for("little-harness.tool-mock");
const REPEATABLE = Symbol.for("little-harness.repeatable");
type EffectMark = Exclude<ToolEffect, "unknown"> | ((input: unknown) => ToolEffect);

/** Returns a copy with descriptive effect metadata. The mark grants no permission to execute. */
export function withEffect<T extends Tool<any, any>>(tool: T, effect: "read" | "write"): T {
  if (effect === "read" && Object.hasOwn(tool, ONCE)) {
    throw new HarnessInputError("A tool marked with once() cannot have a read effect.");
  }
  return { ...tool, [EFFECT]: effect };
}

/** Supply a stand-in for a gate without changing the tool's effect or execution. */
export function withMock<T extends Tool<any, any>>(tool: T, mock: ToolMock<InferToolInput<T>>): T {
  if (tool.type === "provider") {
    throw new HarnessInputError("withMock() cannot supply a stand-in for a provider-defined tool.");
  }
  return { ...tool, [MOCK]: mock };
}

export function toolMock(tool: ToolSet[string] | undefined): ToolMock | undefined {
  return tool !== undefined && Object.hasOwn(tool, MOCK) ? (tool as { [MOCK]?: ToolMock })[MOCK] : undefined;
}

/**
 * Returns a copy of a tool that can be called again with the same `invocationId` without doing its
 * work twice, for example because it passes the id on as an idempotency key. When a turn was cut
 * off while the tool ran, `continueTurn` runs such a call again. Any other tool that isn't marked
 * `read` is left alone, and the model is told that the outcome is unknown.
 */
export function repeatable<T extends Tool<any, any>>(tool: T): T {
  return { ...tool, [REPEATABLE]: true };
}

export function isRepeatable(tools: ToolSet, name: string): boolean {
  return Object.hasOwn(tools, name) && Object.hasOwn(tools[name]!, REPEATABLE);
}

/** Internal: mark a dispatcher whose effect depends on the target of the call. */
export function withToolEffectResolver<T extends Tool<any, any>>(tool: T, resolve: (input: unknown) => ToolEffect): T {
  return { ...tool, [EFFECT]: resolve };
}

/** Returns the declared effect, defaulting to unknown for missing or unmarked tools. */
export function toolEffect(tools: ToolSet, name: string, input?: unknown): ToolEffect {
  const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
  if (tool === undefined) return "unknown";
  if (Object.hasOwn(tool, ONCE)) return "write";
  const mark = effectMark(tool);
  if (typeof mark === "function") return mark(input);
  return mark === "read" || mark === "write" ? mark : "unknown";
}

export function assertOnceEffect(tool: Tool<any, any>): void {
  if (effectMark(tool) === "read") {
    throw new HarnessInputError("A tool marked with once() cannot have a read effect.");
  }
}

function effectMark(tool: object): EffectMark | undefined {
  return Object.hasOwn(tool, EFFECT) ? (tool as { [EFFECT]?: EffectMark })[EFFECT] : undefined;
}
