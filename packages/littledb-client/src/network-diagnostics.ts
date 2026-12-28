/** Shared, runtime-neutral connection diagnostics; safe to import from the app transport. */
export type ProxyEnvironment = Readonly<Record<string, string | undefined>>;
export function hasProxyEnvironment(env: ProxyEnvironment): boolean {
  return ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"].some(
    (name) => Boolean(env[name]),
  );
}

export function redactSecretValues(value: unknown, secrets: readonly string[]): string {
  let text = String(value);
  for (const secret of secrets) {
    if (!secret) continue;
    for (const form of new Set([secret, encodeURIComponent(secret), encodeURI(secret)]))
      text = text.split(form).join("[redacted]");
  }
  return text;
}

export function safeMessage(value: unknown, secrets: readonly string[] = []): string {
  return redactSecretValues(value, secrets)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)(?:(?!\b[a-z][a-z\d+.-]*:\/\/)[^\r\n"'<>])*@(?=[^\s"'<>])/gi, "$1***@")
    .replace(/\b[a-z][a-z\d+.-]*%3a%2f%2f[^\s"'<>]+/gi, (url) =>
      url.replace(/^([a-z][a-z\d+.-]*%3a%2f%2f).*(%40|@)/i, "$1***$2"),
    )
    .replace(
      /(?<![A-Za-z0-9_-])(?:ldbm_|ldbak_|ldbgk_|ldb_)[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])/g,
      "[redacted]",
    )
    .replace(/\blut[1345]\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]");
}

export class NetworkRequestError extends Error {
  constructor(readonly origin: string, cause: unknown) {
    super(`Request to ${origin} failed`, { cause });
    this.name = "NetworkRequestError";
  }
}

export type NetworkCause = {
  label: string;
  message: string;
  code: string;
  reason: string;
  depth: number;
  address?: string;
  hostname?: string;
  port?: number;
  origin?: string;
};

/** Bounded across both cause depth and aggregate breadth, including cyclic errors. */
export function errorCauses(error: unknown): NetworkCause[] {
  const result: NetworkCause[] = [];
  const seen = new Set<unknown>();
  const pending = [{ value: error, label: "error", depth: 0 }];
  while (pending.length && result.length < 64) {
    const { value, label, depth } = pending.pop()!;
    if (value !== null && typeof value === "object") {
      if (seen.has(value)) continue;
      seen.add(value);
      // Error-like objects can come from user fetch implementations. A throwing getter must
      // not replace the original request failure or break the diagnostic formatter.
      const read = (key: string): unknown => {
        try { return (value as Record<string, unknown>)[key]; } catch { return undefined; }
      };
      const rawCode = read("code"), rawMessage = read("message"), rawName = read("name");
      const address = read("address"), hostname = read("hostname"), port = read("port");
      const code = typeof rawCode === "string" ? rawCode : "";
      const message = typeof rawMessage === "string" ? rawMessage : "";
      const name = typeof rawName === "string" ? rawName : "Error";
      result.push({
        label, depth,
        message: safeMessage(`${name}: ${message}${code ? ` [${code}]` : ""}`),
        reason: safeMessage(code ? `${code}: ${message || code}` : message),
        code: safeMessage(code),
        ...(typeof address === "string" ? { address: safeMessage(address) } : {}),
        ...(typeof hostname === "string" ? { hostname: safeMessage(hostname) } : {}),
        ...(typeof port === "number" ? { port } : {}),
        ...(value instanceof NetworkRequestError ? { origin: safeMessage(value.origin) } : {}),
      });
      if (depth >= 16) continue;
      const errors = read("errors");
      if (Array.isArray(errors)) {
        for (let i = Math.min(errors.length, 64) - 1; i >= 0; i--)
          pending.push({ value: errors[i], label: `${label}.errors[${i}]`, depth: depth + 1 });
      }
      const cause = read("cause");
      if (cause !== undefined) pending.push({ value: cause, label: `${label}.cause`, depth: depth + 1 });
    } else result.push({ label, depth, message: safeMessage(value), reason: safeMessage(value), code: "" });
  }
  return result;
}

const connectCodes = new Set([
  "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT", "ENETUNREACH", "EHOSTUNREACH", "ECONNRESET",
]);
const tlsCodes = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_GET_ISSUER_CERT",
]);

/** A program on this computer. No proxy or company network stands in between. */
function isThisComputer(origin: string | undefined): boolean {
  try { return /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(new URL(origin!).hostname); } catch { return false; }
}

