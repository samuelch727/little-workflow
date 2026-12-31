import { createMCPClient, type MCPClient, type MCPClientConfig } from "@ai-sdk/mcp";
import { Experimental_StdioMCPTransport } from "@ai-sdk/mcp/mcp-stdio";
import { asSchema, jsonSchema, tool, type FlexibleSchema, type ToolSet } from "ai";
import { createHash } from "node:crypto";
import { z } from "zod";
import { HarnessInputError } from "./errors.js";
import { canonicalJson } from "./events/durability.js";
import { mcpConnectToolName, mcpEndpoint, validateMcpAuthConfig } from "./mcp-config.js";
import { resolveMcpParamAuth } from "./mcp-param-auth.js";
import {
  MCP_DECLARED_TOO_SHORT,
  mcpDisplayText,
  mcpHttpStatus,
  mcpKnownCredentials,
  mcpRedactor,
  mcpServerError,
  mcpTransportError,
  mcpWireNotes,
  type McpNotSearched,
  type McpRedactor,
  type McpWireNotes,
} from "./mcp-privacy.js";
import { registerMcpConnectTool, registerMcpToolMetadata, type McpToolMetadata } from "./mcp-tool-metadata.js";
import { withEffect, withToolEffectResolver, type ToolEffect } from "./tool-effects.js";
import { registerMcpGateEffect } from "./tool-gate.js";
import type { HarnessToolExecutionContext, SkillInput } from "./types.js";

const DEFAULT_LIST_TOOL_NAME = "mcp_list_tools";
export const DEFAULT_CALL_TOOL_NAME = "mcp_call_tool";
const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const SERVER_ID = /^[A-Za-z0-9_-]+$/;
const RESERVED_TOOL_NAMES = new Set(["bash", "__proto__", "constructor", "prototype"]);
const AI_SDK_SCHEMA_SYMBOL = Symbol.for("vercel.ai.schema");
const textEncoder = new TextEncoder();

export type HarnessMcpConfig = {
  readonly servers: readonly HarnessMcpServerConfig[];
  readonly gateway?: HarnessMcpGatewayConfig;
  readonly auth?: HarnessMcpAuthResolver;
};

export type HarnessMcpAuthConfig =
  | { readonly agent: { readonly bearer: string } }
  | { readonly agent: { readonly header: string; readonly secret: string } }
  | { readonly param: { readonly bearer: string } }
  | { readonly param: { readonly header: string; readonly name: string } }
  | { readonly user: "oauth"; readonly scopes?: readonly string[] };

export type HarnessMcpAuthRequest = {
  readonly server: { readonly id: string; readonly url: string; readonly auth: HarnessMcpAuthConfig };
  readonly session: string;
  readonly turnId: string;
  readonly extraBody: unknown;
  readonly signal?: AbortSignal;
};

export type HarnessMcpAuthResult =
  | { readonly status: "ready"; readonly headers?: Readonly<Record<string, string>>; readonly fetch?: typeof fetch }
  | {
    readonly status: "connect";
    /** `ref` is the app's own name for this connection. It goes back to the app with the request to connect. */
    readonly connect?: { readonly title?: string; readonly host?: string; readonly ref?: string };
  }
  | { readonly status: "unavailable"; readonly reason: string };

export type HarnessMcpAuthResolver =
  (request: HarnessMcpAuthRequest) => HarnessMcpAuthResult | Promise<HarnessMcpAuthResult>;

export type HarnessMcpGatewayConfig = {
  readonly listToolName?: string | false;
  readonly callToolName?: string | false;
  readonly aliases?: false | {
    readonly prefix?: "server_id" | Readonly<Record<string, string>>;
  };
};

export type HarnessMcpServerConfig = {
  readonly id: string;
  readonly description: string;
  readonly transport: HarnessMcpTransportConfig;
  readonly auth?: HarnessMcpAuthConfig;
  readonly guide?: false | HarnessMcpGuideConfig;
  readonly tools?: HarnessMcpToolPolicy;
  readonly client?: HarnessMcpClientOptions;
};

export type HarnessMcpGuideConfig = {
  readonly name?: string;
  readonly description: string;
  readonly body: string;
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
};

export type HarnessMcpToolPolicy = {
  /** Trust this server's readOnlyHint in guarded turns. Defaults to false. */
  readonly trustToolAnnotations?: boolean;
  /** Explicit effects keyed by the server's original tool names. Override annotations. */
  readonly effects?: Readonly<Record<string, "read" | "write">>;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
  readonly rename?: Readonly<Record<string, string>>;
  readonly schemas?: HarnessMcpToolSchemas;
};

export type HarnessMcpToolSchemas = Readonly<Record<string, HarnessMcpToolSchema>>;

export type HarnessMcpToolSchema = {
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
};

export type HarnessMcpClientOptions = {
  readonly name?: string;
  readonly version?: string;
  readonly capabilities?: unknown;
  readonly onUncaughtError?: (error: unknown) => void;
};

export type HarnessMcpTransportConfig =
  | {
    readonly type: "http";
    readonly url: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly redirect?: "follow" | "error";
    readonly authProvider?: unknown;
    readonly fetch?: typeof fetch;
  }
  | {
    readonly type: "sse";
    readonly url: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly redirect?: "follow" | "error";
    readonly authProvider?: unknown;
    readonly fetch?: typeof fetch;
  }
  | {
    readonly type: "stdio";
    readonly command: string;
    readonly args?: readonly string[];
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly stderr?: "pipe" | "inherit" | "ignore";
  };

export type HarnessMcpCapabilityManifest = {
  readonly gateway?: HarnessMcpGatewayManifest;
  readonly servers: readonly HarnessMcpServerManifest[];
};

export type HarnessMcpGatewayManifest = {
  readonly listToolName?: string;
  readonly callToolName?: string;
};

export type HarnessMcpServerManifest = {
  readonly id: string;
  readonly description: string;
  readonly transport: HarnessMcpTransportManifest;
  readonly state?: "ready" | "connect" | "unavailable";
  readonly guide?: HarnessMcpGuideManifest;
  readonly tools: readonly HarnessMcpToolManifest[];
};

export type HarnessMcpTransportManifest = {
  readonly type: HarnessMcpTransportConfig["type"];
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
};

export type HarnessMcpGuideManifest = {
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly contentHash?: string;
  readonly files?: readonly HarnessMcpGuideFileManifest[];
};

export type HarnessMcpGuideFileManifest = {
  readonly path: string;
  readonly hash: string;
};

export type HarnessMcpToolManifest = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchemaHash?: string;
  readonly outputSchemaHash?: string;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
};

export type ResolvedHarnessMcpGateway = {
  readonly tools: ToolSet;
  readonly skills: readonly SkillInput[];
  readonly manifest: HarnessMcpCapabilityManifest;
  close(): Promise<void>;
};

