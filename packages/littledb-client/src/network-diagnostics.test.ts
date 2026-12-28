import { afterEach, expect, test, vi } from "vitest";
import { diagnoseNetworkError, errorCauses, formatNetworkError, NetworkRequestError, safeMessage } from "./network-diagnostics.js";
import { createTransport, LittleDBError } from "./http.js";

const url = "https://littledb.invalid:8443/v1";
const proxy = "http://synthetic-user:p%40ss%20word@127.0.0.1:18888";
const coded = (code: string, message = code) => Object.assign(new Error(message), { code });
const nested = (error: unknown) => new TypeError("fetch failed", { cause: error });
const diagnose = (error: unknown, options: Partial<Parameters<typeof diagnoseNetworkError>[1]> = {}) =>
  diagnoseNetworkError(error, { url, env: {}, execArgv: [], ...options });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

test.each(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"])("classifies direct/unused-proxy %s", (code) => {
  expect(diagnose(nested(coded(code)))).toMatchObject({ problem: "unreachable", reason: `${code}: ${code}` });
  const result = diagnose(nested(coded(code)), { env: { HTTPS_PROXY: proxy } });
  expect(result.problem).toBe("proxy_unused");
  expect(result.hint).toContain("NODE_USE_ENV_PROXY=1");
  expect(result.hint).toContain("22.21+");
  expect(result.hint).toContain("24.5+");
});
test.each(["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"])("a refused %s is a program that isn't running, not a proxy problem", (local) => {
  const refused = Object.assign(coded("ECONNREFUSED"), { address: "127.0.0.1", port: 8080 });
  expect(diagnose(nested(refused), { url: `${local}/v1` })).toMatchObject({ problem: "unreachable", hint: `Cannot reach ${local}. Check that it is running.` });
  for (const env of [{}, { HTTPS_PROXY: proxy }]) {
    const lines = formatNetworkError(new NetworkRequestError(local, nested(refused)), { env });
    expect(lines).toContain(`Nothing answers at ${local}. Check that it is running.`);
    expect(lines).not.toMatch(/HTTPS_PROXY|company proxy/);
  }
  // The proxy itself can be on this computer too.
  const viaProxy = Object.assign(coded("ECONNREFUSED"), { address: "127.0.0.1", port: 18888 });
  expect(formatNetworkError(new NetworkRequestError("https://littledb.example", nested(viaProxy)), { env: { HTTPS_PROXY: proxy } })).toContain("Check the proxy user/password");
});
test.each(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"])("detects %s without printing its value", (name) => {
  const result = diagnose(coded("ENOTFOUND"), { env: { [name]: proxy } });
  expect(result.problem).toBe("proxy_unused");
  expect(JSON.stringify(result)).not.toContain(proxy);
});
test.each([
  { NODE_USE_ENV_PROXY: "1" },
  { NODE_OPTIONS: "--use-env-proxy" },
  { NODE_OPTIONS: '"--use-env-proxy" --use-system-ca' },
])("honors explicit environment proxy opt-in %j", (flags) => {
  expect(diagnose(coded("ENOTFOUND"), { env: { HTTPS_PROXY: proxy, ...flags } }).problem).toBe("unreachable");
});
test("honors execArgv opt-in and custom fetch", () => {
  expect(diagnose(coded("ENOTFOUND"), { env: { HTTPS_PROXY: proxy }, execArgv: ["--use-env-proxy"] }).problem).toBe("unreachable");
  expect(diagnose(coded("ENOTFOUND"), { env: { HTTPS_PROXY: proxy }, customFetch: true }).problem).toBe("unreachable");
});
test.each(["ENOTFOUND", "EAI_AGAIN"])("target DNS %s with opt-in explains startup-only proxy variables and Node floor", (code) => {
  const error = nested(Object.assign(coded(code, `getaddrinfo ${code} littledb.invalid`), { hostname: "littledb.invalid" }));
  const env = { HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: "1" };
  const result = diagnose(error, { env });
  expect(result.problem).toBe("proxy_unused");
  expect(result.hint).toContain("Node reads them only when it starts");
  expect(result.hint).toContain("not in a .env file the app loads or a runtime assignment");
  expect(result.hint).toContain("Node 22.21 or later on the 22 line, or 24.5 or later");
  expect(result.hint).toContain(`this is ${process.versions.node}`);
  // These two cases keep the original case A / G guidance.
  expect(diagnose(error, { env: { HTTPS_PROXY: proxy } }).hint).toContain("NODE_USE_ENV_PROXY=1");
  expect(diagnose(error, { env: { ...env, NO_PROXY: "littledb.invalid" } }).hint).toContain("NO_PROXY bypass");
  expect(diagnose(error, { env, customFetch: true }).problem).toBe("unreachable");
  expect(diagnose(error, { env: {} }).problem).toBe("unreachable");
});
test.each([
  { env: { HTTPS_PROXY: proxy, NODE_OPTIONS: "--use-env-proxy" }, execArgv: [] },
  { env: { HTTPS_PROXY: proxy }, execArgv: ["--use-env-proxy"] },
])("target DNS also detects startup flag opt-in %j", (options) => {
  expect(diagnose(coded("ENOTFOUND", "getaddrinfo ENOTFOUND littledb.invalid"), options).problem).toBe("proxy_unused");
});
test.each([
  coded("ENOTFOUND"),
  Object.assign(coded("ENOTFOUND"), { hostname: "other.invalid" }),
  coded("ENOTFOUND", "getaddrinfo ENOTFOUND other.littledb.invalid"),
  coded("ENOTFOUND", "getaddrinfo ENOTFOUND littledb.invalid.example"),
  Object.assign(coded("ECONNREFUSED"), { hostname: "littledb.invalid" }),
])("opt-in alone and unrelated DNS/connect errors do not imply unused proxy: %j", (error) => {
  expect(diagnose(error, { env: { HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: "1" } }).problem).toBe("unreachable");
});
test("target DNS hint omits an unavailable runtime version, including absent process and throwing versions", () => {
  const error = Object.assign(coded("ENOTFOUND"), { hostname: "littledb.invalid" });
  const options = { env: { HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: "1" } };
  for (const runtime of [undefined, {}, Object.defineProperty({}, "versions", { get() { throw new Error("unreadable"); } })]) {
    vi.stubGlobal("process", runtime);
    try {
      const result = diagnose(error, options);
      expect(result.problem).toBe("proxy_unused");
      expect(result.hint).toContain("Node 22.21");
      expect(result.hint).not.toContain("this is");
    } finally { vi.unstubAllGlobals(); }
  }
});
test.each(["littledb.invalid", "littledb.invalid:8443", ".invalid", "*.invalid", "*"])("honors intentional NO_PROXY=%s", (NO_PROXY) => {
  const result = diagnose(coded("ENOTFOUND"), { env: { HTTPS_PROXY: proxy, NO_PROXY } });
  expect(result.problem).toBe("unreachable");
  expect(result.hint).toContain("NO_PROXY bypass");
});
test("lower-case no_proxy takes precedence and unrelated bypass does not mask an unused proxy", () => {
  expect(diagnose(coded("ENOTFOUND"), { env: { HTTPS_PROXY: proxy, NO_PROXY: "*", no_proxy: "other.invalid" } }).problem).toBe("proxy_unused");
});
test.each([407, 403, 502])("recognizes tunneled proxy HTTP %s inside AggregateError", (status) => {
  const error = nested(new AggregateError([new Error("Request was cancelled.", {
    cause: coded("UND_ERR_ABORTED", `Proxy response (${status}) !== 200 when HTTP Tunneling`),
  })]));
  const result = diagnose(error);
  expect(result.problem).toBe(status === 407 ? "proxy_auth" : "proxy_refused");
  expect(result.reason).toContain(`Proxy response (${status})`);
  expect(result.hint).toContain(status === 407 ? "percent-encode" : `HTTP ${status}`);
});
test("identifies a refused proxy address, including aggregate connection attempts", () => {
  const error = nested(new AggregateError([Object.assign(coded("ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:18888"), { address: "127.0.0.1", port: 18888 })]));
  const result = diagnose(error, { env: { HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: "1" } });
  expect(result).toMatchObject({ problem: "proxy_unreachable" });
  expect(result.hint).toContain("127.0.0.1:18888");
  expect(JSON.stringify(result)).not.toMatch(/synthetic-user|p%40ss|p@ss/);
});
test.each(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_GET_ISSUER_CERT"])("explains trust for %s", (code) => {
  const result = diagnose(nested(coded(code)));
  expect(result.problem).toBe("tls");
  expect(result.reason).toContain(code);
  expect(result.hint).toContain("NODE_EXTRA_CA_CERTS");
  expect(result.hint).toContain("--use-system-ca");
});
test.each(["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_TLS_CERT_ALTNAME_INVALID"])("preserves validity failure %s without suggesting a CA bypass", (code) => {
  const result = diagnose(nested(coded(code)));
  expect(result.problem).toBe("tls");
  expect(result.reason).toContain(code);
  expect(result.hint).not.toMatch(/inspect|NODE_EXTRA_CA_CERTS/);
  expect(result.hint).toMatch(/certificate/);
});
test("unknown causes have no speculative hint", () => {
  expect(diagnose(nested(new Error("custom failure")))).toEqual({ problem: "unknown", reason: "custom failure" });
});
test("bounds deep, broad and cyclic cause graphs and tolerates throwing getters", () => {
  const root = new Error("root"); root.cause = root;
  expect(errorCauses(root)).toHaveLength(1);
  let deep: Error = coded("ENOTFOUND");
  for (let i = 0; i < 100; i++) deep = new Error(`level ${i}`, { cause: deep });
  expect(errorCauses(deep)).toHaveLength(17);
  expect(errorCauses(new AggregateError(Array.from({ length: 1000 }, (_, i) => coded(String(i)))))).toHaveLength(64);
  expect(() => diagnose(Object.defineProperty({}, "cause", { get() { throw new Error("private"); } }))).not.toThrow();
});
test("selects deepest meaningful cause over a later shallow aggregate sibling", () => {
  const result = diagnose(new AggregateError([nested(nested(coded("ENOTFOUND", "deep DNS"))), new Error("shallow")]));
  expect(result.reason).toBe("ENOTFOUND: deep DNS");
});
test("works without process and does not suggest Node opt-in on workerd", () => {
  vi.stubGlobal("process", undefined);
  try { expect(diagnoseNetworkError(coded("ENOTFOUND"), { url }).problem).toBe("unreachable"); }
  finally { vi.unstubAllGlobals(); }
});
test("redacts raw/encoded URL userinfo, spaces, controls and configured keys", async () => {
  const key = "invented-short-api-key";
  const urls = ["http://synthetic-user:p@ss word@proxy.example:8080", "https://synthetic-user:p%40ss%20word@proxy.example:8080", encodeURIComponent("https://synthetic-user:p@ss word@proxy.example:8080")];
  const error = nested(coded("ENOTFOUND", `${urls.join(" ")} ${key} ${encodeURIComponent(key)}\nsecond line`));
  const transport = createTransport({ url, apiKey: key, fetch: async () => { throw error; } });
  const failure = await transport.request("POST", "/ingest", {}).catch((e: unknown) => e) as LittleDBError;
  expect(failure.cause).toBe(error);
  expect(failure).toMatchObject({ status: 0, code: "network", problem: "unreachable", retryable: true });
  expect(failure.message).not.toMatch(/synthetic-user|p@ss|p%40ss|p%2540ss|invented-short-api-key|\n/);
  expect(failure.hint).not.toMatch(/synthetic-user|p@ss|p%40ss/);
  expect(safeMessage("ldbm_1234567890\u000712345678901234")).toBe("[redacted]");
});
test("HTTP error messages redact the actual key and userinfo too", async () => {
  const key = "synthetic/key";
  const transport = createTransport({ url, apiKey: key, fetch: async () => new Response(`https://user:p%40ss@proxy.example ${key} ${encodeURIComponent(key)}`, { status: 500 }) });
  await expect(transport.request("GET", "/subjects")).rejects.toThrow("[redacted]");
  const failure = await transport.request("GET", "/subjects").catch((e: unknown) => e) as LittleDBError;
  expect(failure.message).not.toContain(key);
  expect(failure.message).not.toContain("p%40ss");
});
test("timeouts keep code/status, original cause, and explicit duration", async () => {
  let original: unknown;
  const transport = createTransport({ url, apiKey: "synthetic", timeoutMs: 8, fetch: async (_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener("abort", () => { original = init!.signal!.reason; reject(original); }, { once: true });
  }) });
  const error = await transport.request("GET", "/subjects").catch((e: unknown) => e) as LittleDBError;
  expect(error).toMatchObject({ status: 0, code: "timeout", retryable: true, cause: original });
  expect(error.message).toContain("after 8 ms");
});