export function formatNetworkError(
  error: unknown,
  options: { verbose?: boolean; env?: ProxyEnvironment } = {},
): string {
  const chain = errorCauses(error);
  const env = options.env ??
    (globalThis as { process?: { env?: ProxyEnvironment } }).process?.env ?? {};
  const connected = chain.some((entry) => connectCodes.has(entry.code));
  const origin = chain.find((entry) => entry.origin)?.origin;
  let hint = "";
  if (chain.some((entry) => ["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID"].includes(entry.code)))
    hint = "The certificate is expired or not yet valid: check the server/proxy certificate dates and the system clock.";
  else if (chain.some((entry) => entry.code === "ERR_TLS_CERT_ALTNAME_INVALID"))
    hint = "The certificate does not match the destination hostname: check the URL and server/proxy certificate names.";
  else if (chain.some((entry) => tlsCodes.has(entry.code)))
    hint = "HTTPS inspection may require your company CA: set NODE_EXTRA_CA_CERTS=/path/company-ca.pem or NODE_OPTIONS=--use-system-ca on supported Node.js versions.";
  else if (isThisComputer(origin) && chain.some((entry) => entry.code === "ECONNREFUSED" && String(entry.port ?? "") === new URL(origin!).port))
    hint = `Nothing answers at ${origin}. Check that it is running.`;
  else if (
    hasProxyEnvironment(env) &&
    (connected || chain.some((entry) =>
      /proxy.*(?:refus|reject)|proxy response|\b407\b|request was cancel(?:l)?ed/i.test(entry.message),
    ))
  )
    hint = "Check the proxy user/password in HTTPS_PROXY (or HTTP_PROXY); percent-encode reserved @ : / characters in credentials.";
  else if (connected)
    hint = `Cannot reach ${origin ?? "the destination"}. Behind a company proxy, set HTTPS_PROXY and NO_PROXY for internal hosts.`;
  const messages = options.verbose
    ? chain.map((entry) => `${entry.label}: ${entry.message}`)
    : [...new Set(chain.map((entry) => entry.message))];
  // One diagnostic line and, where relevant, one hint. Never serialize env or stacks.
  return [messages.join(" -> "), hint]
    .filter(Boolean)
    .map((line) => safeMessage(line).replace(/\s+/g, " ").trim())
    .join("\n");
}

export type NetworkProblem = "proxy_unused" | "proxy_auth" | "proxy_refused" |
  "proxy_unreachable" | "tls" | "unreachable" | "unknown";
export type NetworkDiagnostic = {
  readonly problem: NetworkProblem;
  readonly reason: string;
  readonly hint?: string;
};