export type ResolveHarnessMcpGatewayOptions = {
  readonly createClient?: HarnessMcpCreateClient;
  readonly configuredToolNames?: readonly string[];
  readonly turn?: Omit<HarnessMcpAuthRequest, "server">;
  readonly paramsContext?: Pick<HarnessToolExecutionContext, "refreshParams" | "refreshedToolContext"> | undefined;
  readonly onUnavailable?: (details: { server: string; reason: string; header?: string }) => void | Promise<void>;
  readonly onConnect?: (details: Omit<McpConnectResult, "type">) => void | Promise<void>;
  /** A credential wired by hand is too short to search for in the server's answers (plan D17). */
  readonly onCredentialNotSearched?: (details: { server: string } & McpNotSearched) => void | Promise<void>;
};

type ReadyMcpAuth = Extract<HarnessMcpAuthResult, { status: "ready" }>;
type McpConnectResult = { type: "little.mcp.connect"; server: string; title: string; host: string; ref?: string };

type McpClientHandle = Pick<HarnessMcpClient, "close">;

export type HarnessMcpCreateClient = (
  server: HarnessMcpServerConfig,
  index: number,
) => Promise<HarnessMcpClient>;

type HarnessMcpClientToolSchemas = Record<string, {
  inputSchema: FlexibleSchema<unknown>;
  outputSchema?: FlexibleSchema<unknown>;
}>;

export type HarnessMcpClient = {
  tools(options?: { schemas?: HarnessMcpClientToolSchemas }): Promise<Record<string, HarnessMcpDiscoveredTool>>;
  close(): Promise<void>;
};

export type HarnessMcpDiscoveredTool = {
  readonly description?: string;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
  readonly metadata?: unknown;
  readonly execute?: (args: unknown, options: unknown) => Promise<unknown> | unknown;
};

type ResolvedServer = {
  config: HarnessMcpServerConfig;
  tools: Map<string, ResolvedMcpTool>;
  manifest: HarnessMcpServerManifest;
  guide?: HarnessMcpGuideManifest;
  connect?: McpConnectResult;
};

type ResolvedMcpTool = HarnessMcpToolManifest & {
  sourceName: string;
  effect: ToolEffect;
  hasEffectMark: boolean;
  execute?: (args: unknown, options: unknown) => Promise<unknown> | unknown;
};

type ResolvedGatewayNames = {
  readonly listToolName?: string;
  readonly callToolName?: string;
};