test("does not redact an actionable @ hint after an already redacted URL", () => {
  const text = "http://***@proxy.example:8080. Check credentials; percent-encode @ : / and spaces.";
  expect(safeMessage(safeMessage(text))).toBe(text);
});
test.each([
  { proxy: "http://[::1]:18888", address: "::1", port: 18888, code: "ECONNREFUSED" },
  { proxy: "http://proxy.example:18888", hostname: "proxy.example", code: "ENOTFOUND" },
])("identifies proxy DNS and IPv6 failures: $proxy", ({ proxy, ...fields }) => {
  expect(diagnose(Object.assign(new Error("proxy connection failed"), fields), { env: { HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: "1" } }).problem).toBe("proxy_unreachable");
});
test("an unused proxy can also explain a timeout, while custom fetch remains respected", () => {
  const error = new DOMException("timed out", "TimeoutError");
  expect(diagnose(error, { timedOut: true, env: { HTTPS_PROXY: proxy } }).problem).toBe("proxy_unused");
  expect(diagnose(error, { timedOut: true, customFetch: true, env: { HTTPS_PROXY: proxy } }).problem).toBe("unreachable");
});

test.each(["http://user:synthetic-pass@proxy.example:8080.", "http://user:synthetic-pass@代理.example:8080."])("strips userinfo before punctuation and international hostnames", (url) => {
  expect(safeMessage(url)).not.toContain("synthetic-pass");
  expect(safeMessage(url)).not.toContain("user:");
});
