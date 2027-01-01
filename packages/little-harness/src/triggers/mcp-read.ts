import { randomUUID } from "node:crypto";
import { asSchema } from "ai";
import { z } from "zod";
import type { Json } from "../json-value.js";
import { aliasedServers, DEFAULT_CALL_TOOL_NAME, resolveHarnessMcpGateway, type HarnessMcpConfig, type ResolveHarnessMcpGatewayOptions } from "../mcp.js";
import { mcpGateEffect } from "../tool-gate.js";

/** `message` is for the owner of the check. It holds no credential. */
export type TriggerMcpRead =
  | { status: "ok"; value: Json }
  | { status: "refused" }
  | { status: "failed"; message?: string };

export type TriggerMcpReadOptions = Pick<ResolveHarnessMcpGatewayOptions, "createClient" | "paramsContext"> & {
  readonly turn: NonNullable<ResolveHarnessMcpGatewayOptions["turn"]>;
  /** Runs before the server is asked to call the tool. It throws when the check may not go on. */
  readonly beforeCall?: () => Promise<void>;
};

/** The servers that a tool with this name can belong to. The name is the one the model sees. */
export function triggerMcpServers(config: HarnessMcpConfig | undefined, name: string, input: Json): HarnessMcpConfig["servers"] {
  if (config === undefined) return [];
  const { servers, gateway } = config;
  if (gateway?.callToolName !== false && name === (gateway?.callToolName ?? DEFAULT_CALL_TOOL_NAME)) {
    const id = input !== null && typeof input === "object" && !Array.isArray(input) ? input.server : undefined;
    return servers.filter(server => server.id === id);
  }
  const aliases = gateway?.aliases;
  if (!aliases) return [];
  const prefixes = typeof aliases.prefix === "object" ? aliases.prefix : {};
  const hasAlias = aliasedServers(config);
  return servers.filter(({ id }) => hasAlias(id) && name.startsWith(`${Object.hasOwn(prefixes, id) ? prefixes[id] : id}_`));
}

/**
 * Calls one MCP tool for a trigger's check. It connects only to the server of that tool, and calls only what the
 * developer counts as a read: `tools.effects`, or the server's own mark where `trustToolAnnotations` is set.
 */
export async function readTriggerMcpTool(
  config: HarnessMcpConfig | undefined, name: string, input: Json, options: TriggerMcpReadOptions,
): Promise<TriggerMcpRead> {
  const servers = triggerMcpServers(config, name, input);
  if (config === undefined || servers.length === 0) return { status: "refused" };
  const { beforeCall, turn, ...connection } = options;
  let unavailable: string | undefined;
  // One server, asked as it is now: a check says at once that it can't be reached.
  const { listTools: _listTools, ...asked } = config;
  const gateway = await resolveHarnessMcpGateway({ ...asked, servers }, {
    ...connection, turn, onUnavailable: ({ server, reason }) => { unavailable = `MCP server ${server} is unavailable. ${reason}`; },
  });
  try {
    const tool = Object.hasOwn(gateway.tools, name) ? gateway.tools[name] : undefined;
    let effect;
    // A dispatcher throws for a server or a tool that it doesn't have.
    try { effect = tool && mcpGateEffect(tool, input); } catch { /* Not a tool of this server. */ }
    if (!tool?.execute || effect === undefined) return unavailable === undefined ? { status: "refused" } : { status: "failed", message: unavailable };
    if (effect !== "read") return { status: "refused" };
    const parsed = await asSchema(tool.inputSchema).validate?.(input);
    if (parsed?.success === false) return { status: "failed" };
    await beforeCall?.();
    const value = z.json().parse(await tool.execute(parsed?.value ?? input, {
      toolCallId: randomUUID(), messages: [], context: {}, ...(turn.signal === undefined ? {} : { abortSignal: turn.signal }),
    })) as Json;
    const failed = z.object({ isError: z.literal(true), content: z.array(z.object({ text: z.string().optional() })).catch([]) }).safeParse(value);
    if (!failed.success) return { status: "ok", value };
    const text = failed.data.content.map(part => part.text ?? "").join(" ").trim().slice(0, 300);
    return { status: "failed", message: `MCP tool ${name} answered with an error${text ? `: ${text}` : "."}` };
  } finally {
    await gateway.close().catch(() => {});
  }
}