export async function resolveHarnessMcpGateway(
  config: HarnessMcpConfig | undefined,
  options: ResolveHarnessMcpGatewayOptions = {},
): Promise<ResolvedHarnessMcpGateway> {
  if (config === undefined) {
    return {
      tools: {},
      skills: [],
      manifest: { servers: [] },
      close: async () => {},
    };
  }

  validateConfig(config, options.configuredToolNames);

  const clients: McpClientHandle[] = [];
  const closeClient = async (handle: McpClientHandle) => {
    const at = clients.indexOf(handle);
    if (at >= 0) clients.splice(at, 1);
    await closeAllBestEffort([handle]);
  };
  const serverManifests: HarnessMcpServerManifest[] = [];
  const createClient = options.createClient ?? createDefaultClient;
  const gatewayNames = resolveGatewayNames(config);

  try {
    // All at once: every server is asked before the model can start.
    const settled = await Promise.allSettled(config.servers.map(async (server, index): Promise<{ resolved: ResolvedServer; report?: () => void | Promise<void> }> => {
      const endpoint = server.transport.type === "stdio" ? undefined : mcpEndpoint(server.transport.url, server.id);
      const transport = transportManifest(server.transport, endpoint);
      const staticRedactor = endpoint === undefined || server.transport.type === "stdio"
        ? undefined : mcpRedactor(mcpKnownCredentials(endpoint, server.transport.headers, undefined).values);
      const description = staticRedactor?.text(mcpDisplayText(server.description)) ?? server.description;
      const manifest = { id: server.id, description, transport, tools: [] };
      const without = (why: { reason: string; header?: string }) => ({
        resolved: { config: server, tools: new Map<string, ResolvedMcpTool>(), manifest: { ...manifest, state: "unavailable" as const } },
        report: () => options.onUnavailable?.({ server: server.id, ...why }),
      });
      let readyAuth: ReadyMcpAuth | undefined;
      if (server.auth !== undefined && endpoint !== undefined && server.transport.type !== "stdio") {
        let auth: HarnessMcpAuthResult;
        if (options.turn === undefined) {
          throw new HarnessInputError("MCP sign-in requires turn context.", { server: server.id });
        }
        if (options.turn.signal?.aborted) throw new DOMException("MCP sign-in was aborted.", "AbortError");
        try {
          auth = "param" in server.auth
            ? resolveMcpParamAuth(server.auth.param, endpoint, server.transport.fetch, options.turn.extraBody, options.paramsContext)
            : await config.auth!({ ...options.turn, server: { id: server.id, url: endpoint.href, auth: server.auth } });
        } catch {
          auth = { status: "unavailable", reason: SIGN_IN_REFUSED };
        }
        // A resolver may throw the signal's reason. Never relay its raw value.
        if (options.turn.signal?.aborted) throw new DOMException("MCP sign-in was aborted.", "AbortError");
        if (auth?.status === "connect") {
          const proposedTitle = auth.connect?.title;
          const title = staticRedactor!.text(mcpDisplayText(typeof proposedTitle === "string" ? proposedTitle : description)).trim() || server.id;
          const host = connectHost(auth.connect?.host, endpoint.host, staticRedactor!);
          const ref = auth.connect?.ref;
          return { resolved: { config: { ...server, description }, tools: new Map(), manifest: { ...manifest, state: "connect" },
            connect: { type: "little.mcp.connect", server: server.id, title, host,
              ...(typeof ref === "string" && ref !== "" && staticRedactor!.text(ref) === ref ? { ref } : {}) } } };
        }
        if (auth?.status !== "ready") {
          const reason = auth?.status === "unavailable" && typeof auth.reason === "string"
            ? staticRedactor!.text(mcpDisplayText(auth.reason)).trim() || SIGN_IN_REFUSED
            : SIGN_IN_REFUSED;
          return without({ reason });
        }
        readyAuth = auth;
      }

      let handle: McpClientHandle | undefined;
      let late = false;
      let discovered: Record<string, HarnessMcpDiscoveredTool>;
      const credentials = endpoint === undefined || server.transport.type === "stdio"
        ? undefined : mcpKnownCredentials(endpoint, server.transport.headers, readyAuth?.headers);
      if (credentials?.declaredTooShort !== undefined) {
        // A declared value too short to search for is refused before anything is sent (D17).
        return without({ reason: MCP_DECLARED_TOO_SHORT, header: credentials.declaredTooShort });
      }
      const reportNotSearched = async () => {
        for (const item of credentials?.notSearched ?? []) {
          await options.onCredentialNotSearched?.({ server: server.id, ...item });
        }
      };
      const redactor = credentials === undefined ? undefined : mcpRedactor(credentials.values);
      const protectErrors = server.transport.type !== "stdio" && (
        readyAuth !== undefined || server.transport.authProvider !== undefined || server.transport.fetch !== undefined
        || Object.keys(server.transport.headers ?? {}).length > 0 || endpoint?.search !== "" || endpoint?.hash !== ""
      );
      const wire = protectErrors ? mcpWireNotes() : undefined;
      const clientConfig = remoteClientConfig(server, readyAuth, endpoint, wire);
      const clientSchemas = clientToolSchemasFor(server);
      try {
        const discover = async () => {
          const client = await createClient(clientConfig, index);
          handle = {
            close: async () => {
              try {
                await client.close();
              } catch (error) {
                throw protectErrors && endpoint !== undefined ? mcpTransportError(server.id, endpoint, "close", mcpHttpStatus(error)) : error;
              }
            },
          };
          if (late) {
            await closeAllBestEffort([handle]);
            throw new McpDiscoverySlow();
          }
          clients.push(handle);
          return await client.tools(clientSchemas === undefined ? undefined : { schemas: clientSchemas });
        };
        // A process that this machine starts may first install something. A remote server only answers.
        discovered = await (endpoint === undefined ? discover() : withinDiscoveryTime(discover(), () => { late = true; }));
      } catch (error) {
        // A stopped turn and a mistake in the configuration still fail. Anything else leaves this server out of
        // the turn, so one server that is down or refuses doesn't stop the others or the answer.
        if (options.turn?.signal?.aborted || error instanceof HarnessInputError || isAbortError(error)) {
          throw protectErrors && endpoint !== undefined && !(error instanceof HarnessInputError)
            ? mcpTransportError(server.id, endpoint, "discovery", mcpHttpStatus(error)) : error;
        }
        const status = mcpHttpStatus(error);
        if (handle !== undefined) {
          const closed = closeClient(handle);
          // One that hangs may not answer a goodbye either.
          if (!late) await closed;
        }
        const reason = readyAuth !== undefined && (status === 401 || status === 403) ? SIGN_IN_REFUSED
          : error instanceof McpDiscoverySlow ? error.message : unreachable(status);
        const out = without({ reason });
        return { ...out, report: async () => { await reportNotSearched(); await out.report(); } };
      }
      const clientHandle = handle!;
      const resolved: ResolvedServer = { config: server, tools: new Map(), manifest };
      const onRefused = readyAuth === undefined ? undefined : async () => {
        if (resolved.manifest.state === "unavailable") return;
        resolved.manifest = { ...manifest, state: "unavailable" };
        serverManifests[index] = resolved.manifest;
        await closeClient(clientHandle);
        await options.onUnavailable?.({ server: server.id, reason: SIGN_IN_REFUSED });
      };
      const tools = await resolveServerTools(
        server, discovered, redactor,
        endpoint === undefined || wire === undefined ? undefined : { endpoint, resolved, onRefused, wire },
      );
      const toolManifests = [...tools.values()].map(toolManifest);
      const safeServer = { ...server, description: redactor?.text(description) ?? description };
      const guideWithoutHash = guideManifestFor(safeServer);
      const guideFiles = guideWithoutHash === undefined
        ? undefined
        : guideFilesFor(safeServer, toolManifests, guideWithoutHash, gatewayNames);
      const guide = guideWithoutHash === undefined
        ? undefined
        : {
          ...guideWithoutHash,
          contentHash: guideFilesContentHash(guideFiles ?? {}),
          files: guideFileManifestsFor(guideFiles ?? {}),
        };
      resolved.config = safeServer;
      resolved.tools = tools;
      resolved.manifest = {
        ...manifest,
        description: safeServer.description,
        ...(readyAuth === undefined ? {} : { state: "ready" }),
        ...(guide === undefined ? {} : { guide }),
        tools: toolManifests,
      };
      if (guide !== undefined) resolved.guide = guide;
      return { resolved, report: reportNotSearched };
    }));
    const failed = settled.find((one) => one.status === "rejected");
    if (failed !== undefined) throw failed.reason;
    const resolvedServers: ResolvedServer[] = [];
    for (const one of settled) {
      if (one.status !== "fulfilled") continue;
      await one.value.report?.();
      resolvedServers.push(one.value.resolved);
    }
    serverManifests.push(...resolvedServers.map((server) => server.manifest));
    const manifest: HarnessMcpCapabilityManifest = {
      gateway: gatewayManifestFor(gatewayNames),
      servers: serverManifests,
    };

    return {
      tools: gatewayTools(config, gatewayNames, resolvedServers, manifest, options.onConnect),
      skills: resolvedServers.flatMap((server) => skillForServer(server, gatewayNames)),
      manifest,
      close: async () => {
        await closeAllOrThrow(clients);
      },
    };
  } catch (error) {
    await closeAllBestEffort(clients);
    throw error;
  }
}

const SIGN_IN_REFUSED = "The MCP server refused the sign-in.";

/** How long a remote server may take to say which tools it has. The other servers and the answer wait for it. */
const DISCOVERY_MS = 30_000;

class McpDiscoverySlow extends Error {
  constructor() {
    super(`The MCP server did not list its tools within ${DISCOVERY_MS / 1000} seconds.`);
  }
}

async function withinDiscoveryTime<T>(work: Promise<T>, onLate: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        onLate();
        reject(new McpDiscoverySlow());
      }, DISCOVERY_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function unreachable(status: number | undefined): string {
  return status === undefined ? "The MCP server could not be reached." : `The MCP server answered HTTP ${status} when asked for its tools.`;
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "AbortError";
}

function connectHost(override: string | undefined, fallback: string, redactor: McpRedactor): string {
  if (typeof override === "string" && /^(?:[A-Za-z0-9.-]+|\[[0-9a-f:.]+\])(?::\d{1,5})?$/i.test(override) && redactor.text(override) === override) {
    try {
      return new URL(`https://${override}`).host;
    } catch {
      // Use the configured endpoint's host when the override is not a host.
    }
  }
  return fallback;
}

