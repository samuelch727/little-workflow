import type { ToolSet } from "ai";

export type McpToolMetadata = {
  readonly server: string;
  readonly tool: string;
  readonly auth: "none" | "agent" | "user";
};

const metadataForTool = new WeakMap<ToolSet[string], (input: unknown) => McpToolMetadata | undefined>();

export function registerMcpToolMetadata(tool: ToolSet[string], get: (input: unknown) => McpToolMetadata | undefined): void {
  metadataForTool.set(tool, get);
}

export function mcpToolMetadata(tools: ToolSet, name: string, input: unknown): McpToolMetadata | undefined {
  const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
  return tool === undefined ? undefined : metadataForTool.get(tool)?.(input);
}

/** A durable replay can return the tool's prior result without running its connect callback. */
export function mcpConnectThisStep(tools: ToolSet, steps: readonly unknown[]): boolean {
  const step = steps.at(-1) as { toolResults?: readonly { toolName: string; input?: unknown; output?: unknown }[] } | undefined;
  return step?.toolResults?.some(({ toolName, input, output }) => {
    if (!isMcpConnectTool(tools, toolName, input) || output === null || typeof output !== "object") return false;
    return (output as { type?: unknown }).type === "little.mcp.connect";
  }) ?? false;
}

const connectTools = new WeakSet<ToolSet[string]>();
const connectCalls = new WeakMap<ToolSet[string], (input: unknown) => boolean>();

export function registerMcpConnectTool(tool: ToolSet[string], isConnect?: (input: unknown) => boolean): void {
  if (isConnect === undefined) connectTools.add(tool);
  else connectCalls.set(tool, isConnect);
}

function isMcpConnectTool(tools: ToolSet, name: string, input: unknown): boolean {
  const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
  return tool !== undefined && (connectTools.has(tool) || connectCalls.get(tool)?.(input) === true);
}
