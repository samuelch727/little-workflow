import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";
import { formatCliError } from "./network.js";

const config = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  homedir: () => config.home,
}));

const origin = "https://littledb.example";
const key = "ldbm_synthetic_key";
const sample = "synthetic-private-value";
const request = vi.fn<typeof fetch>();
const write = vi.fn();

beforeEach(async () => {
  config.home = await mkdtemp(join(tmpdir(), "littledb-api-"));
  const folder = join(config.home, ".config", "littledb");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "config.json"), JSON.stringify({
    url: origin,
    key,
    agentsUrl: "https://agents.example",
    project: { slug: "saved-project", name: "Saved project" },
    scopes: ["read", "deploy"],
  }));
  for (const name of ["LITTLEDB_URL", "LITTLEDB_PROJECT", "LITTLEDB_AGENTS_URL", "LITTLEDB_MANAGEMENT_KEY", "LITTLEDB_API_KEY"]) {
    vi.stubEnv(name, undefined);
  }
  vi.stubEnv("npm_command", undefined);
  request.mockReset().mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", request);
  write.mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    write(chunk);
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(config.home, { recursive: true, force: true });
});

test("makes one control-plane request with the saved login and project", async () => {
  vi.stubEnv("LITTLEDB_URL", `${origin}/`);
  vi.stubEnv("LITTLEDB_AGENTS_URL", "https://another-agents.example");
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_override");
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_synthetic_override");
  const json = '{"id":9007199254740993,"message":"littledb login"}';
  request.mockResolvedValueOnce(new Response(json));
  const path = "/v1/experiments/demo%3Aagent?cursor=a%2Fb%3F&limit=1";
  await main(["api", "get", path]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL(path, origin), {
    method: "GET",
    redirect: "manual",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${key}`,
      "x-littledb-project": "saved-project",
    },
  });
  expect(write).toHaveBeenCalledExactlyOnceWith(`${json}\n`);
});

test("passes inline JSON unchanged and prefers an explicit project", async () => {
  vi.stubEnv("LITTLEDB_PROJECT", "environment-project");
  const data = '{ "slug": "demo-harness", "kind": "harness", "stickyKey": "demo=1" }';
  await main(["api", "POST", "/v1/resolve", `--data=${data}`, "--project", "demo-project"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/resolve", origin), {
    method: "POST",
    redirect: "manual",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${key}`,
      "x-littledb-project": "demo-project",
      "content-type": "application/json",
    },
    body: data,
  });
});

test("reads a JSON file and falls back to the environment project", async () => {
  vi.stubEnv("LITTLEDB_PROJECT", "environment-project");
  const path = join(config.home, "demo request.json");
  const data = '{"kind":"harness","slug":"demo-harness"}\n';
  await writeFile(path, data);
  await main(["api", "POST", "/v1/resolve", "--data", `@${path}`]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/resolve", origin), expect.objectContaining({
    body: data,
    headers: expect.objectContaining({ "x-littledb-project": "environment-project" }),
  }));
});

test.each([
  "https://littledb.example/v1/traces",
  "https://other.example/v1/traces",
  "//other.example/v1/traces",
  "v1/traces",
  "/v10/traces",
  "/api/projects/demo/traces",
  "/v1/",
  "/v1/traces/",
  "/v1//traces",
  "/v1/../api/keys",
  "/v1/%2e%2e/api/keys",
  "/v1/%252e%252e/api/keys",
  "/v1/a%2fb",
  "/v1/a%5Cb",
  "/v1/a%3Fb",
  "/v1/a%23b",
  "/v1/a;traces",
  "/v1/%00traces",
  "/v1/traces%ZZ",
  "/v1/traces\\other",
  "/v1/tra\nces",
  "/v1/traces#fragment",
])("rejects a noncanonical request target %j before fetching", async (path) => {
  await expect(main(["api", "GET", path])).rejects.toThrow("Use a canonical /v1/<route> path");
  expect(request).not.toHaveBeenCalled();
});