function remoteClientConfig(
  server: HarnessMcpServerConfig,
  auth: ReadyMcpAuth | undefined,
  endpoint: URL | undefined,
  wire: McpWireNotes | undefined,
): HarnessMcpServerConfig {
  if (server.transport.type === "stdio" || endpoint === undefined || wire === undefined) return server;
  const client = server.client;
  const onUncaughtError = client?.onUncaughtError;
  const transport = server.transport;
  const fetchImpl = auth?.fetch ?? transport.fetch;
  let refusal: Error | undefined;
  // Every server whose errors are built from scratch gets this wrapper, so a server's own
  // JSON-RPC error is passed on only when it was seen on the wire (D17).
  const watched = wire.wrap((input, init) => (fetchImpl ?? globalThis.fetch)(input, init));
  // Keep HTTP refusal classification when the SDK would read a JSON-RPC error body.
  // Preserve the challenge headers when the native authProvider handles a 401.
  const fetchForTransport: typeof fetch = auth === undefined ? watched : async (input, init) => {
    // The SDK falls back to initialize if server/discover fails. A sign-in refusal is final.
    if (refusal !== undefined) throw refusal;
    const response = await watched(input, init);
    if (response.status !== 401 && response.status !== 403) return response;
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 && transport.authProvider !== undefined) {
      return new Response(null, { status: 401, headers: response.headers });
    }
    refusal = mcpTransportError(server.id, endpoint, "request", response.status);
    throw refusal;
  };
  const headers = auth?.headers === undefined ? transport.headers : {
    ...Object.fromEntries(Object.entries(transport.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value])),
    ...Object.fromEntries(Object.entries(auth.headers).map(([name, value]) => [name.toLowerCase(), value])),
  };
  return {
    ...server,
    transport: {
      ...transport,
      ...(headers === undefined ? {} : { headers }),
      fetch: fetchForTransport,
    },
    ...(auth === undefined && onUncaughtError === undefined ? {} : { client: {
      ...client,
      onUncaughtError: (error: unknown) => {
        const status = mcpHttpStatus(error);
        const safeError = mcpTransportError(server.id, endpoint, "transport", status);
        if (auth !== undefined && (status === 401 || status === 403)) refusal ??= safeError;
        onUncaughtError?.(safeError);
      },
    } }),
  };
}

async function createDefaultClient(server: HarnessMcpServerConfig): Promise<HarnessMcpClient> {
  const clientOptions: MCPClientConfig = {
    transport: transportFor(server.transport),
    ...clientOptionsFor(server.client),
  };
  return createMCPClient(clientOptions) as Promise<MCPClient & HarnessMcpClient>;
}

function clientOptionsFor(options: HarnessMcpClientOptions | undefined): Partial<MCPClientConfig> {
  if (options === undefined) {
    return {};
  }

  const out: Partial<MCPClientConfig> = {};
  if (options.name !== undefined) {
    out.clientName = options.name;
  }
  if (options.version !== undefined) {
    out.version = options.version;
  }
  if (options.capabilities !== undefined) {
    out.capabilities = options.capabilities as NonNullable<MCPClientConfig["capabilities"]>;
  }
  if (options.onUncaughtError !== undefined) {
    out.onUncaughtError = options.onUncaughtError;
  }
  return out;
}

function transportFor(transport: HarnessMcpTransportConfig): MCPClientConfig["transport"] {
  if (transport.type === "stdio") {
    return new Experimental_StdioMCPTransport({
      command: transport.command,
      ...(transport.args === undefined ? {} : { args: [...transport.args] }),
      ...(transport.cwd === undefined ? {} : { cwd: transport.cwd }),
      ...(transport.env === undefined ? {} : { env: { ...transport.env } }),
      ...(transport.stderr === undefined ? {} : { stderr: transport.stderr }),
    });
  }

  return {
    type: transport.type,
    url: transport.url,
    ...(transport.headers === undefined ? {} : { headers: { ...transport.headers } }),
    ...(transport.redirect === undefined ? {} : { redirect: transport.redirect }),
    ...(transport.fetch === undefined ? {} : { fetch: transport.fetch }),
    ...(transport.authProvider === undefined ? {} : { authProvider: transport.authProvider as never }),
  };
}

async function resolveServerTools(
  server: HarnessMcpServerConfig,
  discovered: Record<string, HarnessMcpDiscoveredTool>,
  redactor: McpRedactor | undefined,
  protection: {
    endpoint: URL;
    resolved: ResolvedServer;
    onRefused: (() => Promise<void>) | undefined;
    wire: McpWireNotes;
  } | undefined,
): Promise<Map<string, ResolvedMcpTool>> {
  const include = server.tools?.include === undefined ? undefined : new Set(server.tools.include);
  const exclude = new Set(server.tools?.exclude ?? []);
  const rename = server.tools?.rename ?? {};
  const tools = new Map<string, ResolvedMcpTool>();

  for (const [sourceName, discoveredTool] of Object.entries(discovered)) {
    if (include !== undefined && !include.has(sourceName)) {
      continue;
    }
    if (exclude.has(sourceName)) {
      continue;
    }

    const renamed = ownRecordValue(rename, sourceName);
    const name = renamed ?? usableToolName(sourceName, (taken) => tools.has(taken)
      || (taken !== sourceName && Object.hasOwn(discovered, taken)) || Object.values(rename).includes(taken));
    if (redactor !== undefined && (redactor.text(name) !== name || redactor.text(sourceName) !== sourceName)) continue;
    assertSafeToolName(name, "MCP visible tool name is invalid.");
    if (tools.has(name)) {
      throw new HarnessInputError("MCP tool rename produced a duplicate tool name.", {
        server: server.id,
        tool: name,
      });
    }

    const inputSchema = discoveredTool.inputSchema === undefined
      ? undefined
      : await normalizeMcpSchema(discoveredTool.inputSchema);
    const outputSchema = discoveredTool.outputSchema === undefined
      ? undefined
      : await normalizeMcpSchema(discoveredTool.outputSchema);

    const effectMark = ownRecordValue(server.tools?.effects, sourceName);
    if (effectMark !== undefined && effectMark !== "read" && effectMark !== "write") {
      throw new HarnessInputError('MCP tool effects must be "read" or "write".', { server: server.id, tool: sourceName });
    }
    const execute = discoveredTool.execute;
    tools.set(name, {
      name,
      sourceName,
      effect: effectMark ?? mcpAnnotationEffect(discoveredTool.metadata),
      hasEffectMark: effectMark !== undefined,
      ...(discoveredTool.description === undefined ? {} : { description: redactor?.text(discoveredTool.description) ?? discoveredTool.description }),
      ...(inputSchema === undefined ? {} : { inputSchema: redactor === undefined ? inputSchema : redactor.value(inputSchema) }),
      ...(outputSchema === undefined ? {} : { outputSchema: redactor === undefined ? outputSchema : redactor.value(outputSchema) }),
      ...(execute === undefined ? {} : { execute: protection === undefined ? execute : async (args: unknown, options: unknown) => {
        if (protection.resolved.manifest.state === "unavailable") throw new Error(SIGN_IN_REFUSED);
        try {
          return redactor!.value(await execute(args, options));
        } catch (error) {
          const status = mcpHttpStatus(error);
          if (protection.onRefused !== undefined && (status === 401 || status === 403)) {
            await protection.onRefused();
            throw new Error(SIGN_IN_REFUSED);
          }
          // The server's own JSON-RPC error, written from what the wire showed (D17).
          const note = protection.wire.take(error);
          if (note !== undefined) throw mcpServerError(server.id, protection.endpoint, note, redactor!);
          throw mcpTransportError(server.id, protection.endpoint, "tool call", status);
        }
      } }),
    });
  }

  return tools;
}

