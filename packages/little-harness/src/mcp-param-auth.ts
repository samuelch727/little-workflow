import type { HarnessMcpAuthConfig, HarnessMcpAuthResult, ResolveHarnessMcpGatewayOptions } from "./mcp.js";

type ParameterAuth = Extract<HarnessMcpAuthConfig, { param: unknown }>["param"];

function ownValue(object: unknown, key: string): unknown {
  return typeof object === "object" && object !== null && Object.hasOwn(object, key)
    ? (object as Record<string, unknown>)[key]
    : undefined;
}

export function resolveMcpParamAuth(
  param: ParameterAuth,
  endpoint: URL,
  fetchImpl: typeof fetch | undefined,
  initialExtraBody: unknown,
  paramsContext: ResolveHarnessMcpGatewayOptions["paramsContext"],
): HarnessMcpAuthResult {
  const bearer = "bearer" in param;
  const name = bearer ? param.bearer : param.name;
  const header = bearer ? "authorization" : param.header;
  const refreshParams = paramsContext?.refreshParams;
  let params = ownValue(initialExtraBody, "params");
  const currentParams = () => {
    const refreshed = paramsContext?.refreshedToolContext?.();
    return refreshed === undefined ? params : ownValue(refreshed.extraBody, "params");
  };
  const headerValue = (current: unknown) => {
    const value = ownValue(current, name);
    if (typeof value !== "string") return undefined;
    try {
      // Validate the HTTP header value without including it in any diagnostic.
      return new Headers({ [header]: bearer ? `Bearer ${value}` : value }).get(header) ?? undefined;
    } catch {
      return undefined;
    }
  };
  if (headerValue(currentParams()) === undefined) {
    return { status: "unavailable", reason: `MCP parameter ${JSON.stringify(name)} must provide a string HTTP header value.` };
  }

  const fetchWithParam: typeof fetch = async (input, init) => {
    const request = new Request(input, { ...init, redirect: "error" });
    // A credential belongs to the configured server, including its same-origin SSE endpoints.
    if (new URL(request.url).origin !== endpoint.origin) throw new Error("MCP parameter auth requires the configured origin.");
    const value = headerValue(currentParams());
    const unauthorized = () => new Response(null, { status: 401 });
    if (value === undefined) return unauthorized();
    request.headers.set(header, value);
    const send = fetchImpl ?? globalThis.fetch;
    const retry = refreshParams === undefined ? undefined : request.clone();
    try {
      const response = await send(request);
      if (response.status !== 401 || refreshParams === undefined || retry === undefined) return response;

      void response.body?.cancel().catch(() => {});
      if (request.signal.aborted) return unauthorized();
      try {
        params = await refreshParams();
      } catch {
        return unauthorized();
      }
      const newValue = headerValue(params);
      if (newValue === undefined || request.signal.aborted) return unauthorized();
      retry.headers.set(header, newValue);
      return await send(retry);
    } finally {
      if (retry !== undefined && !retry.bodyUsed) void retry.body?.cancel().catch(() => {});
    }
  };

  // Send the value through fetch so it is never added to the answer-search credentials.
  return { status: "ready", fetch: fetchWithParam };
}
