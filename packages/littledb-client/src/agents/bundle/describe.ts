/**
 * What an agent's code says about itself once it is loaded: its tools, servers, machine and timers. A
 * deploy reads it in Node, and LittleDB reads it from a build of its own in an isolate, so this file
 * uses neither the disk nor packages of its own.
 */
import type { HarnessMcpConfig, HarnessWorkflow } from "@little-stack/harness";
import type { ToolSet } from "ai";
import type { ShapeSides } from "../../contract.js";
import { declaredShapes, type HarnessShapeSource, type WorkflowSchemas } from "../../output-shape.js";
import {
  manifestMcpDiagnostic, parseManifestMcp, parseNetworkSpec, parseSandboxSpec,
  type AgentManifest, type JsonSchema, type ManifestMcpServer, type ManifestTool, type ScheduleSpec,
} from "../protocol.js";

/** The default export of a built agent, from {@link agentEntry}. */
export type AgentDefinition = {
  harness: { config?: HarnessShapeSource["config"] & { tools?: Record<string, unknown>; mcp?: HarnessMcpConfig; workflows?: readonly HarnessWorkflow[]; triggers?: { approval: "auto" | "ask" } } };
  tools: Record<string, unknown>;
  workflows: readonly HarnessWorkflow[];
  schedules: Readonly<Record<string, unknown>>;
  managed?: unknown;
  sandbox?: unknown;
  network?: unknown;
};

/** The packages that the agent runs with. */
export type AgentPackages = {
  readonly asSchema: typeof import("ai").asSchema;
  readonly toolEffect: typeof import("@little-stack/harness").toolEffect | undefined;
  readonly workflow: () => Promise<WorkflowSchemas>;
};

export type AgentDescription = Pick<AgentManifest, "tools" | "mcp" | "shapes" | "managed" | "managedKnowledge" | "sandbox" | "network" | "triggerApproval">;

export async function describeAgent(agent: AgentDefinition, packages: AgentPackages, warnings: string[]): Promise<AgentDescription> {
  const config = agent.harness?.config;
  if (config === undefined) throw new Error("agent.ts must default-export createHarness(...).");
  const managed = agent.managed as { bootstrap?: unknown; resolveOnly?: unknown; knowledge?: unknown } | null | undefined;
  if (managed !== undefined) {
    const bootstrap = managed?.bootstrap;
    if (bootstrap === null || typeof bootstrap !== "object" || Array.isArray(bootstrap)) {
      throw new Error("agent.ts's `managed` export must be { bootstrap: { ... } }: the settings LittleDB starts from.");
    }
  }
  const sandbox = declaration("sandbox", agent.sandbox, parseSandboxSpec);
  const network = declaration("network", agent.network, parseNetworkSpec);
  const mcp = describeMcp(config.mcp, warnings);
  const harness = await declaredShapes({ config });
  const workflowShapes: Record<string, ShapeSides> = Object.create(null);
  for (const workflow of [...(config.workflows ?? []), ...agent.workflows]) {
    if (workflow.shapeDefinition === undefined) continue;
    try {
      const sides = (await declaredShapes(workflow.shapeDefinition, packages.workflow)).workflow;
      if (sides !== undefined) workflowShapes[workflow.id] = sides;
    } catch {
      warnings.push(`Could not read ${workflow.id}'s input and output shapes.`);
    }
  }
  const shapes = {
    ...(Object.keys(harness).length === 0 ? {} : { harness }),
    ...(Object.keys(workflowShapes).length === 0 ? {} : { workflows: workflowShapes }),
  };
  const all = { ...agent.tools, ...(config.tools ?? {}) };
  const tools: ManifestTool[] = [];
  for (const [name, value] of Object.entries(all)) {
    const tool = value as { description?: string; inputSchema?: unknown; execute?: unknown };
    let inputSchema: JsonSchema | undefined;
    try {
      inputSchema = tool.inputSchema === undefined ? undefined : ((await packages.asSchema(tool.inputSchema as never).jsonSchema) as JsonSchema);
    } catch {
      warnings.push(`Could not read ${name}'s input schema.`);
    }
    const effect = packages.toolEffect?.(all as ToolSet, name);
    tools.push({
      name,
      kind: typeof tool.execute === "function" ? "server" : "client",
      ...(tool.description === undefined ? {} : { description: tool.description }),
      ...(inputSchema === undefined ? {} : { inputSchema }),
      ...(effect === "read" || effect === "write" ? { effect } : {}),
    });
  }
  const triggerApproval = config.triggers?.approval;
  return {
    tools,
    ...(managed === undefined ? {} : { managed: true }),
    ...(managed?.resolveOnly === true && managed.knowledge === true ? { managedKnowledge: true } : {}),
    ...(sandbox === undefined ? {} : { sandbox }),
    ...(network === undefined ? {} : { network }),
    ...(triggerApproval === undefined ? {} : { triggerApproval }),
    ...(mcp === undefined ? {} : { mcp }),
    ...(Object.keys(shapes).length === 0 ? {} : { shapes }),
  };
}