function mcpAnnotationEffect(metadata: unknown): ToolEffect {
  // @ai-sdk/mcp exposes tools/list annotations on the AI SDK tool's metadata.
  const annotations = (metadata as { annotations?: { readOnlyHint?: unknown; destructiveHint?: unknown } } | undefined)?.annotations;
  if (annotations?.destructiveHint === true || annotations?.readOnlyHint === false) return "write";
  return annotations?.readOnlyHint === true ? "read" : "unknown";
}

function clientToolSchemasFor(server: HarnessMcpServerConfig): HarnessMcpClientToolSchemas | undefined {
  const configuredSchemas = server.tools?.schemas;
  if (configuredSchemas === undefined) {
    return undefined;
  }

  const schemas = Object.create(null) as HarnessMcpClientToolSchemas;
  for (const [toolName, schema] of Object.entries(configuredSchemas)) {
    const inputSchema = configuredSchemaProperty(schema, "inputSchema", server.id, toolName);
    const outputSchema = configuredSchemaProperty(schema, "outputSchema", server.id, toolName);
    schemas[toolName] = {
      inputSchema: clientSchemaFor(inputSchema),
      ...(outputSchema === undefined ? {} : { outputSchema: clientSchemaFor(outputSchema) }),
    };
  }
  return schemas;
}

function configuredSchemaProperty(
  schema: HarnessMcpToolSchema,
  property: "inputSchema" | "outputSchema",
  serverId: string,
  toolName: string,
): unknown {
  if (schema === null || typeof schema !== "object") {
    throw new HarnessInputError("MCP tool schema config must be an object.", { server: serverId, tool: toolName });
  }
  const record = schema as Record<PropertyKey, unknown>;
  if (!hasOwn(record, property)) {
    if (property === "outputSchema") {
      return undefined;
    }
    throw new HarnessInputError("MCP tool schema config requires an inputSchema.", {
      server: serverId,
      tool: toolName,
    });
  }
  return record[property];
}

function clientSchemaFor(schema: unknown): FlexibleSchema<unknown> {
  if (isAiSdkSchemaWrapper(schema)) {
    return schema as FlexibleSchema<unknown>;
  }
  if (isJsonSchemaRoot(schema)) {
    return jsonSchema(schema as never) as FlexibleSchema<unknown>;
  }

  try {
    asSchema(schema as FlexibleSchema<unknown>);
    return schema as FlexibleSchema<unknown>;
  } catch {
    throw new HarnessInputError("Unsupported configured MCP schema: schema must be JSON schema.", {
      schemaType: schemaTypeName(schema),
    });
  }
}

async function normalizeMcpSchema(schema: unknown): Promise<unknown> {
  let normalized: unknown;
  if (isJsonSchemaRoot(schema)) {
    normalized = schema;
  } else {
    try {
      normalized = await asSchema(schema as FlexibleSchema<unknown>).jsonSchema;
    } catch {
      throw new HarnessInputError("Unsupported MCP schema: schema must be JSON schema.", {
        schemaType: schemaTypeName(schema),
      });
    }
  }

  if (!isJsonSchemaRoot(normalized)) {
    throw new HarnessInputError("Unsupported MCP schema: schema must be JSON schema.", {
      schemaType: schemaTypeName(normalized),
    });
  }
  return plainJsonValue(normalized);
}

function isAiSdkSchemaWrapper(value: unknown): value is { readonly jsonSchema: unknown | PromiseLike<unknown> } {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const record = value as Record<PropertyKey, unknown>;
  return hasOwn(record, AI_SDK_SCHEMA_SYMBOL)
    && record[AI_SDK_SCHEMA_SYMBOL] === true
    && hasOwn(record, "jsonSchema");
}

function isJsonSchemaRoot(value: unknown): boolean {
  return typeof value === "boolean" || isPlainJsonObject(value);
}

function isJsonValue(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return true;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  return isPlainJsonObject(value);
}

function plainJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(plainJsonValue);
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .map(([key, entry]) => [key, plainJsonValue(entry)]),
  );
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }
  return Object.values(value as Record<string, unknown>).every(isJsonValue);
}

function schemaTypeName(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (typeof value === "object") {
    return value.constructor?.name ?? "object";
  }
  return typeof value;
}