test.each([
  ["GET"],
  ["GET", "/v1/traces", "/v1/datasets"],
  ["POST", "/v1/resolve", "--data"],
  ["POST", "/v1/resolve", "--data", "{}", "--data", "@other.json"],
  ["GET", "/v1/traces", "--project", "first", "--project=second"],
  ["GET", "/v1/traces", "--key", sample],
  ["GET", "/v1/traces", "--url", "https://other.example"],
])("requires exactly one explicit method and path with supported options (%j)", async (...args) => {
  await expect(main(["api", ...args])).rejects.toThrow(/^Usage: littledb api/);
  expect(request).not.toHaveBeenCalled();
});

test.each([
  { args: ["TRACE", "/v1/traces"], message: "Choose GET" },
  { args: ["GET", "/v1/traces", "--data", "{}"], message: "Use --data with a method" },
  { args: ["POST", "/v1/resolve", "--data", sample], message: "Provide valid JSON" },
  { args: ["POST", "/v1/resolve", "--data", `@${sample}.json`], message: "Could not read" },
  { args: ["GET", "/v1/traces", "--project", `${sample}\r\n`], message: "Choose a valid project slug" },
])("rejects invalid input with a fixed diagnostic ($message)", async ({ args, message }) => {
  const failure = await main(["api", ...args]).catch((error: unknown) => error);
  const diagnostic = formatCliError(failure, { verbose: true });
  expect(diagnostic).toContain(message);
  expect(diagnostic).not.toContain(sample);
  expect(request).not.toHaveBeenCalled();
});

test("requires a saved terminal login without attempting sign-in or discovery", async () => {
  await rm(join(config.home, ".config", "littledb", "config.json"));
  await expect(main(["api", "GET", "/v1/traces"])).rejects.toThrow("Run littledb login");
  expect(request).not.toHaveBeenCalled();
});

test("declines to use the saved credential when the configured origin differs", async () => {
  vi.stubEnv("LITTLEDB_URL", `https://${sample}.example`);
  const failure = await main(["api", "GET", "/v1/traces"]).catch((error: unknown) => error);
  const diagnostic = formatCliError(failure, { verbose: true });
  expect(diagnostic).toContain("saved sign-in is for a different LittleDB origin");
  expect(diagnostic).not.toContain(sample);
  expect(request).not.toHaveBeenCalled();
});

test.each([`${origin}/v1/other`, `https://other.example/${sample}`])("blocks redirects to %s", async (location) => {
  request.mockResolvedValueOnce(Response.redirect(location, 307));
  const failure = await main(["api", "POST", "/v1/resolve", "--data", "{}"]).catch((error: unknown) => error);
  const diagnostic = formatCliError(failure, { verbose: true });
  expect(diagnostic).toContain("HTTP 307. Redirects are disabled");
  expect(diagnostic).not.toContain(location);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/resolve", origin), expect.objectContaining({ redirect: "manual" }));
  expect(write).not.toHaveBeenCalled();
});

test.each([401, 403, 404, 500])("reports HTTP %i without exposing request or response values", async (status) => {
  request.mockResolvedValueOnce(new Response(`${sample} ${key}`, { status, statusText: sample }));
  const failure = await main(["api", "POST", `/v1/resolve?cursor=${sample}`, "--data", JSON.stringify(sample), "--verbose"])
    .catch((error: unknown) => error);
  const diagnostic = formatCliError(failure, { verbose: true });
  expect(diagnostic).toContain(`HTTP ${status}`);
  expect(diagnostic).not.toContain(sample);
  expect(diagnostic).not.toContain(key);
  expect(request).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
});

test("gives actionable guidance for a recognized REST validation error", async () => {
  request.mockResolvedValueOnce(Response.json({
    error: {
      code: "bad_request",
      message: "Invalid request",
      details: [{ path: sample, message: `Received ${key}` }],
    },
  }, { status: 400, headers: { "content-type": "application/json; charset=UTF-8" } }));
  const failure = await main(["api", "POST", "/v1/resolve", "--data", JSON.stringify(sample), "--verbose"])
    .catch((error: unknown) => error);
  expect(formatCliError(failure, { verbose: true })).toBe(
    "error: Error: LittleDB API returned HTTP 400 (bad_request). Invalid request. Check the JSON fields and query parameters against the route requirements.",
  );
  expect(write).not.toHaveBeenCalled();
});