/** One of `agent.ts`'s exports, checked and in manifest form. */
export function declaration<T>(name: "sandbox" | "network", value: unknown, parse: (value: unknown) => T): T | undefined {
  if (value === undefined) return undefined;
  try {
    return parse(value);
  } catch (error) {
    throw new Error(`agent.ts's \`${name}\` export: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The timer in `schedules/<id>`, checked. */
export function scheduleSpec(
  id: string, value: unknown, { isHarnessSchedule, defineSchedule }: Pick<typeof import("@little-stack/harness/internals"), "isHarnessSchedule"> & Pick<typeof import("@little-stack/harness"), "defineSchedule">,
): ScheduleSpec {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw new Error("Schedule file names must be 1-64 letters, digits, '-' or '_', starting with a letter or digit.");
  if (!isHarnessSchedule(value)) throw new Error("A schedule file must default-export defineSchedule({ ... }).");
  // Check again in case a module modified the object after defineSchedule returned it.
  const schedule = defineSchedule(value);
  if (schedule.session.length > 200 || schedule.session.includes("\0")) throw new Error("A schedule's session must be 1-200 characters without NUL.");
  if (typeof schedule.catchUp !== "boolean") throw new Error("A schedule's catchUp must be true or false.");
  if (schedule.description !== undefined && typeof schedule.description !== "string") throw new Error("A schedule's description must be text.");
  if (schedule.type !== undefined) throw new Error("Input Type schedules aren't supported on managed agents yet.");
  return { id, cron: schedule.cron, timezone: schedule.timezone, session: schedule.session, catchUp: schedule.catchUp, kind: "prompt", ...(schedule.description === undefined ? {} : { description: schedule.description }) };
}

function describeMcp(config: HarnessMcpConfig | undefined, warnings: string[]): readonly ManifestMcpServer[] | undefined {
  if (config === undefined) return undefined;
  try {
    const servers = config.servers.flatMap((server) => {
      const transport = server.transport;
      if (transport.type === "stdio") {
        warnings.push("stdio MCP servers do not run in a managed agent.");
        return [];
      }
      const auth = server.auth;
      const manifestAuth: ManifestMcpServer["auth"] = auth === undefined ? { mode: "none" }
        : "user" in auth ? { mode: "user", ...(auth.scopes === undefined ? {} : { scopes: auth.scopes }) }
        : "param" in auth ? ("bearer" in auth.param
          ? { mode: "param", header: "authorization", scheme: "bearer", name: auth.param.bearer }
          : { mode: "param", header: auth.param.header, name: auth.param.name })
        : "bearer" in auth.agent ? { mode: "agent", header: "authorization", scheme: "bearer", secret: auth.agent.bearer }
        : { mode: "agent", header: auth.agent.header, secret: auth.agent.secret };
      return [{ id: server.id, description: server.description, transport: transport.type, url: transport.url, auth: manifestAuth, tools: server.tools }];
    });
    return parseManifestMcp(servers);
  } catch (error) {
    const diagnostic = manifestMcpDiagnostic(error);
    if (diagnostic !== undefined) throw new Error(`agent.ts's \`mcp\` config: ${diagnostic}`);
    throw new Error("agent.ts's `mcp` config must declare valid MCP servers, HTTP or SSE URLs, and sign-in modes.");
  }
}