function hasOwn(record: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function ownRecordValue<T>(
  record: Readonly<Record<string, T>> | undefined,
  key: string,
): T | undefined {
  if (record === undefined || !hasOwn(record, key)) {
    return undefined;
  }
  return record[key];
}

function gatewayTools(
  config: HarnessMcpConfig,
  gatewayNames: ResolvedGatewayNames,
  servers: readonly ResolvedServer[],
  manifest: HarnessMcpCapabilityManifest,
  onConnect: ResolveHarnessMcpGatewayOptions["onConnect"],
): ToolSet {
  const tools = Object.create(null) as ToolSet;
  const visible = servers.filter((server) => server.manifest.state !== "unavailable");
  const capabilitySummary = describeCapabilities({ ...manifest, servers: visible.map((server) => server.manifest) });
  const reserved = new Set(config.servers.filter((server) => server.auth !== undefined).map((server) => mcpConnectToolName(server.id)));

  const setTool = (name: string, value: ToolSet[string], metadata?: (input: unknown) => McpToolMetadata | undefined) => {
    if (Object.hasOwn(tools, name)) {
      throw new HarnessInputError("MCP gateway tool names must be unique.", { toolName: name });
    }
    tools[name] = value;
    if (metadata !== undefined) registerMcpToolMetadata(value, metadata);
  };

  const connect = async ({ type, ...details }: McpConnectResult): Promise<McpConnectResult> => {
    await onConnect?.(details);
    return { type, ...details };
  };
  const byId = new Map(visible.map((server) => [server.config.id, server]));
  const guardedEffect = (server: ResolvedServer, tool: ResolvedMcpTool): ToolEffect => {
    if (server.manifest.state === "unavailable") throw new Error(SIGN_IN_REFUSED);
    if (tool.execute === undefined) {
      throw new HarnessInputError("MCP tool is not executable.", { server: server.config.id, tool: tool.name });
    }
    if (!tool.hasEffectMark && tool.effect === "read" && server.config.tools?.trustToolAnnotations !== true) {
      return "unknown";
    }
    return tool.effect;
  };

  if (gatewayNames.listToolName !== undefined) {
    setTool(gatewayNames.listToolName, withEffect(tool({
      description: `List configured MCP servers and visible MCP tools. Available capabilities: ${capabilitySummary}`,
      inputSchema: z.object({
        server: z.string().optional(),
      }),
      execute: async ({ server }) => {
        const selected = visible.filter((item) => item.manifest.state !== "unavailable" && (server === undefined || item.config.id === server));
        return {
          servers: selected.map((item) => ({
            id: item.config.id,
            description: item.manifest.description,
            ...(item.guide === undefined ? {} : { guide: item.guide }),
            tools: item.connect === undefined ? item.manifest.tools : [{
              name: mcpConnectToolName(item.config.id), description: connectDescription(item.manifest.description),
            }],
          })),
        };
      },
    }), "read"));
    registerMcpGateEffect(tools[gatewayNames.listToolName]!, () => "read");
  }

  if (gatewayNames.callToolName !== undefined) {
    function resolveTarget(server: string, toolName: string) {
      const resolved = byId.get(server);
      if (resolved === undefined) throw new HarnessInputError("Unknown MCP server.", { server });
      if (resolved.connect !== undefined && toolName === mcpConnectToolName(server)) {
        return { server: resolved, connect: resolved.connect } as const;
      }
      const tool = resolved.tools.get(toolName);
      if (tool === undefined) throw new HarnessInputError("Unknown MCP tool.", { server, tool: toolName });
      return { server: resolved, tool } as const;
    }
    const callTool = tool({
      description: `Call one configured MCP tool by server id and tool name. Available capabilities: ${capabilitySummary}`,
      inputSchema: z.object({
        server: z.string(),
        tool: z.string(),
        args: z.unknown().optional(),
      }),
      execute: async ({ server, tool: toolName, args }, executeOptions) => {
        const target = resolveTarget(server, toolName);
        if ("connect" in target) return connect(target.connect);
        const resolvedTool = target.tool;
        if (resolvedTool.execute === undefined) {
          throw new HarnessInputError("MCP tool is not executable.", { server, tool: toolName });
        }
        return resolvedTool.execute(args, executeOptions);
      },
    });
    setTool(gatewayNames.callToolName, withToolEffectResolver(callTool, (input) => {
      if (input === null || typeof input !== "object") return "unknown";
      const { server, tool } = input as { server?: unknown; tool?: unknown };
      if (typeof server !== "string" || typeof tool !== "string") return "unknown";
      const resolved = byId.get(server);
      if (resolved?.connect !== undefined && tool === mcpConnectToolName(server)) return "write";
      return resolved?.tools.get(tool)?.effect ?? "unknown";
    }), (input) => {
      if (input === null || typeof input !== "object") return undefined;
      const { server, tool } = input as { server?: unknown; tool?: unknown };
      if (typeof server !== "string" || typeof tool !== "string") return undefined;
      const resolved = byId.get(server);
      if (resolved === undefined) return undefined;
      const sourceName = resolved.tools.get(tool)?.sourceName;
      if (sourceName !== undefined) return mcpFacts(resolved.config, sourceName);
      if (resolved.connect !== undefined && tool === mcpConnectToolName(server)) return mcpFacts(resolved.config, tool);
      return undefined;
    });
    registerMcpConnectTool(tools[gatewayNames.callToolName]!, (input) => {
      if (input === null || typeof input !== "object") return false;
      const { server, tool } = input as { server?: unknown; tool?: unknown };
      return typeof server === "string" && byId.get(server)?.connect !== undefined && tool === mcpConnectToolName(server);
    });
    registerMcpGateEffect(tools[gatewayNames.callToolName]!, (input) => {
      const parsed = z.object({ server: z.string(), tool: z.string() }).parse(input);
      const target = resolveTarget(parsed.server, parsed.tool);
      return "connect" in target ? "write" : guardedEffect(target.server, target.tool);
    });
  }

  for (const server of visible) {
    const request = server.connect;
    if (request !== undefined) {
      const name = mcpConnectToolName(server.config.id);
      setTool(name, withEffect(tool({
        description: connectDescription(server.manifest.description),
        inputSchema: z.object({}),
        execute: async () => connect(request),
      }), "write"), () => mcpFacts(server.config, name));
      registerMcpConnectTool(tools[name]!);
      registerMcpGateEffect(tools[name]!, () => "write");
    }
  }

  if (config.gateway?.aliases !== undefined && config.gateway.aliases !== false) {
    for (const server of visible) {
      const aliasPrefix = aliasPrefixFor(config.gateway.aliases.prefix, server.config.id);
      for (const resolvedTool of server.tools.values()) {
        const aliasName = usableToolName(`${aliasPrefix}_${resolvedTool.name}`, (taken) => Object.hasOwn(tools, taken) || reserved.has(taken));
        const aliasTool = tool({
          description: directAliasDescription(server.config.id, resolvedTool),
          inputSchema: aliasInputSchemaFor(resolvedTool.inputSchema),
          ...(resolvedTool.outputSchema === undefined
            ? {}
            : { outputSchema: aliasOutputSchemaFor(resolvedTool.outputSchema) }),
          execute: async (args: unknown, executeOptions: unknown) => {
            if (resolvedTool.execute === undefined) {
              throw new HarnessInputError("MCP tool is not executable.", {
                server: server.config.id,
                tool: resolvedTool.name,
              });
            }
            return resolvedTool.execute(args, executeOptions);
          },
        });
        setTool(aliasName, resolvedTool.effect === "unknown" ? aliasTool : withEffect(aliasTool, resolvedTool.effect),
          () => mcpFacts(server.config, resolvedTool.sourceName));
        registerMcpGateEffect(tools[aliasName]!, () => guardedEffect(server, resolvedTool));
      }
    }
  }

  return tools;
}

function connectDescription(description: string): string {
  return `Ask the user to connect ${description}. Call this when the user's request needs it.`;
}

function mcpFacts(server: HarnessMcpServerConfig, tool: string): McpToolMetadata {
  return { server: server.id, tool, auth: server.auth === undefined ? "none" : "agent" in server.auth ? "agent" : "user" };
}

function skillForServer(server: ResolvedServer, gatewayNames: ResolvedGatewayNames): SkillInput[] {
  if (server.config.guide === false || server.guide === undefined) {
    return [];
  }

  const name = server.guide.name;
  const description = server.guide.description;
  const files = guideFilesFor(server.config, server.manifest.tools, server.guide, gatewayNames);

  return [{
    name,
    description,
    harnessDir: server.guide.path,
    files: encodeSkillFiles(files),
  }];
}

function guideFilesFor(
  server: HarnessMcpServerConfig,
  tools: readonly HarnessMcpToolManifest[],
  guide: HarnessMcpGuideManifest,
  gatewayNames: ResolvedGatewayNames,
): Record<string, string | Uint8Array> {
  const guideConfig = server.guide;
  const files = Object.create(null) as Record<string, string | Uint8Array>;
  files["SKILL.md"] = guideConfig === undefined || guideConfig === false
    ? generatedGuideBody(server, tools, guide, gatewayNames)
    : generatedGuideBody(server, tools, guide, gatewayNames, guideConfig.body);

  if (guideConfig !== undefined && guideConfig !== false && guideConfig.files !== undefined) {
    Object.assign(files, normalizeGuideAuxiliaryFiles(server.id, guideConfig.files));
  }

  return files;
}

function normalizeGuideAuxiliaryFiles(
  serverId: string,
  files: Readonly<Record<string, string | Uint8Array>>,
): Record<string, string | Uint8Array> {
  const normalizedFiles = Object.create(null) as Record<string, string | Uint8Array>;
  const seen = new Set<string>();
  for (const [path, content] of Object.entries(files)) {
    const normalizedPath = normalizeGuideFilePath(serverId, path);
    if (normalizedPath === "SKILL.md") {
      throw new HarnessInputError("MCP guide files cannot override SKILL.md.", { server: serverId, path });
    }
    if (seen.has(normalizedPath)) {
      throw new HarnessInputError("MCP guide file paths must be unique after normalization.", {
        server: serverId,
        path,
        normalizedPath,
      });
    }
    seen.add(normalizedPath);
    normalizedFiles[normalizedPath] = content;
  }
  return normalizedFiles;
}

function normalizeGuideFilePath(serverId: string, path: string): string {
  if (path === "" || path.startsWith("/") || path.includes("\0")) {
    throw new HarnessInputError("MCP guide file path is invalid.", { server: serverId, path });
  }

  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      throw new HarnessInputError("MCP guide file path cannot traverse outside the guide.", {
        server: serverId,
        path,
      });
    }
    segments.push(segment);
  }

  const normalizedPath = segments.join("/");
  if (normalizedPath === "") {
    throw new HarnessInputError("MCP guide file path is invalid.", { server: serverId, path });
  }
  return normalizedPath;
}