test.each([
  { type: "text/html", body: `<p>${sample}</p>` },
  { type: "application/json", body: `${sample} ${key}` },
])("reports only the status for non-JSON error bodies ($type)", async ({ type, body }) => {
  request.mockResolvedValueOnce(new Response(body, { status: 400, headers: { "content-type": type } }));
  await expect(main(["api", "GET", "/v1/traces"])).rejects.toThrow(/^LittleDB API returned HTTP 400\.$/);
  expect(write).not.toHaveBeenCalled();
});

test.each([
  { label: "an echoed credential or input", code: "bad_request", message: `Invalid request. ${key} ${sample}` },
  { label: "an unknown code", code: "synthetic_private_value", message: "Invalid request" },
  { label: "a terminal control character", code: "bad_request", message: "Invalid request\u001b" },
  { label: "a line separator in the code", code: "bad_request\u2028", message: "Invalid request" },
])("uses status-only diagnostics for $label in a JSON error", async ({ code, message }) => {
  request.mockResolvedValueOnce(Response.json({ error: { code, message } }, { status: 400 }));
  const failure = await main(["api", "POST", `/v1/resolve?cursor=${sample}`, "--data", JSON.stringify(sample), "--verbose"])
    .catch((error: unknown) => error);
  expect(formatCliError(failure, { verbose: true })).toBe("error: Error: LittleDB API returned HTTP 400.");
  expect(write).not.toHaveBeenCalled();
});

test("falls back to the status when the error body exceeds the read limit", async () => {
  request.mockResolvedValueOnce(Response.json({
    error: { code: "bad_request", message: "Invalid request", details: "x".repeat(16 * 1024) },
  }, { status: 400 }));
  await expect(main(["api", "GET", "/v1/traces"])).rejects.toThrow(/^LittleDB API returned HTTP 400\.$/);
});

test.each([
  ['This needs the "write" permission.', ' (forbidden). This needs the "write" permission.'],
  [`Missing permission for ${sample}`, "."],
])("keeps the saved-sign-in hint for 403 errors", async (message, publicCopy) => {
  request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message } }, { status: 403 }));
  const failure = await main(["api", "GET", "/v1/traces"]).catch((error: unknown) => error);
  expect(formatCliError(failure)).toBe(
    `Error: LittleDB API returned HTTP 403${publicCopy} The saved sign-in lacks permission for this request.`,
  );
});

test("keeps transport errors and malformed JSON out of verbose diagnostics", async () => {
  request.mockRejectedValueOnce(new Error(sample, { cause: { message: key } }));
  const transport = await main(["api", "GET", `/v1/traces?after=${sample}`]).catch((error: unknown) => error);
  expect(formatCliError(transport, { verbose: true })).toBe("error: Error: Could not send the LittleDB API request.");
  expect(request).toHaveBeenCalledTimes(1);

  request.mockResolvedValueOnce(new Response(sample));
  const malformed = await main(["api", "GET", "/v1/traces"]).catch((error: unknown) => error);
  expect(formatCliError(malformed, { verbose: true })).toBe("error: Error: LittleDB API returned invalid JSON.");
  expect(write).not.toHaveBeenCalled();
});

test("returns quietly for a no-content response", async () => {
  request.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await main(["api", "GET", "/v1/traces"]);
  expect(write).not.toHaveBeenCalled();
});

test("lists api in CLI help and shows usage without sending a request", async () => {
  await main(["--help"]);
  expect(write).toHaveBeenLastCalledWith(expect.stringContaining("api <METHOD> <path>"));
  await main(["api", "--help"]);
  expect(write).toHaveBeenLastCalledWith(expect.stringContaining("Usage: littledb api"));
  expect(request).not.toHaveBeenCalled();
});