/** Reads only diagnostic metadata. Never changes proxy, dispatcher, process or trust settings. */
export function diagnoseNetworkError(error: unknown, options: {
  readonly url: string;
  readonly customFetch?: boolean;
  readonly timedOut?: boolean;
  readonly env?: ProxyEnvironment;
  readonly execArgv?: readonly string[];
}): NetworkDiagnostic {
  const runtime = (globalThis as { process?: { env?: ProxyEnvironment; execArgv?: readonly string[]; versions?: { node?: unknown } } }).process;
  const env = options.env ?? runtime?.env ?? {};
  const chain = errorCauses(error);
  const deepest = chain.filter((entry) => entry.reason).reduce<NetworkCause | undefined>(
    (best, entry) => !best || entry.depth >= best.depth ? entry : best, undefined,
  );
  const reason = deepest?.reason || "Request failed";
  const answer = (problem: NetworkProblem, hint?: string): NetworkDiagnostic => ({
    problem, reason: safeMessage(reason).replace(/\s+/g, " ").trim(),
    ...(hint ? { hint: safeMessage(hint).replace(/\s+/g, " ").trim() } : {}),
  });
  let target: URL | undefined;
  try { target = new URL(options.url); } catch { /* Never echo an invalid URL. */ }
  const origin = target?.origin ?? "LittleDB";
  const host = target?.host ?? "the LittleDB host";
  const proxyResponse = chain.map((entry) => /Proxy response \((\d{3})\)/i.exec(entry.message)).find(Boolean);
  if (proxyResponse) {
    const status = proxyResponse[1];
    return status === "407"
      ? answer("proxy_auth", "The proxy refused the sign-in: check the user and password in HTTPS_PROXY (or HTTP_PROXY), and percent-encode @ : / and spaces in them.")
      : answer("proxy_refused", `The proxy refused the connection to ${host} with HTTP ${status}; the host may need to be allowed.`);
  }
  const tls = chain.find((entry) => tlsCodes.has(entry.code));
  if (tls) {
    if (["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID"].includes(tls.code))
      return answer("tls", "The certificate is expired or not yet valid: check the server/proxy certificate dates and the system clock.");
    if (tls.code === "ERR_TLS_CERT_ALTNAME_INVALID")
      return answer("tls", "The certificate does not match the LittleDB hostname: check the URL and the server/proxy certificate names.");
    return answer("tls", "The network may inspect HTTPS: trust the company CA with NODE_EXTRA_CA_CERTS=/path/company-ca.pem or NODE_OPTIONS=--use-system-ca on supported Node.js versions.");
  }
  const connected = chain.some((entry) => connectCodes.has(entry.code));
  if (!connected && !options.timedOut) return answer("unknown");
  const proxyValue = target?.protocol === "http:"
    ? env.http_proxy || env.HTTP_PROXY
    : env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY;
  // NO_PROXY is deliberately checked before suggesting opt-in: bypass may be intentional.
  const bypass = target && (env.no_proxy ?? env.NO_PROXY ?? "").split(",").some((item) => {
    const rule = item.trim().toLowerCase();
    if (rule === "*") return true;
    if (!rule) return false;
    const hostname = target.hostname.toLowerCase();
    const effectiveHost = `${hostname}:${target.port || (target.protocol === "https:" ? "443" : "80")}`;
    if (rule === target.host.toLowerCase() || rule === effectiveHost || rule === hostname) return true;
    const suffix = rule.replace(/^\*?\./, "");
    return rule !== suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`));
  });
  const flags = [...(options.execArgv ?? runtime?.execArgv ?? []), ...(env.NODE_OPTIONS ?? "").split(/\s+/)];
  const optedIn = env.NODE_USE_ENV_PROXY === "1" || flags.some((flag) => /^--use-env-proxy(?:=true)?$/.test(flag.replace(/["']/g, "")));
  if (proxyValue && !bypass && !options.customFetch && !optedIn)
    return answer("proxy_unused", "A proxy variable is set but this process is not using it: start it with NODE_USE_ENV_PROXY=1 (Node 22.21+ on the 22 line, or 24.5+), or pass createLittleDB({ fetch }).");
  let proxy: URL | undefined;
  try { if (proxyValue && !bypass) proxy = new URL(proxyValue); } catch { /* Never echo env values. */ }
  const proxyHostname = proxy?.hostname.replace(/^\[|\]$/g, "");
  if (proxy && chain.some((entry) => connectCodes.has(entry.code) && (
    ((entry.address === proxyHostname || entry.hostname === proxyHostname) && (entry.port === undefined || entry.port === Number(proxy.port || (proxy.protocol === "https:" ? 443 : 80)))) ||
    entry.reason.includes(proxy.host) ||
    entry.reason.includes(`${proxyHostname}:${proxy.port || (proxy.protocol === "https:" ? "443" : "80")}`)
  ))) return answer("proxy_unreachable", `Cannot reach the proxy at ${proxy.host}; check its host, port and network access.`);
  // A CONNECT proxy resolves the target itself. Local target DNS with opt-in therefore
  // means these variables did not take effect in this process. Require an explicit host.
  const targetHostname = target?.hostname.toLowerCase();
  const targetDns = targetHostname && chain.some((entry) => ["ENOTFOUND", "EAI_AGAIN"].includes(entry.code) && (
    entry.hostname !== undefined
      ? entry.hostname.toLowerCase() === targetHostname
      : entry.reason.split(/\s+/).some((part) => part.toLowerCase() === targetHostname)
  ));
  if (proxyValue && !bypass && !options.customFetch && optedIn && targetDns) {
    let version = "";
    try { const node = runtime?.versions?.node; if (typeof node === "string" && /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(node)) version = ` (this is ${node})`; } catch { /* Version metadata is optional. */ }
    return answer("proxy_unused", `The proxy variables are set, but this process connected directly. Node reads them only when it starts: set them before node starts, not in a .env file the app loads or a runtime assignment. It needs Node 22.21 or later on the 22 line, or 24.5 or later${version}.`);
  }
  if (isThisComputer(origin)) return answer("unreachable", `Cannot reach ${origin}. Check that it is running.`);
  return answer("unreachable", proxyValue
    ? `Cannot reach ${origin}. Check the destination and ${bypass ? "the intentional NO_PROXY bypass" : "proxy network access"}.`
    : `Cannot reach ${origin}. Behind a company proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1.`);
}