function generatedGuideBody(
  server: HarnessMcpServerConfig,
  toolManifests: readonly HarnessMcpToolManifest[],
  guide: HarnessMcpGuideManifest,
  gatewayNames: ResolvedGatewayNames,
  configuredBody?: string,
): string {
  const tools = toolManifests.length === 0
    ? "- No visible tools were discovered."
    : toolManifests.map((item) => `- ${item.name}${item.description === undefined ? "" : `: ${item.description}`}`).join("\n");
  const instructions = generatedGuideGatewayInstructions(gatewayNames);

  return [
    "---",
    `name: ${guide.name}`,
    `description: ${guide.description}`,
    "---",
    "",
    `# ${guide.name}`,
    "",
    server.description,
    "",
    instructions,
    "",
    `Server id: \`${server.id}\``,
    "",
    ...(configuredBody === undefined
      ? []
      : [
        "## Configured Guidance",
        "",
        configuredBody,
        "",
      ]),
    "## Visible Tools",
    "",
    tools,
    "",
  ].join("\n");
}

function generatedGuideGatewayInstructions(gatewayNames: ResolvedGatewayNames): string {
  if (gatewayNames.listToolName !== undefined && gatewayNames.callToolName !== undefined) {
    return `Use \`${gatewayNames.listToolName}\` to inspect available tools. Use \`${gatewayNames.callToolName}\` with this server id and the selected tool name.`;
  }
  if (gatewayNames.listToolName !== undefined) {
    return `Use \`${gatewayNames.listToolName}\` to inspect available tools for this server.`;
  }
  if (gatewayNames.callToolName !== undefined) {
    return `Use \`${gatewayNames.callToolName}\` with this server id and the selected tool name.`;
  }
  return "No gateway tools are enabled for this MCP server.";
}

function resolveGatewayNames(config: HarnessMcpConfig): ResolvedGatewayNames {
  return {
    ...(config.gateway?.listToolName === false
      ? {}
      : { listToolName: config.gateway?.listToolName ?? DEFAULT_LIST_TOOL_NAME }),
    ...(config.gateway?.callToolName === false
      ? {}
      : { callToolName: config.gateway?.callToolName ?? DEFAULT_CALL_TOOL_NAME }),
  };
}

function gatewayManifestFor(gatewayNames: ResolvedGatewayNames): HarnessMcpGatewayManifest {
  return {
    ...(gatewayNames.listToolName === undefined ? {} : { listToolName: gatewayNames.listToolName }),
    ...(gatewayNames.callToolName === undefined ? {} : { callToolName: gatewayNames.callToolName }),
  };
}

function guideManifestFor(
  server: HarnessMcpServerConfig,
  contentHash?: string,
): HarnessMcpGuideManifest | undefined {
  if (server.guide === false) {
    return undefined;
  }

  const name = server.guide?.name ?? defaultGuideNameFor(server.id);
  return {
    name,
    description: server.guide?.description ?? `Use when the task needs ${server.description}`,
    path: `.agents/skills/${name}`,
    ...(contentHash === undefined ? {} : { contentHash }),
  };
}

