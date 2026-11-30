import { afterEach, expect, test, vi } from "vitest";
import { cliFetch, formatCliError } from "./network.js";
import { safeMessage } from "./auth.js";
import { hasProxyEnvironment, proxyStartup } from "./proxy.js";
import { formatNetworkError } from "../network-diagnostics.js";

afterEach(() => vi.unstubAllGlobals());
const coded = (code: string, message = code) => Object.assign(new Error(message), { code });

test.each(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"])("automatically enables %s once", (name) => {
  const env = { [name]: "http://synthetic.invalid" };
  expect(hasProxyEnvironment(env)).toBe(true);
  expect(proxyStartup(env, new Set(["--use-env-proxy"]))).toBe("restart");
  expect(proxyStartup({ ...env, NODE_USE_ENV_PROXY: "1" }, new Set())).toBe("run");
});
test.each(["0", "", "false", "1"])("respects explicit NODE_USE_ENV_PROXY=%s", (value) => {
  expect(proxyStartup({ HTTPS_PROXY: "http://synthetic.invalid", NODE_USE_ENV_PROXY: value }, new Set())).toBe("run");
});
test("does not restart without a nonempty proxy, and explains old Node support", () => {
  expect(proxyStartup({ HTTPS_PROXY: "" }, new Set())).toBe("run");
  expect(() => proxyStartup({ HTTP_PROXY: "synthetic" }, new Set())).toThrow("Node.js 22.21.0+ or 24.5.0+");
  expect(() => proxyStartup({ HTTP_PROXY: "http://synthetic.invalid" }, new Set())).toThrow("Upgrade Node.js");
});
test.each(["http://user:p%40ss@bad host:8", "http://user:p%40ss@host:999999", "http://user:p%xxss@host:80", "socks://user:p%40ss@host:80"])("rejects invalid proxy configuration without echoing it", (url) => {
  expect(() => proxyStartup({ HTTP_PROXY: url }, new Set(["--use-env-proxy"]))).toThrow(/^Use a valid http or https proxy URL in HTTP_PROXY; percent-encode reserved @ : \/ characters in credentials\.$/);
});

test.each(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "ENETUNREACH"])("identifies the destination for %s without a proxy", async (code) => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("fetch failed", { cause: coded(code) })));
  const failure = await cliFetch("https://internal.example:8443/login").catch((e: unknown) => e);
  const message = formatCliError(failure, { env: {} });
  expect(message).toContain(code);
  expect(message).toContain("Cannot reach https://internal.example:8443");
  expect(message).toContain("HTTPS_PROXY and NO_PROXY for internal hosts");
  expect(message.split("\n")).toHaveLength(2);
});

test.each(["SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT"])("explains CA configuration for nested %s", (code) => {
  const error = new Error("fetch failed", { cause: new AggregateError([coded("ECONNREFUSED"), new Error("TLS", { cause: coded(code) })]) });
  const message = formatCliError(error, { env: { HTTPS_PROXY: "never printed" } });
  expect(message).toContain("HTTPS inspection");
  expect(message).toContain("NODE_EXTRA_CA_CERTS");
  expect(message).toContain("--use-system-ca");
  expect(message).not.toContain("never printed");
  expect(message).not.toContain("Check the proxy");
});

test.each(["Request was cancelled.", "407 Proxy Authentication Required", "ECONNREFUSED"])("gives proxy guidance for %s", (message) => {
  const error = new TypeError("fetch failed", { cause: coded(message, message) });
  const text = formatCliError(error, { env: { http_proxy: "do not print this value" } });
  expect(text).toContain("Check the proxy user/password");
  expect(text).toContain("percent-encode reserved @ : /");
  expect(text).not.toContain("do not print this value");
});

test("verbose preserves each nested and aggregate cause safely, even with cycles", () => {
  const username = "synthetic-user";
  const password = "p@ss:/word";
  const key = `ldbm_${"secret".repeat(6)}`;
  const a = new Error(`http://${username}:${password}@proxy.example:8080 ${key}`);
  const b = new Error(`https://${username}:${encodeURIComponent(password)}@proxy.example:8080`);
  const root = new Error("fetch failed", { cause: new AggregateError([a, new Error("nested", { cause: b })], "aggregate") });
  a.cause = root;
  for (const verbose of [false, true]) {
    const text = formatCliError(root, { verbose, env: {} });
    expect(text).toContain("http://***@proxy.example:8080");
    expect(text).toContain("https://***@proxy.example:8080");
    for (const secret of [username, password, encodeURIComponent(password), key]) expect(text).not.toContain(secret);
    for (const part of ["fetch failed", "aggregate", "nested", "[redacted]"]) expect(text).toContain(part);
    if (verbose) expect(text).toContain("error.cause.errors[1].cause");
  }
});

test("redacts multiple URL schemes, encodings and keys in all CLI output", () => {
  const text = safeMessage("HTTP://u:p%40ss@a https://x:y@b ftp://z:q@c ldbak_123456789012345678901234\u0007");
  expect(text).toBe("HTTP://***@a https://***@b ftp://***@c [redacted]");
  expect(safeMessage("ldbm_1234567890\u000712345678901234")).toBe("[redacted]");
  expect(safeMessage(encodeURIComponent("http://user:p%40ss@proxy.example:80"))).toBe("http%3A%2F%2F***%40proxy.example%3A80");
});
test("formats primitive and non-Error causes without inspecting arbitrary properties", () => {
  expect(formatCliError({ message: "failed", cause: "offline", secret: "never" }, { env: {} })).toBe("Error: failed -> offline");
});
test("shared diagnostics work with no process global", () => {
  vi.stubGlobal("process", undefined);
  try {
    expect(formatNetworkError(coded("ENOTFOUND"))).toContain("HTTPS_PROXY and NO_PROXY");
  } finally { vi.unstubAllGlobals(); }
});

test.each(["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "ERR_TLS_CERT_ALTNAME_INVALID"])("keeps certificate validity failures accurate: %s", (code) => {
  const message = formatCliError(coded(code), { env: {} });
  expect(message).toContain(code);
  expect(message).not.toContain("HTTPS inspection");
  expect(message).toMatch(/certificate (?:is expired|does not match)/);
});
