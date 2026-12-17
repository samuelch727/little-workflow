import type { Tool, ToolSet } from "ai";
import { HarnessInputError } from "./errors.js";

export type ToolEffect = "read" | "write" | "unknown";

export const ONCE = Symbol.for("little-harness.once");
const EFFECT = Symbol.for("little-harness.tool-effect");
type EffectMark = Exclude<ToolEffect, "unknown"> | ((input: unknown) => ToolEffect);

/** Returns a copy with descriptive effect metadata. The mark grants no permission to execute. */
export function withEffect<T extends Tool<any, any>>(tool: T, effect: "read" | "write"): T {
  if (effect === "read" && Object.hasOwn(tool, ONCE)) {
    throw new HarnessInputError("A tool marked with once() cannot have a read effect.");
  }
  return { ...tool, [EFFECT]: effect };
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