function sha256Hex(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function guideFilesContentHash(files: Record<string, string | Uint8Array>): string {
  const hash = createHash("sha256");
  for (const path of Object.keys(files).sort()) {
    const bytes = bytesForContent(files[path] ?? "");
    hash.update(`${path.length}:${path}:${bytes.byteLength}:`);
    hash.update(bytes);
    hash.update(";");
  }
  return hash.digest("hex");
}

function guideFileManifestsFor(files: Record<string, string | Uint8Array>): HarnessMcpGuideFileManifest[] {
  return Object.keys(files).sort().map((path) => ({
    path,
    hash: sha256DigestForBytes(bytesForContent(files[path] ?? "")),
  }));
}

function bytesForContent(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? textEncoder.encode(content) : content;
}

function sha256DigestForBytes(content: Uint8Array): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function sha256Digest(content: string): string {
  return `sha256:${sha256Hex(content)}`;
}

function schemaHash(schema: unknown): string {
  return sha256Digest(canonicalJson(schema));
}

function toolManifest(tool: ResolvedMcpTool): HarnessMcpToolManifest {
  return {
    name: tool.name,
    ...(tool.description === undefined ? {} : { description: tool.description }),
    ...(tool.inputSchema === undefined ? {} : { inputSchemaHash: schemaHash(tool.inputSchema) }),
    ...(tool.outputSchema === undefined ? {} : { outputSchemaHash: schemaHash(tool.outputSchema) }),
    ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
    ...(tool.outputSchema === undefined ? {} : { outputSchema: tool.outputSchema }),
  };
}

function transportManifest(transport: HarnessMcpTransportConfig, endpoint: URL | undefined): HarnessMcpTransportManifest {
  if (transport.type === "stdio") {
    return {
      type: "stdio",
      command: transport.command,
      ...(transport.args === undefined ? {} : { args: [...transport.args] }),
      ...(transport.cwd === undefined ? {} : { cwd: transport.cwd }),
    };
  }

  return {
    type: transport.type,
    url: `${endpoint!.origin}${endpoint!.pathname}`,
  };
}

function describeCapabilities(manifest: HarnessMcpCapabilityManifest): string {
  return JSON.stringify(manifest);
}

function aliasPrefixFor(
  prefix: "server_id" | Readonly<Record<string, string>> | undefined,
  serverId: string,
): string {
  if (prefix === undefined || prefix === "server_id") {
    return serverId;
  }
  return ownRecordValue(prefix, serverId) ?? serverId;
}

function directAliasDescription(serverId: string, toolManifest: HarnessMcpToolManifest): string {
  const suffix = toolManifest.description === undefined ? "" : ` ${toolManifest.description}`;
  return `Call MCP tool ${serverId}/${toolManifest.name}.${suffix}`.trim();
}

function aliasInputSchemaFor(inputSchema: unknown | undefined): never {
  if (inputSchema === undefined) {
    return z.unknown() as never;
  }
  return jsonSchema(inputSchema as never) as never;
}

function aliasOutputSchemaFor(outputSchema: unknown): never {
  return jsonSchema(outputSchema as never) as never;
}

function encodeSkillFiles(files: Record<string, string | Uint8Array>): Record<string, Uint8Array> {
  const out = Object.create(null) as Record<string, Uint8Array>;
  for (const [path, content] of Object.entries(files)) {
    out[path] = typeof content === "string" ? textEncoder.encode(content) : content;
  }
  return out;
}

async function closeAllBestEffort(clients: readonly McpClientHandle[]): Promise<void> {
  const closeOperations = clients.map(async (client) => {
    try {
      await client.close();
    } catch {
      // Cleanup is best-effort; callers should keep the original operation result.
    }
  });
  await Promise.allSettled(closeOperations);
}

async function closeAllOrThrow(clients: readonly McpClientHandle[]): Promise<void> {
  const results = await Promise.allSettled(clients.map(async (client) => client.close()));
  const failures = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
  if (failures.length === 0) {
    return;
  }
  if (failures.length === 1) {
    throw normalizeCloseFailure(failures[0]);
  }
  throw new AggregateError(failures, "One or more MCP client close operations failed.");
}

function normalizeCloseFailure(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error("MCP client close failed.", { cause: error });
}

function validateConfig(config: HarnessMcpConfig, configuredToolNames?: readonly string[]): void {
  validateMcpAuthConfig(config, configuredToolNames);
  const serverIds = new Set<string>();
  const guideNames = new Set<string>();
  const guidePaths = new Set<string>();
  for (const server of config.servers) {
    validateServer(server);
    if (serverIds.has(server.id)) {
      throw new HarnessInputError("MCP server ids must be unique.", { server: server.id });
    }
    serverIds.add(server.id);

    const guide = guideManifestFor(server);
    if (guide !== undefined) {
      if (guideNames.has(guide.name)) {
        throw new HarnessInputError("MCP guide names must be unique.", {
          server: server.id,
          guide: guide.name,
        });
      }
      if (guidePaths.has(guide.path)) {
        throw new HarnessInputError("MCP guide paths must be unique.", {
          server: server.id,
          path: guide.path,
        });
      }
      guideNames.add(guide.name);
      guidePaths.add(guide.path);
    }
  }

  const listToolName = config.gateway?.listToolName === false ? undefined : config.gateway?.listToolName ?? DEFAULT_LIST_TOOL_NAME;
  const callToolName = config.gateway?.callToolName === false ? undefined : config.gateway?.callToolName ?? DEFAULT_CALL_TOOL_NAME;
  if (listToolName !== undefined) {
    assertSafeToolName(listToolName, "MCP list gateway tool name is invalid.");
  }
  if (callToolName !== undefined) {
    assertSafeToolName(callToolName, "MCP call gateway tool name is invalid.");
  }
  if (listToolName !== undefined && callToolName !== undefined && listToolName === callToolName) {
    throw new HarnessInputError("MCP gateway tool names must be unique.", { toolName: listToolName });
  }
}

function validateServer(server: HarnessMcpServerConfig): void {
  if (!SERVER_ID.test(server.id)) {
    throw new HarnessInputError("MCP server id is invalid.", { server: server.id });
  }
  if (!server.description.trim()) {
    throw new HarnessInputError("MCP server description is required.", { server: server.id });
  }
  if (server.guide !== undefined && server.guide !== false) {
    const guideName = server.guide.name ?? defaultGuideNameFor(server.id);
    assertSafeToolName(guideName, "MCP guide name is invalid.");
  }
  validateToolPolicy(server);
}

function defaultGuideNameFor(serverId: string): string {
  return `${serverId}-mcp`;
}

function validateToolPolicy(server: HarnessMcpServerConfig): void {
  const names = [
    ...(server.tools?.include ?? []),
    ...(server.tools?.exclude ?? []),
    ...Object.keys(server.tools?.rename ?? {}),
    ...Object.keys(server.tools?.effects ?? {}),
    ...Object.keys(server.tools?.schemas ?? {}),
  ];
  for (const name of names) {
    if (!name) {
      throw new HarnessInputError("MCP tool policy names cannot be empty.", { server: server.id });
    }
  }
  for (const name of Object.values(server.tools?.rename ?? {})) {
    assertSafeToolName(name, "MCP renamed tool name is invalid.");
  }
  validateToolSchemaPolicy(server);
}

function validateToolSchemaPolicy(server: HarnessMcpServerConfig): void {
  const schemas = server.tools?.schemas;
  if (schemas === undefined) {
    return;
  }
  const include = server.tools?.include;
  const schemaNames = Object.keys(schemas);
  if (include === undefined) {
    throw new HarnessInputError("MCP tool schemas must exactly match included tool names.", {
      server: server.id,
      schemaTools: schemaNames,
    });
  }

  const includeNames = new Set(include);
  const schemaNameSet = new Set(schemaNames);
  if (
    includeNames.size !== include.length
    || schemaNameSet.size !== schemaNames.length
    || includeNames.size !== schemaNameSet.size
    || schemaNames.some((name) => !includeNames.has(name))
  ) {
    throw new HarnessInputError("MCP tool schemas must exactly match included tool names.", {
      server: server.id,
      includedTools: include,
      schemaTools: schemaNames,
    });
  }

  for (const [toolName, schema] of Object.entries(schemas)) {
    configuredSchemaProperty(schema, "inputSchema", server.id, toolName);
  }
}

function isSafeToolName(name: string): boolean {
  return SAFE_NAME.test(name) && !RESERVED_TOOL_NAMES.has(name);
}

function assertSafeToolName(name: string, message: string): void {
  if (!isSafeToolName(name)) throw new HarnessInputError(message, { name });
}

/**
 * MCP allows names that a model's tools can't have, such as `issues.search`, and longer ones. Whoever runs the
 * server picks them, so such a name never stops a turn: it gets the closest one that the model can call.
 */
function usableToolName(name: string, taken: (name: string) => boolean): string {
  if (isSafeToolName(name) && !taken(name)) return name;
  const close = name.replace(/[^A-Za-z0-9_-]/g, "_").replace(/^(?![A-Za-z_])/, "_");
  for (let count = 1; ; count++) {
    const suffix = count === 1 ? "" : `_${count}`;
    const candidate = `${close.slice(0, 64 - suffix.length)}${suffix}`;
    if (isSafeToolName(candidate) && !taken(candidate)) return candidate;
  }
}
