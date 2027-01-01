import { HarnessInputError } from "./errors.js";
import type { HarnessMcpConfig } from "./mcp.js";

const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const UNSAFE_HEADERS = new Set(["host", "cookie", "content-length", "content-type"]);
const SAFE_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

export function mcpConnectToolName(serverId: string): string {
  return `connect_${serverId}`;
}

export function mcpEndpoint(url: string, server: string): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(url);
  } catch {
    throw new HarnessInputError("MCP server URL must be an absolute HTTP or HTTPS URL.", { server });
  }
  if (endpoint.protocol !== "http:" && endpoint.protocol !== "https:") {
    throw new HarnessInputError("MCP server URL must be an absolute HTTP or HTTPS URL.", { server });
  }
  if (endpoint.username !== "" || endpoint.password !== "" || /^[a-z]+:[/\\]*[^/?#\\]*@/i.test(url.trim())) {
    throw new HarnessInputError("MCP server URL cannot contain userinfo.", { server });
  }
  return endpoint;
}

/**
 * Checks static sign-in configuration without loading the MCP SDK or a transport. createHarness checks the shape
 * only: LittleDB supplies the resolver for a deployed agent, so it is needed first when a turn connects.
 */
export function validateMcpAuthConfig(config: HarnessMcpConfig | undefined, configuredToolNames: readonly string[] = [],
  { requireResolver = true }: { readonly requireResolver?: boolean } = {}): void {
  if (config === undefined) return;
  const occupied = new Set(configuredToolNames);
  for (const name of [config.gateway?.findToolName, config.gateway?.callToolName]) {
    if (typeof name === "string") occupied.add(name);
  }
  const aliases = config.gateway?.aliases;
  if (aliases) {
    for (const server of config.servers) {
      if (aliases.servers?.includes(server.id) === false) continue;
      const prefixes = aliases.prefix;
      const prefix = prefixes && prefixes !== "server_id" && Object.hasOwn(prefixes, server.id)
        ? prefixes[server.id] ?? server.id
        : server.id;
      const names = server.tools?.include ?? Object.keys(server.tools?.rename ?? {});
      const excluded = new Set(server.tools?.exclude);
      for (const name of names) {
        if (excluded.has(name)) continue;
        const rename = server.tools?.rename;
        const visible = rename && Object.hasOwn(rename, name) ? rename[name] ?? name : name;
        occupied.add(`${prefix}_${visible}`);
      }
    }
  }
  for (const server of config.servers) {
    if (server.transport.type !== "stdio") mcpEndpoint(server.transport.url, server.id);
    const auth = server.auth;
    if (auth === undefined) continue;
    const details = { server: server.id };
    if (server.transport.type !== "http" && server.transport.type !== "sse") {
      throw new HarnessInputError("MCP server auth requires an HTTP or SSE transport.", details);
    }
    if (auth === null || typeof auth !== "object" || Array.isArray(auth)) {
      throw new HarnessInputError("MCP server auth must declare an agent account, user OAuth, or a turn parameter.", details);
    }
    if ("param" in auth) {
      const { param } = auth;
      if (Object.keys(auth).length !== 1 || param === null || typeof param !== "object" || Array.isArray(param) ||
          ("bearer" in param ? Object.keys(param).length !== 1 || typeof param.bearer !== "string"
            : Object.keys(param).length !== 2 || typeof param.name !== "string" || typeof param.header !== "string"
              || !HEADER_NAME.test(param.header) || UNSAFE_HEADERS.has(param.header.toLowerCase()))) {
        throw new HarnessInputError("MCP parameter auth must name a bearer parameter or a safe HTTP header and parameter.", details);
      }
      if (server.transport.authProvider !== undefined) {
        throw new HarnessInputError("MCP parameter auth cannot be combined with a transport authProvider.", details);
      }
      continue;
    }
    if (requireResolver && typeof config.auth !== "function") {
      throw new HarnessInputError(`MCP server ${server.id} declares auth. Pass an mcp.auth resolver to createHarness, or deploy the agent to LittleDB, which signs it in.`, details);
    }
    if ("agent" in auth) {
      const agent = auth.agent;
      if ("user" in auth || agent === null || typeof agent !== "object" || Array.isArray(agent)) {
        throw new HarnessInputError("MCP server auth must declare an agent account or user OAuth.", details);
      }
      const secret = "bearer" in agent ? agent.bearer : agent.secret;
      if (typeof secret !== "string" || !SECRET_NAME.test(secret)) {
        throw new HarnessInputError("MCP agent auth must name a secret using ^[A-Z][A-Z0-9_]{0,63}$.", details);
      }
      if ("bearer" in agent ? Object.keys(agent).length !== 1
        : Object.keys(agent).length !== 2 || typeof agent.header !== "string"
          || !HEADER_NAME.test(agent.header) || UNSAFE_HEADERS.has(agent.header.toLowerCase())) {
        throw new HarnessInputError("MCP agent auth must use a bearer secret or a safe HTTP header and secret name.", details);
      }
    } else if (auth.user !== "oauth" || auth.scopes !== undefined && (
      !Array.isArray(auth.scopes) || auth.scopes.some((scope) => typeof scope !== "string")
    )) {
      throw new HarnessInputError("MCP user auth must declare OAuth with optional string scopes.", details);
    }
    const name = mcpConnectToolName(server.id);
    if (!SAFE_TOOL_NAME.test(name) || occupied.has(name)) {
      throw new HarnessInputError("MCP connect tool name is invalid or collides with another tool.", { ...details, toolName: name });
    }
  }
}
