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
  const step = steps.at(-1) as { toolResults?: readonly { toolName: string; output?: unknown }[] } | undefined;
  return step?.toolResults?.some(({ toolName, output }) => {
    if (!Object.hasOwn(tools, toolName) || !connectTools.has(tools[toolName]!) || output === null || typeof output !== "object") return false;
    return (output as { type?: unknown }).type === "little.mcp.connect";
  }) ?? false;
}

const connectTools = new WeakSet<ToolSet[string]>();

/** A tool of the MCP gateway. Only such a tool can ask the user to connect a server, and no server's answer looks like that. */
export function registerMcpConnectTool(tool: ToolSet[string]): void {
  connectTools.add(tool);
}
