import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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
  for (const name of ["LITTLEDB_URL", "LITTLEDB_PROJECT", "LITTLEDB_AGENTS_URL", "LITTLEDB_MANAGEMENT_KEY", "LITTLEDB_API_KEY", "LITTLEDB_SESSION_TOKEN"]) {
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

test.each([
  "Do this in LittleDB in your browser. A terminal sign-in can't.",
  "A terminal makes keys for apps, with ingest, resolve and feedback only. Make other keys in the browser.",
])("says where to do what a saved sign-in is refused: %s", async (message) => {
  request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message } }, { status: 403 }));
  const failure = await main(["api", "POST", "/v1/subjects/harness:support/promote", "--data", "{}"]).catch((error: unknown) => error);
  expect(formatCliError(failure)).toBe(`Error: LittleDB API returned HTTP 403 (forbidden). ${message}`);
  expect(write).not.toHaveBeenCalled();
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
  expect(write).toHaveBeenLastCalledWith(expect.stringContaining("api <METHOD> /v1/<route>"));
  await main(["api", "--help"]);
  expect(write).toHaveBeenLastCalledWith(expect.stringContaining("Usage: littledb api"));
  expect(request).not.toHaveBeenCalled();
});

test("filters memory people with the project admin credential and sends selectors only to LittleDB", async () => {
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_synthetic_admin");
  const people = { people: [{ user: "invented-person", layers: [{ id: "msp_demo", name: "Fixture layer", files: 1, copies: 1 }] }] };
  request.mockResolvedValueOnce(Response.json(people));
  await main(["memory", "people", "--layer", "msp_demo", "--q", "invented & value"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/people?layer=msp_demo&q=invented+%26+value", origin), {
    method: "GET", redirect: "manual", headers: { accept: "application/json", authorization: "Bearer ldb_synthetic_admin" },
  });
  expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(people)}\n`);
});

test.each([
  { args: [], scope: "production", env: "production" },
  { args: ["--scope", "branch:dev"], scope: "branch:dev", env: "dev" },
])("opens managed memory in $env and prints the audit notice first", async ({ args, scope, env }) => {
  const opened = { user: "invented-person", spaces: [{
    copy: { user: "invented-person", groups: { org: "invented-org", agent: "agt_demo", scope } },
    files: [{ path: "note.md", content: "Invented note" }],
  }] };
  request.mockResolvedValueOnce(Response.json(opened));
  await main(["memory", "people", "open", "invented-person", "--group", "org=invented-org", "--layer", "msp_demo", "--agent", "agt_demo", ...args]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/people/open", origin), expect.objectContaining({
    method: "POST", body: JSON.stringify({ user: "invented-person", groups: { org: "invented-org" }, layer: "msp_demo", keys: { agent: "agt_demo", scope }, env }),
  }));
  expect(write.mock.calls).toEqual([
    ["This memory open is recorded in the audit log.\n"],
    [`${JSON.stringify(opened)}\n`],
  ]);
});

test("resolves a People Open slug inside the project with only --env", async () => {
  request.mockResolvedValueOnce(Response.json({ agent: { name: "support.desk", id: "agt_fixture" } }));
  request.mockResolvedValueOnce(Response.json({ user: "invented-person", spaces: [] }));
  await main(["memory", "people", "open", "invented-person", "--agent", "support.desk",
    "--env", "demo.qa", "--project", "fixture-project"]);
  expect(request.mock.calls.map(([target]) => String(target))).toEqual([
    `${origin}/v1/agents/support.desk`, `${origin}/v1/memory/people/open`,
  ]);
  expect(request.mock.calls.every(([, init]) =>
    new Headers(init?.headers).get("x-littledb-project") === "fixture-project")).toBe(true);
  expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
    user: "invented-person", groups: {}, keys: { agent: "agt_fixture", scope: "branch:demo.qa" }, env: "demo.qa",
  });
  expect(write.mock.calls[0]).toEqual(["This memory open is recorded in the audit log.\n"]);
});

test("refuses a mismatched People Open slug without opening any person", async () => {
  request.mockResolvedValueOnce(Response.json({ agent: { name: "another-agent", id: "agt_fixture" } }));
  await expect(main(["memory", "people", "open", "invented-person", "--agent", "support.desk", "--scope", "production"]))
    .rejects.toThrow("Could not resolve the managed agent in the selected project.");
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/agents/support.desk", origin), expect.objectContaining({ method: "GET" }));
  expect(write).not.toHaveBeenCalled();
});

test("keeps app forget on its existing route", async () => {
  request.mockResolvedValueOnce(Response.json({ files: 1 }));
  await main(["memory", "people", "forget", "invented-person", "--group", "org=invented-org", "--yes"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/person?user=invented-person&groups=%7B%22org%22%3A%22invented-org%22%7D", origin), expect.objectContaining({ method: "DELETE" }));
});

const managedForget = ["memory", "people", "forget", "invented-person", "--agent", "demo-agent"];
const managedIdentity = { agent: { id: "agt_fixture", name: "demo-agent" } };

const forgetPending = "Their memory can no longer be opened. The rest of its history is being removed now.\n";

describe.each([
  {
    operation: "app forget", args: ["memory", "people", "forget", "invented-person", "--yes"],
    requests: [["DELETE", "/v1/memory/person?user=invented-person&groups=%7B%7D"]],
    result: { files: 12 }, pendingLine: forgetPending,
  },
  {
    operation: "environment-scoped forget", args: ["memory", "people", "forget", "invented-person", "--env", "demo.qa", "--yes"],
    requests: [["POST", "/v1/memory/people/forget"]],
    result: { files: 12 }, pendingLine: forgetPending,
  },
  {
    operation: "managed forget", args: [...managedForget, "--yes"],
    requests: [["GET", "/v1/agents/demo-agent"], ["POST", "/v1/memory/people/forget"]],
    lookup: managedIdentity, result: { files: 12 }, pendingLine: forgetPending,
    audit: "This managed memory forget is recorded in the audit log.\n",
  },
  {
    operation: "environment clear", args: ["memory", "env", "clear", "demo.qa", "--yes"],
    requests: [["POST", "/v1/memory/environments/demo.qa/clear"]],
    result: { memoryEnv: "demo.qa", copies: 3, files: 12 },
    pendingLine: "Its memories can no longer be opened. The rest of their history is being removed now.\n",
  },
])("$operation purge response", ({ args, requests, lookup, result, pendingLine, audit }) => {
  test.each([true, false])("preserves the JSON receipt and reports pending cleanup only when flagged (%s)", async pending => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    if (lookup) request.mockResolvedValueOnce(Response.json(lookup));
    const receipt = { ...result, ...(pending ? { purgePending: true } : {}) };
    request.mockResolvedValueOnce(Response.json(receipt, { status: pending ? 202 : 200 }));
    await main(args);

    expect(request.mock.calls.map(([url, init]) => [init?.method, String(url).slice(origin.length)])).toEqual(requests);
    expect(write.mock.calls).toEqual([...(audit ? [[audit]] : []), [`${JSON.stringify(receipt)}\n`]]);
    if (pending) expect(stderr).toHaveBeenCalledExactlyOnceWith(pendingLine);
    else expect(stderr).not.toHaveBeenCalled();
  });
});

test("previews scoped managed Forget without any network request", async () => {
  await main([...managedForget, "--env", "demo.qa", "--scope", "branch:demo.qa"]);
  expect(request).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"scope":"branch:demo.qa","groups":{},"env":"demo.qa"'));
});

test.each([
  { credential: "LITTLEDB_MANAGEMENT_KEY", token: "ldbm_synthetic_scoped" },
  { credential: "LITTLEDB_SESSION_TOKEN", token: "synthetic-session" },
])("uses $credential for confirmed, scoped managed Forget", async ({ credential, token }) => {
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv(credential, token);
  request.mockResolvedValueOnce(Response.json(managedIdentity)).mockResolvedValueOnce(Response.json({ files: 1 }));
  await main([...managedForget, "--scope", "branch:demo.qa", "--env", "demo.qa", "--group", "org=fixture-org", "--project", "fixture-project", "--yes"]);
  expect(request.mock.calls.map(([target]) => String(target))).toEqual([
    `${origin}/v1/agents/demo-agent`, `${origin}/v1/memory/people/forget`,
  ]);
  expect(request.mock.calls.every(([, init]) => {
    const headers = new Headers(init?.headers);
    return headers.get("authorization") === `Bearer ${token}` && headers.get("x-littledb-project") === "fixture-project";
  })).toBe(true);
  expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toEqual({
    user: "invented-person", groups: { org: "fixture-org" }, keys: { agent: "agt_fixture", scope: "branch:demo.qa" }, env: "demo.qa",
  });
  expect(write.mock.calls[0]).toEqual(["This managed memory forget is recorded in the audit log.\n"]);
});

test.each([
  { args: ["--env", "demo.qa"], scope: "branch:demo.qa", env: "demo.qa" },
  { args: ["--env", "production"], scope: "production", env: "production" },
  { args: ["--scope", "branch:dev"], scope: "branch:dev", env: "dev" },
  { args: ["--scope", "production"], scope: "production", env: "production" },
])("confirms managed Forget with the single selector $args", async ({ args, scope, env }) => {
  request.mockResolvedValueOnce(Response.json(managedIdentity)).mockResolvedValueOnce(Response.json({ files: 1 }));
  await main([...managedForget, ...args, "--yes"]);
  expect(request.mock.calls.map(([target]) => String(target))).toEqual(
    [
      `${origin}/v1/agents/demo-agent`,
      `${origin}/v1/memory/people/forget`,
    ],
  );
  expect(request).toHaveBeenLastCalledWith(new URL("/v1/memory/people/forget", origin), expect.objectContaining({
    method: "POST", body: JSON.stringify({ groups: {}, user: "invented-person", keys: { agent: "agt_fixture", scope }, env }),
  }));
});

test.each([
  ["People Open", ["memory", "people", "open", "invented-person", "--agent", "support.desk"]],
  ["managed Forget", [...managedForget, "--yes"]],
] as const)("rejects conflicting flags for %s before any request", async (_command, args) => {
  const failure = await main([...args, "--env", "demo.qa", "--scope", "branch:dev"]).catch((error: unknown) => error);
  expect(formatCliError(failure)).toBe("Error: --scope must match the selected memory environment.");
  expect(request).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test("previews the exact managed selector without credentials or a request", async () => {
  await rm(config.home, { recursive: true, force: true });
  await main([...managedForget, "--project", "demo-project", "--scope", "branch:dev", "--group", "org=invented-org"]);
  expect(request).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledExactlyOnceWith(
    'Would forget managed personal memory for {"project":"demo-project","user":"invented-person","agent":"demo-agent","scope":"branch:dev","groups":{"org":"invented-org"},"env":"dev"}. Add --yes to confirm.\n',
  );
});

test("previews the default scope and saved project without a request", async () => {
  await main(managedForget);
  expect(request).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledExactlyOnceWith(
    'Would forget managed personal memory for {"project":"saved-project","user":"invented-person","agent":"demo-agent","scope":"production","groups":{},"env":"production"}. Add --yes to confirm.\n',
  );
});

test.each(["management key", "admin session"])("confirms managed forget with a %s and reports the audit", async (kind) => {
  vi.stubEnv("LITTLEDB_URL", origin);
  const credential = kind === "management key" ? "ldbm_explicit_management_fixture" : "synthetic-session";
  vi.stubEnv(kind === "management key" ? "LITTLEDB_MANAGEMENT_KEY" : "LITTLEDB_SESSION_TOKEN", credential);
  request.mockResolvedValueOnce(Response.json(managedIdentity)).mockResolvedValueOnce(Response.json({ files: 1 }));
  await main([...managedForget, "--yes", "--project", "demo-project"]);
  const headers = expect.objectContaining({ authorization: `Bearer ${credential}`, "x-littledb-project": "demo-project" });
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenNthCalledWith(1, new URL("/v1/agents/demo-agent", origin), expect.objectContaining({ method: "GET", headers }));
  expect(request).toHaveBeenNthCalledWith(2, new URL("/v1/memory/people/forget", origin), expect.objectContaining({
    method: "POST", body: JSON.stringify({ groups: {}, user: "invented-person", keys: { agent: "agt_fixture", scope: "production" }, env: "production" }), headers,
  }));
  expect(write.mock.calls).toEqual([["This managed memory forget is recorded in the audit log.\n"], ['{"files":1}\n']]);
});

test("does not claim an audit on refusal and sends the exact branch and memory organization", async () => {
  request.mockResolvedValueOnce(Response.json(managedIdentity));
  request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: sample } }, { status: 403 }));
  const failure = await main([...managedForget, "--scope", "branch:dev", "--group", "org=invented-org", "--yes"]).catch((error: unknown) => error);
  expect(formatCliError(failure, { verbose: true })).toContain("HTTP 403");
  expect(formatCliError(failure, { verbose: true })).not.toContain(sample);
  expect(request).toHaveBeenNthCalledWith(2, new URL("/v1/memory/people/forget", origin), expect.objectContaining({
    method: "POST", body: JSON.stringify({ groups: { org: "invented-org" }, user: "invented-person", keys: { agent: "agt_fixture", scope: "branch:dev" }, env: "dev" }),
    headers: expect.objectContaining({ authorization: `Bearer ${key}`, "x-littledb-project": "saved-project" }),
  }));
  expect(write).not.toHaveBeenCalled();
});

test.each([{}, { agent: { id: "agt_other", name: "other-agent" } }, { agent: { id: "bad/id", name: "demo-agent" } }])(
  "never sends a forget when the managed agent cannot be resolved from %j", async (payload) => {
    request.mockResolvedValueOnce(Response.json(payload));
    await expect(main([...managedForget, "--yes"])).rejects.toThrow("Could not resolve the managed agent in the selected project.");
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  },
);

test("refuses a project key locally for managed forget", async () => {
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_synthetic_admin");
  await expect(main([...managedForget, "--yes"])).rejects.toThrow("Managed Forget needs an organization management key");
  expect(request).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test("lists managed forget in both help entry points", async () => {
  for (const args of [["--help"], ["memory", "--help"]]) {
    await main(args);
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining("memory people forget <user> --agent <slug> [--scope <scope>]"));
  }
  expect(write).toHaveBeenLastCalledWith(expect.stringContaining("Run without --yes to preview the target."));
  expect(request).not.toHaveBeenCalled();
});

describe("explicit memory groups", () => {
  const groups = { customer: "台北:%3A&one=two", team: "same" };
  const flags = ["--group", "customer=" + groups.customer, "--group=team=same"];
  const user = "same:user";
  const other = { customer: "台北::&one=two", team: "same" };
  const file = { path: "note.md", content: "only the first copy" };

  test("lists, opens and simulates forgetting just one customer with a repeated team and user", async () => {
    const copies = new Map([[groups.customer, file], [other.customer, { path: "note.md", content: sample }]]);
    request.mockImplementation(async (target, init) => {
      const url = new URL(String(target));
      const body = init?.body && JSON.parse(String(init.body));
      const selected = body ? body.groups : JSON.parse(url.searchParams.get("groups")!);
      expect(selected).toEqual(groups);
      expect(url.searchParams.has("org") || url.searchParams.has("keys")).toBe(false);
      const files = [copies.get(selected.customer)];
      if (url.pathname.endsWith("/open")) {
        expect(body).toEqual({ user, groups });
        return Response.json({ user, spaces: [{ copy: { user, groups }, files }] });
      }
      if (init?.method === "DELETE") {
        expect(url.searchParams.get("user")).toBe(user);
        copies.delete(selected.customer);
        return Response.json({ files: 1 });
      }
      return Response.json({ groups, files });
    });
    await main(["memory", "list", "msp_demo", ...flags]);
    await main(["memory", "people", "open", user, ...flags]);
    await main(["memory", "people", "forget", user, ...flags, "--yes"]);
    expect(request).toHaveBeenCalledTimes(3);
    expect(String(request.mock.calls[0]![0])).toContain("?groups=%7B%22customer%22%3A%22%E5%8F%B0%E5%8C%97%3A%253A%26one%3Dtwo%22%2C%22team%22%3A%22same%22%7D");
    expect([...copies.keys()]).toEqual([other.customer]);
    expect(write.mock.calls.flat().join("")).toContain(JSON.stringify(groups));
    expect(write.mock.calls.flat().join("")).not.toContain(sample);
  });

  test.each(["tidy", "documents"])("withholds a %s list for another customer", async command => {
    request.mockResolvedValueOnce(Response.json({ groups: other, tidies: [], documents: [] }));
    await expect(main(["memory", command, "list", "msp_demo", ...flags])).rejects.toThrow("did not confirm");
    expect(write).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  test.each([undefined, other, { team: "other" }, { team: 3 }])("withholds answers for an unconfirmed copy (%j)", async bad => {
    request.mockResolvedValueOnce(Response.json({ groups: bad, files: [file] }));
    request.mockResolvedValueOnce(Response.json({ user, spaces: [{ copy: { user, groups: bad }, files: [file] }] }));
    await expect(main(["memory", "list", "msp_demo", ...flags])).rejects.toThrow("did not confirm");
    await expect(main(["memory", "people", "open", user, ...flags])).rejects.toThrow("did not confirm");
    expect(write).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
  });

  test.each([
    ["list", "shop", "--key", "customer=" + sample],
    ["people", "forget", user, "--org", sample, "--yes"],
    ["people", "open", user, "--agent", "desk", "--group", "scope=production"],
    ["people", "forget", user, "--agent", "desk", "--group", "agent=" + sample, "--yes"],
    ["list", "shop", "--group", "org=default"],
    ["people", "forget", user, "--group", "customer=", "--yes"],
    ["people", "forget", user, "--group", "team=same", "--yes"],
    ["documents", "add", "shop", "synthetic", "--group", "customer=" + sample],
    ["tidy", "shop", "--group", "person=" + sample],
    ["people"],
  ])("rejects conflicting selectors before lookup or file access (%s)", async (...args) => {
    const failure = await main(["memory", ...args, ...flags]).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(formatCliError(failure, { verbose: true })).not.toContain(sample);
    expect(request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  test.each([
    ["list", "msp_demo"], ["people", "open", user], ["people", "forget", user, "--yes"],
    ["tidy", "msp_demo"], ["documents", "list", "msp_demo"],
  ])("shows the server's missing group names once on %s", async (...args) => {
    const message = "This layer has one copy for each customer and region. Say which one, such as customer=acme&region=acme.";
    request.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message, details: { private: sample } } }, { status: 400 }));
    const failure = await main(["memory", ...args, "--group", "team=" + sample]).catch((error: unknown) => error);
    const diagnostic = formatCliError(failure, { verbose: true });
    expect(diagnostic).toContain(message);
    expect(diagnostic).not.toContain(sample);
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  test.each([`Missing groups: ${key}`, "Missing groups: same", `Missing groups: team=${sample}`, `Missing groups: team\n${sample}`])(
    "redacts arbitrary 400 text", async message => {
      request.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message } }, { status: 400 }));
      await expect(main(["memory", "list", "msp_demo", ...flags])).rejects.toThrow(/^LittleDB API returned HTTP 400\.$/);
      expect(write).not.toHaveBeenCalled();
    });
});

test("lists one shared copy using repeated groups, including org", async () => {
  const groups = { org: "invented-org", customer: "invented=value", project: "fixture" };
  request.mockResolvedValueOnce(Response.json({ groups, files: [] }));
  await main(["memory", "list", "msp_demo", "--group", "org=invented-org", "--group", "customer=invented=value", "--group", "project=fixture"]);
  const target = new URL("/v1/memory/spaces/msp_demo/files", origin);
  target.searchParams.set("groups", JSON.stringify(groups));
  expect(request).toHaveBeenCalledExactlyOnceWith(target, expect.objectContaining({ method: "GET" }));
});

test.each([
  { args: ["list"], method: "GET", suffix: "" },
  { args: ["create", "demo.qa"], method: "POST", suffix: "", body: { name: "demo.qa" } },
  { args: ["use", "demo.qa", "--agent", "support.desk", "--branch", "dev_2"], method: "PUT", suffix: "/branches/support.desk/dev_2", body: { env: "demo.qa" } },
  { args: ["unassign", "--agent", "support-desk", "--branch", "dev_2"], method: "PUT", suffix: "/branches/support-desk/dev_2", body: { env: null } },
  { args: ["layer", "demo.qa", "msp_demo", "--own"], method: "PUT", suffix: "/demo.qa/layers/msp_demo", body: { mode: "own" } },
  { args: ["layer", "demo.qa", "msp_demo", "--reads-production"], method: "PUT", suffix: "/demo.qa/layers/msp_demo", body: { mode: "reads-production" } },
  { args: ["clear", "demo.qa", "--yes"], method: "POST", suffix: "/demo.qa/clear" },
])("maps environment command $args to the existing authenticated API", async ({ args, method, suffix, body }) => {
  await main(["memory", "env", ...args, "--project", "demo-project"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL(`/v1/memory/environments${suffix}`, origin), expect.objectContaining({
    method, redirect: "manual",
    headers: expect.objectContaining({ authorization: `Bearer ${key}`, "x-littledb-project": "demo-project" }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  if (body === undefined) expect(request.mock.calls[0]?.[1]).not.toHaveProperty("body");
  expect(write).toHaveBeenCalledExactlyOnceWith('{"ok":true}\n');
});

test.each([
  { args: ["people", "--q", "demo person"], method: "GET", path: "/people?q=demo+person&env=demo.qa" },
  { args: ["list", "msp_demo", "--group", "org=demo-org"], method: "GET", path: "/spaces/msp_demo/files?groups=%7B%22org%22%3A%22demo-org%22%7D&env=demo.qa" },
  { args: ["people", "open", "invented-person", "--agent", "agt_demo"],
    method: "POST", path: "/people/open", body: { user: "invented-person", groups: {}, keys: { agent: "agt_demo", scope: "branch:demo.qa" }, env: "demo.qa" } },
  { args: ["people", "forget", "invented-person", "--yes"],
    method: "POST", path: "/people/forget", body: { groups: {}, user: "invented-person", env: "demo.qa" } },
])("scopes $args to the selected environment", async ({ args, method, path, body }) => {
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", "synthetic-session");
  if (path.endsWith("/open")) request.mockResolvedValueOnce(Response.json({ user: "invented-person", spaces: [] }));
  if (path.endsWith("/forget")) request.mockResolvedValueOnce(Response.json({ files: 1 }));
  if (path.startsWith("/spaces")) request.mockResolvedValueOnce(Response.json({ groups: { org: "demo-org" }, files: [] }));
  await main(["memory", ...args, "--env", "demo.qa", "--project", "demo-project"]);
  const headers = expect.objectContaining({ authorization: "Bearer synthetic-session", "x-littledb-project": "demo-project" });
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL(`/v1/memory${path}`, origin), expect.objectContaining({
    method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
});

test("reports server authorization errors for environment changes", async () => {
  request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: sample } }, { status: 403 }));
  await expect(main(["memory", "env", "clear", "demo.qa", "--yes"])).rejects.toThrow("HTTP 403");
  expect(request).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
});

describe("memory layer selectors", () => {
  const id = "msp_demo";
  const slug = "shop-notes";
  const layer = { id, slug, personal: false, access: { roles: [], signedIn: "none", anyone: "none" } };
  const other = { id: "msp_other", slug: "shop-notes-extra", name: slug };
  const attached = "GET /attachments?subject=harness%3Adesk";
  const getLayer = "GET /layers/msp_demo";
  const cases: { args: string[]; calls: string[]; replies?: object[]; body?: object }[] = [
    { args: ["layer", "publish", id], calls: ["POST /layers/msp_demo/publish"] },
    { args: ["layer", "attach", id, "--agent", "desk"], calls: [attached, "PUT /attachments", getLayer],
      replies: [{ layers: [] }, { layers: [id] }, { layer }] },
    { args: ["layer", "detach", id, "--agent", "desk"], calls: [attached, "PUT /attachments"],
      replies: [{ layers: [id] }, { layers: [] }] },
    { args: ["layer", "access", id], calls: [getLayer], replies: [{ layer }] },
    { args: ["layer", "set", id, "--anyone", "read"], calls: [getLayer, "PATCH /layers/msp_demo"],
      replies: [{ layer }, { layer: { ...layer, access: { ...layer.access, anyone: "read" } } }] },
    { args: ["layer", "set", id, "--learn", "daily"], calls: ["PATCH /layers/msp_demo"] },
    { args: ["layer", "set", id, "--tidy", "weekly"], calls: ["PATCH /layers/msp_demo"] },
    { args: ["list", id, "--group", "org=shop-notes"], calls: ["GET /spaces/msp_demo/files?groups=%7B%22org%22%3A%22shop-notes%22%7D"], replies: [{ groups: { org: "shop-notes" }, files: [] }] },
    { args: ["documents", "list", id], calls: ["GET /spaces/msp_demo/documents?groups=%7B%7D"], replies: [{ documents: [] }] },
    { args: ["tidy", id], calls: ["POST /spaces/msp_demo/tidy"], replies: [{ tidy: "tidy_example" }] },
    { args: ["tidy", "list", id], calls: ["GET /spaces/msp_demo/tidies?groups=%7B%7D"], replies: [{ tidies: [] }] },
    { args: ["learn", "list", id], calls: ["GET /layers/msp_demo/rounds"] },
    { args: ["learn", "undo", id, "last"], calls: ["POST /layers/msp_demo/rounds/last/undo"] },
    { args: ["env", "layer", "shop-notes", id, "--own"], calls: ["PUT /environments/shop-notes/layers/msp_demo"] },
    { args: ["people", "--layer", id], calls: ["GET /people?layer=msp_demo"] },
    { args: ["people", "open", slug, "--layer", id], calls: ["POST /people/open"], replies: [{ user: slug, spaces: [] }], body: { user: slug, groups: {}, layer: id } },
    { args: ["people", "open", slug, "--layer", id, "--agent", "agt_demo"], calls: ["POST /people/open"], replies: [{ user: slug, spaces: [] }],
      body: { user: slug, groups: {}, layer: id, keys: { agent: "agt_demo", scope: "production" }, env: "production" } },
  ];
  for (const selector of [slug, id]) {
    test.each(cases)(selector + " routes $args in the chosen project", async ({ args, calls, replies, body }) => {
      if (selector === slug) request.mockResolvedValueOnce(Response.json({ layers: [other, layer] }));
      for (const reply of replies ?? []) request.mockResolvedValueOnce(Response.json(reply));
      await main(["memory", ...args.map(arg => arg === id ? selector : arg), "--project", "chosen"]);
      const expected = selector === slug ? ["GET /layers", ...calls] : calls;
      expect(request.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual(expected.map(call => {
        const [method, path] = call.split(" ");
        return [origin + "/v1/memory" + path, method];
      }));
      for (const [, init] of request.mock.calls) {
        expect(init?.headers).toMatchObject({ authorization: "Bearer " + key, "x-littledb-project": "chosen" });
      }
      if (body) expect(JSON.parse(String(request.mock.calls.at(-1)![1]?.body))).toEqual(body);
    });
  }

  test.each(["shop_notes", "shop.notes", "shop--notes"])("takes the name an app's code gave a layer: %s", async name => {
    request.mockResolvedValueOnce(Response.json({ layers: [other, { ...layer, slug: name }] }));
    await main(["memory", "learn", "list", name]);
    expect(String(request.mock.lastCall![0])).toBe(origin + "/v1/memory/layers/msp_demo/rounds");
  });

  test.each([
    { layers: [layer], error: { message: sample } },
    { layers: [layer], partial: true },
    { layers: [layer, { id, slug: "other" }] },
  ])("does not write on contradictory or incomplete catalogs", async catalog => {
    request.mockResolvedValueOnce(Response.json(catalog));
    await expect(main(["memory", "layer", "publish", slug])).rejects.toThrow("layer");
    expect(write).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  test.each([
    { args: ["list", sample], layers: [], error: "No memory layer has that name. Run littledb memory layers to see them." },
    { args: ["layer", "publish", slug], layers: [other], error: "No memory layer has that name." },
    { args: ["layer", "publish", slug], layers: [layer, { id: "msp_other", slug }], error: "layer" },
    { args: ["layer", "publish", slug], layers: [layer, { slug }], error: "layer" },
    { args: ["layer", "publish", slug], layers: [{ slug, id: "msp_bad/path" }], error: "layer" },
    { args: ["layer", "publish", slug], layers: undefined, error: "layer" },
    { args: ["layer", "publish", slug], layers: [layer], status: 403, error: "HTTP 403" },
  ])("stops after a failed lookup for $args", async ({ args, layers, status, error }) => {
    const response = status ? { error: { message: sample } } : { layers };
    request.mockResolvedValueOnce(Response.json(response, { status: status ?? 200 }));
    const failure = await main(["memory", ...args]).catch((err: unknown) => err);
    const diagnostic = formatCliError(failure, { verbose: true });
    expect(diagnostic).toContain(error);
    expect(diagnostic).not.toContain(sample);
    expect(diagnostic).not.toContain(slug);
    expect(write).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/layers", origin), expect.objectContaining({ method: "GET" }));
  });
});

describe("memory layer access", () => {
  const id = "msp_demo";
  const url = new URL(`/v1/memory/layers/${id}`, origin);
  const access = { roles: [{ role: "staff", level: "read" }], signedIn: "write", anyone: "none" };
  const layer = { id, personal: false, access };
  const set = (...flags: string[]) => main(["memory", "layer", "set", id, ...flags]);

  test("shows only the requested table", async () => {
    request.mockResolvedValueOnce(Response.json({ layer: { ...layer, examples: [sample] } }));
    await main(["memory", "layer", "access", id]);
    expect(request).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ method: "GET" }));
    expect(JSON.parse(write.mock.calls[0]![0])).toEqual({ layer });
  });

  test("edits distinct rows without dropping other roles or changing either fallback", async () => {
    const kept = Array.from({ length: 100 }, (_, index) => ({ role: `0.team-${index}_`, level: "none" }));
    const roles = [...access.roles, ...kept, { role: "old", level: "suggest" }, { role: "guest", level: "read" }];
    const updated = { ...access, roles: [{ role: "staff", level: "suggest" }, ...kept, { role: "executive", level: "write" }] };
    request.mockResolvedValueOnce(Response.json({ layer: { ...layer, access: { ...access, roles }, learn: "daily" } }))
      .mockResolvedValueOnce(Response.json({ layer: { ...layer, access: updated } }));
    await set("--role", "staff=suggest", "--role=executive=write", "--remove-role", "old", "--remove-role=guest", "--project", "demo");
    const headers = expect.objectContaining({ authorization: `Bearer ${key}`, "x-littledb-project": "demo" });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(1, url, expect.objectContaining({ method: "GET", headers }));
    expect(request).toHaveBeenNthCalledWith(2, url, expect.objectContaining({ method: "PATCH", headers, body: JSON.stringify({ access: updated }) }));
    expect(JSON.parse(write.mock.calls[0]![0]).layer.access).toEqual(updated);
  });

  test("an unchanged edit sends nothing", async () => {
    const open = { ...layer, access: { roles: [], signedIn: "write", anyone: "read" } };
    request.mockResolvedValueOnce(Response.json({ layer: open }));
    await set("--anyone", "read");
    expect(request).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ method: "GET" }));
    expect(JSON.parse(write.mock.calls[0]![0])).toEqual({ layer: open });
  });

  test.each([
    { ...layer, access: undefined, canAdd: "everyone" },
    { ...layer, id: "msp_other" },
    { ...layer, personal: undefined },
    { ...layer, access: { ...access, anyone: undefined } },
    { ...layer, access: { ...access, signedIn: "invalid" } },
    { ...layer, access: { ...access, roles: [...access.roles, ...access.roles] } },
    { ...layer, access: { ...access, roles: [{ role: "untrusted!", level: "read" }] } },
    { ...layer, access: { ...access, extraRule: true } },
  ])("does not replace an unknown or incomplete table (%#)", async invalid => {
    request.mockResolvedValueOnce(Response.json({ layer: invalid }));
    await expect(set("--anyone", "read")).rejects.toThrow("valid access table");
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  test.each([["--anyone", "suggest"], ["--signed-in", "suggest"], ["--role", "staff=suggest"]])(
    "rejects suggestions on a personal layer via %s", async (...args) => {
      request.mockResolvedValueOnce(Response.json({ layer: { ...layer, personal: true } }));
      await expect(set(...args)).rejects.toThrow("Personal layers");
      expect(request).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
    });

  test("does not retry or report success after a denied or unconfirmed edit", async () => {
    for (const response of [Response.json({ error: { message: sample } }, { status: 403 }), Response.json({ layer })]) {
      request.mockClear().mockResolvedValueOnce(Response.json({ layer })).mockResolvedValueOnce(response);
      await expect(set("--signed-in", "read")).rejects.toThrow(/HTTP 403|did not confirm/);
      expect(request).toHaveBeenCalledTimes(2);
      expect(write).not.toHaveBeenCalled();
    }
  });

  test("lists layers and publishes a draft with one request each", async () => {
    const list = { layers: [{ id, state: "draft" }] };
    const used = { subject: "harness:desk", layers: [id] };
    const live = { layer: { id, state: "live" } };
    for (const answer of [list, used, live]) request.mockResolvedValueOnce(Response.json(answer));
    await main(["memory", "layers", "--project", "demo"]);
    await main(["memory", "layers", "--agent", "desk"]);
    await main(["memory", "layer", "publish", id]);
    expect(request.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual([
      [`${origin}/v1/memory/layers`, "GET", undefined],
      [`${origin}/v1/memory/attachments?subject=harness%3Adesk`, "GET", undefined],
      [`${origin}/v1/memory/layers/${id}/publish`, "POST", undefined],
    ]);
    expect(write.mock.calls.map(([json]) => JSON.parse(json))).toEqual([list, used, live]);
  });

  test.each([
    { action: "attach", before: ["msp_a", "msp_b"], after: ["msp_a", "msp_b", id] },
    { action: "attach", before: [], after: [id] },
    { action: "detach", before: ["msp_a", id, "msp_b"], after: ["msp_a", "msp_b"] },
  ])("$action keeps the agent's other layers in order ($before)", async ({ action, before, after }) => {
    const answer = { subject: "harness:desk", layers: after };
    request.mockResolvedValueOnce(Response.json({ ...answer, layers: before })).mockResolvedValueOnce(Response.json(answer))
      .mockResolvedValueOnce(Response.json({ layer: { id, state: "live" } }));
    const notice = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await main(["memory", "layer", action, id, "--agent", "desk"]);
    expect(request).toHaveBeenNthCalledWith(2, new URL("/v1/memory/attachments", origin), expect.objectContaining({
      method: "PUT", body: JSON.stringify({ subject: "harness:desk", layers: after }),
    }));
    expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(answer)}\n`);
    expect(notice).not.toHaveBeenCalled();
  });

  test("attaching again changes nothing and says why chats still skip the layer", async () => {
    const answer = { subject: "harness:desk", layers: [id] };
    request.mockResolvedValueOnce(Response.json(answer)).mockResolvedValueOnce(Response.json({ layer: { id, state: "draft" } }));
    const notice = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    await main(["memory", "layer", "attach", id, "--agent", "desk"]);
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET"]);
    expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(answer)}\n`);
    expect(notice.mock.calls.map(([line]) => line)).toEqual([
      expect.stringContaining(`littledb memory layer publish ${id}`),
    ]);
  });

  test("detaching a layer the agent doesn't use sends no change", async () => {
    request.mockResolvedValueOnce(Response.json({ subject: "harness:desk", layers: ["msp_a"] }));
    await main(["memory", "layer", "detach", id, "--agent", "desk"]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  test("does not report an attachment that LittleDB didn't confirm", async () => {
    request.mockResolvedValueOnce(Response.json({ layers: ["msp_a"] })).mockResolvedValueOnce(Response.json({ layers: [id] }));
    await expect(main(["memory", "layer", "attach", id, "--agent", "desk"])).rejects.toThrow("did not confirm");
    expect(write).not.toHaveBeenCalled();
  });

  test.each([
    { args: ["list", id], status: 403, code: "forbidden", message: "Open the person's memory to see its files.", shown: "memory people open <user> --layer <layer>" },
    { args: ["list", id], status: 403, code: "forbidden", message: "Only admins can open this layer.", shown: "Only admins can open this layer." },
    { args: ["list", id], status: 400, code: "bad_request",
      message: "This layer has one copy for each set of key values. Say which one with keys.", shown: "Pass --group name=value for each of its groups." },
    { args: ["layer", "publish", id], status: 403, code: "forbidden",
      message: "This needs the project:admin permission.", shown: "This needs a project admin, or an organization key with manage scope." },
    { args: ["layer", "publish", id], status: 409, code: "conflict", message: "Only a draft memory layer can be published.", shown: "Only a draft" },
    { args: ["layer", "publish", id], status: 400, code: "bad_request",
      message: "Say what belongs in the layer and what does not before publishing it.", shown: "littledb api PATCH /v1/memory/layers/<layer>" },
  ])("says why LittleDB refused: $message", async ({ args, status, code, message, shown }) => {
    request.mockResolvedValueOnce(Response.json({ error: { code, message } }, { status }));
    await expect(main(["memory", ...args])).rejects.toThrow(shown);
  });

  test("lists production sightings and creates the starter set with one request each", async () => {
    const sightings = { roles: [{ name: "staff", lastSeenAt: "2026-12-15T00:00:00Z" }] };
    const drafts = { layers: ["Personal", "Team", "Company"].map(name => ({ name, state: "draft" })) };
    request.mockResolvedValueOnce(Response.json(sightings)).mockResolvedValueOnce(Response.json(drafts, { status: 201 }));
    await main(["memory", "roles"]);
    await main(["memory", "layers", "starter"]);
    expect(request.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual([
      [`${origin}/v1/memory/roles`, "GET", undefined], [`${origin}/v1/memory/layers/starter`, "POST", undefined],
    ]);
    expect(write.mock.calls.map(([json]) => JSON.parse(json))).toEqual([sightings, drafts]);
  });

  test.each([
    { args: [], query: "" },
    { args: ["--waiting"], query: "" },
    { args: ["--env=demo.qa"], query: "&env=demo.qa" },
    { args: ["--waiting", "--env", "main"], query: "&env=main" },
  ])("lists only waiting summaries, including locked rows (%#)", async ({ args, query }) => {
    const change = { id: "mchg_demo", status: "waiting", space: { id, slug: "demo", layer: "org" }, updatedAt: "2026-12-15T00:00:00Z" };
    const locked = { ...change, id: "mchg_locked", locked: true };
    const suggestion = { ...change, roles: ["staff"], level: "suggest" };
    request.mockResolvedValueOnce(Response.json({ changes: [
      { ...suggestion, by: { role: sample }, edits: [sample], said: sample }, { ...locked, roles: [sample] },
    ] }));
    await main(["memory", "changes", ...args]);
    expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/changes?status=waiting" + query, origin), expect.objectContaining({ method: "GET" }));
    expect(JSON.parse(write.mock.calls[0]![0])).toEqual({ changes: [suggestion, locked] });
  });

  test("does not retry a denied environment against production", async () => {
    request.mockResolvedValueOnce(Response.json({ error: { message: sample } }, { status: 403 }));
    await expect(main(["memory", "changes", "--env", "demo"])).rejects.toThrow("HTTP 403");
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  test("rejects a server response containing a decided change", async () => {
    request.mockResolvedValueOnce(Response.json({ changes: [{ status: "approved", edits: [sample] }] }));
    await expect(main(["memory", "changes"])).rejects.toThrow("waiting changes");
    expect(write).not.toHaveBeenCalled();
  });

  test("refuses invalid edits, unrelated selectors and decisions before making requests", async () => {
    for (const flags of [
      ["--role", "Staff=read"], ["--role", "a"], ["--role", "a=read=write"], ["--role", "guest=admin"],
      ["--role", "a=read", "--role", "a=none"], ["--role", "a=none", "--remove-role", "a"],
      ["--remove-role", "a", "--remove-role", "a"], ["--remove-role", "a".repeat(64)],
      ["--anyone", "none", "--anyone", "write"], ["--signed-in", "everyone"], ["--anyone", "read", "--learn", "off"],
      ["--anyone", "read", "--env", "dev"], ["--can-add", "everyone"],
    ]) await expect(set(...flags)).rejects.toThrow();
    for (const args of [
      ["layer", "access", "../bad"], ["layer", "access", id, "--anyone", "read"], ["roles", "--role", "guest"],
      ["layers", "starter", "--yes"], ["layers", "--agent", "Bad Agent"], ["layer", "publish"], ["layer", "publish", "../bad"],
      ["layer", "publish", id, "--agent", "desk"], ["layer", "attach", id], ["layer", "attach", "../bad", "--agent", "desk"],
      ["layer", "detach", id, "--agent", "../desk"], ["changes", "--waiting", "--waiting"], ["changes", "--approve"],
      ["changes", "--env"], ["changes", "--env="], ["changes", "--env", "a&status=approved"],
      ["changes", "--env", "a", "--env=b"], ["changes", "--waiting", "--env", "a".repeat(64)],
      ["changes", "approve", "mchg_demo"], ["changes", "reject", "mchg_demo"], ["changes", "--status", "approved"],
    ]) await expect(main(["memory", ...args])).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
});

test.each(["off", "daily", "weekly"])("sets shared-layer learning to %s through the audited settings route", async learn => {
  request.mockResolvedValueOnce(Response.json({ layer: { id: "msp_demo", learn } }));
  await main(["memory", "layer", "set", "msp_demo", "--learn", learn, "--project", "fixture-project"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/layers/msp_demo", origin), expect.objectContaining({
    method: "PATCH",
    body: JSON.stringify({ learn }),
    headers: expect.objectContaining({ authorization: `Bearer ${key}`, "x-littledb-project": "fixture-project" }),
  }));
  expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`"learn":"${learn}"`));
});

test.each([
  { flags: ["--finds", "save"], body: { finds: "save" } },
  { flags: ["--learn", "daily", "--finds", "wait"], body: { learn: "daily", finds: "wait" } },
])("sets what happens to a shared layer's finds ($flags)", async ({ flags, body }) => {
  request.mockResolvedValueOnce(Response.json({ layer: { id: "msp_demo", ...body } }));
  await main(["memory", "layer", "set", "msp_demo", ...flags]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/layers/msp_demo", origin), expect.objectContaining({
    method: "PATCH", body: JSON.stringify(body),
  }));
});

test.each([
  { args: ["list", "msp_demo"], method: "GET", path: "/v1/memory/layers/msp_demo/rounds",
    answer: { rounds: [{ id: "mscan_demo", canUndo: true, changes: [{ path: "hours.md", did: "corrected", why: "The shift moved." }] }] } },
  { args: ["undo", "msp_demo", "mscan_demo"], method: "POST", path: "/v1/memory/layers/msp_demo/rounds/mscan_demo/undo", answer: { restored: 2, left: 1 } },
])("shows and undoes what learning did ($args)", async ({ args, method, path, answer }) => {
  request.mockResolvedValueOnce(Response.json(answer));
  await main(["memory", "learn", ...args, "--project", "fixture-project"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL(path, origin), expect.objectContaining({
    method, headers: expect.objectContaining({ "x-littledb-project": "fixture-project" }),
  }));
  expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(answer)}\n`);
});

test.each([
  ["learn"], ["learn", "list"], ["learn", "list", "../fixture"], ["learn", "list", "msp_demo", "--env", "test"],
  ["learn", "undo", "msp_demo"], ["learn", "undo", "msp_demo", "../fixture"], ["learn", "undo", "msp_demo", "a", "b"],
  ["learn", "show", "msp_demo"], ["layer", "set", "msp_demo", "--finds", "suggest"], ["layer", "set", "msp_demo", "--finds", "save", "--tidy", "off"],
])("rejects invalid learning commands before calling LittleDB (%j)", async (...args) => {
  await expect(main(["memory", ...args])).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test.each([
  ["msp_demo"],
  ["msp_demo", "--learn", "hourly"],
  ["msp_demo", "--learn", "daily", "--learn", "off"],
  ["msp_demo", "--learn", "daily", "--env", "test"],
  ["../fixture", "--learn", "daily"],
])("rejects invalid learning settings before calling LittleDB (%j)", async (...args) => {
  await expect(main(["memory", "layer", "set", ...args])).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test("preserves a refusal from the layer settings API", async () => {
  request.mockResolvedValueOnce(Response.json({
    error: { code: "bad_request", message: "Personal layers cannot learn from past chats." },
  }, { status: 400 }));
  await expect(main(["memory", "layer", "set", "msp_demo", "--learn", "daily"]))
    .rejects.toThrow("Personal layers cannot learn from past chats.");
  expect(request).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
});

test.each(["off", "weekly"])("sets the layer tidy rule to %s independently of learning", async tidy => {
  request.mockResolvedValueOnce(Response.json({ layer: { id: "msp_demo", layer: "user", tidy } }));
  await main(["memory", "layer", "set", "msp_demo", "--tidy", tidy, "--project", "fixture-project"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/layers/msp_demo", origin), expect.objectContaining({
    method: "PATCH", body: JSON.stringify({ tidy }), headers: expect.objectContaining({ "x-littledb-project": "fixture-project" }),
  }));
  expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify({ layer: { id: "msp_demo", layer: "user", tidy } })}\n`);
});

test.each([
  { args: [], path: "/v1/memory/spaces/msp_demo/tidy", body: { groups: {} } },
  { args: ["--group", "org=clinic", "--group", "team=demo=blue"], path: "/v1/memory/spaces/msp_demo/tidy",
    body: { groups: { org: "clinic", team: "demo=blue" } } },
  { args: ["--person", "fixture-user", "--group", "org=clinic", "--group", "agent=agt_fixture", "--group", "scope=branch:demo.qa", "--env", "demo.qa"],
    path: "/v1/memory/spaces/msp_demo/tidy?env=demo.qa", body: { groups: { org: "clinic", agent: "agt_fixture", scope: "branch:demo.qa" }, user: "fixture-user" } },
])("requests a tidy of the exact selected copy ($args)", async ({ args, path, body }) => {
  request.mockResolvedValueOnce(Response.json({ tidy: "tidy_fixture", user: sample, keys: { team: sample } }, { status: 202 }));
  await main(["memory", "tidy", "msp_demo", ...args, "--project", "fixture-project"]);
  expect(request.mock.calls.map(([url]) => String(url))).toEqual([`${origin}${path}`]);
  expect(request).toHaveBeenLastCalledWith(new URL(path, origin), expect.objectContaining({
    method: "POST", body: JSON.stringify(body), headers: expect.objectContaining({ authorization: `Bearer ${key}`, "x-littledb-project": "fixture-project" }),
  }));
  expect(write).toHaveBeenCalledExactlyOnceWith('{"tidy":"tidy_fixture"}\n');
});

test("shows the tidy refusal's 409 reason only for the dedicated command", async () => {
  const message = "A tidy is already running for this copy.";
  const path = "/v1/memory/spaces/msp_demo/tidy";
  request.mockImplementation(async () => Response.json({ error: { code: "conflict", message, details: { user: sample } } }, { status: 409 }));
  for (const [args, expected] of [
    [["memory", "tidy", "msp_demo", "--person", sample], `HTTP 409 (conflict). ${message}`],
    [["api", "POST", path, "--data", '{"groups":{}}'], "HTTP 409."],
  ] as const) {
    const failure = await main([...args]).catch((error: unknown) => error);
    const diagnostic = formatCliError(failure, { verbose: true });
    expect(diagnostic).toContain(expected);
    expect(diagnostic).not.toContain(sample);
  }
  expect(write).not.toHaveBeenCalled();
});

const tidyCounts = { merged: 2, settled: 1, described: 3, moved: 0 };
const tidyEntry = {
  id: "tidy_fixture", round: "round_fixture", at: "2026-12-06T00:00:00.000Z", by: "rule",
  agentVersion: 3, model: "model_fixture", read: 9, of: 12, counts: tidyCounts,
  skipped: { written: 1, waiting: 2, refused: 3 }, pins: 1, costUsd: 0.01, stopped: "failed", partial: true,
};
const tidySpace = { id: "msp_demo", slug: "demo" };
const tidyUndo = { at: tidyEntry.at, by: "admin-fixture", restored: 0, left: 0, running: true };

test("lists tidy counts for one shared copy using the files-route selector", async () => {
  request.mockResolvedValueOnce(Response.json({ tidies: [tidyEntry] }));
  await main(["memory", "tidy", "list", "msp_demo", "--group", "org=clinic", "--group", "team=demo & blue", "--env", "demo.qa"]);
  const path = "/v1/memory/spaces/msp_demo/tidies?groups=%7B%22org%22%3A%22clinic%22%2C%22team%22%3A%22demo+%26+blue%22%7D&env=demo.qa";
  expect(request.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual([
    [`${origin}${path}`, "GET", undefined],
  ]);
  expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify({ tidies: [tidyEntry] })}\n`);
});

test("does not fall back to an audited People Open when the shared list is refused", async () => {
  request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: sample } }, { status: 403 }));
  const failure = await main(["memory", "tidy", "list", "msp_demo"]).catch((error: unknown) => error);
  expect(formatCliError(failure)).toContain("HTTP 403");
  expect(formatCliError(failure)).not.toContain(sample);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/spaces/msp_demo/tidies?groups=%7B%7D", origin), expect.objectContaining({ method: "GET" }));
  expect(write).not.toHaveBeenCalled();
});

test("shows shared before and after revisions and the stopped-part-way counts", async () => {
  const detail = {
    tidy: { ...tidyEntry, coveredFolders: ["rules"] }, space: { ...tidySpace, layer: "org" }, groups: { org: "clinic", team: "fixture" },
    changes: [{ kind: "describe", before: [{ file: "file_fixture", path: "demo.md", content: "Before" }], after: { file: "file_fixture", path: "demo.md", content: "After" } }],
    contradicted: [],
  };
  request.mockResolvedValueOnce(Response.json(detail));
  await main(["memory", "tidy", "show", "tidy_fixture"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/tidy/tidy_fixture", origin), expect.objectContaining({ method: "GET" }));
  expect(write).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(detail)}\n`);
});

test("shows personal tidy counts and pending undo without printing copy selectors, folders or text", async () => {
  const tidy = { ...tidyEntry, undo: tidyUndo };
  const space = { ...tidySpace, layer: "user" };
  request.mockResolvedValueOnce(Response.json({
    tidy: { ...tidy, coveredFolders: [sample], counts: { ...tidy.counts, content: sample }, user: sample },
    space: { ...space, user: sample }, groups: { team: sample }, changes: [{ before: [{ content: sample }] }],
    contradicted: [{ pin: { path: sample } }],
  }));
  await main(["memory", "tidy", "show", "tidy_fixture", "--env", "demo.qa"]);
  expect(request.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual([
    [`${origin}/v1/memory/tidy/tidy_fixture?env=demo.qa`, "GET", undefined],
  ]);
  expect(write).toHaveBeenCalledOnce();
  expect(JSON.parse(write.mock.calls[0]![0])).toEqual({ tidy, space });
  expect(write.mock.calls[0]![0]).not.toContain(sample);
});

test("shows only the selected production round's counts and current undo state", async () => {
  const round = { id: "round_fixture", at: tidyEntry.at, copies: 4, skipped: 2, counts: tidyCounts, costUsd: null,
    unknownUsage: 1, stopped: "over_cap", partial: true, undo: { ...tidyUndo, restored: 5, left: 2, running: undefined } };
  request.mockResolvedValueOnce(Response.json({ layers: [
    { id: "msp_other", name: sample, lastRound: { id: "round_other", content: sample } },
    { ...tidySpace, layer: "user", lastRound: { ...round, copiesByPerson: [{ user: sample, content: sample }] } },
  ] }));
  await main(["memory", "tidy", "show", "round_fixture", "--round"]);
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/memory/layers", origin), expect.objectContaining({ method: "GET" }));
  expect(write).toHaveBeenCalledOnce();
  expect(JSON.parse(write.mock.calls[0]![0])).toEqual(JSON.parse(JSON.stringify(round)));
  expect(write.mock.calls[0]![0]).not.toContain(sample);
});

test("does not substitute a newer round when the requested round is absent from the layer views", async () => {
  request.mockResolvedValueOnce(Response.json({ layers: [{ ...tidySpace, lastRound: { id: "round_new" } }] }));
  await expect(main(["memory", "tidy", "show", "round_old", "--round"])).rejects.toThrow("not the latest round");
  expect(request).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
});

test.each([
  { args: ["tidy_fixture", "--env", "demo.qa"], path: "/v1/memory/tidy/tidy_fixture/undo?env=demo.qa", receipt: { restored: 0, left: 0 } },
  { args: ["round_fixture", "--round"], path: "/v1/memory/tidy/rounds/round_fixture/undo", receipt: { copies: 4, restored: 8, left: 2 } },
])("undoes only the selected tidy or round and reports counts as potentially interim ($args)", async ({ args, path, receipt }) => {
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  request.mockResolvedValueOnce(Response.json({ ...receipt, org: sample, user: sample, keys: { team: sample }, content: sample }));
  await main(["memory", "tidy", "undo", ...args]);
  expect(request.mock.calls.map(([url, init]) => [String(url), init?.method, init?.body])).toEqual([
    [`${origin}${path}`, "POST", undefined],
  ]);
  expect(write).toHaveBeenCalledOnce();
  expect(JSON.parse(write.mock.calls[0]![0])).toEqual(receipt);
  expect(stderr).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Undo counts may be interim"));
});

test.each([
  { args: ["layer", "set", "msp_demo", "--tidy", "daily"] },
  { args: ["layer", "set", "msp_demo", "--tidy", "weekly", "--tidy", "off"] },
  { args: ["layer", "set", "msp_demo", "--tidy", "weekly", "--learn", "weekly"] },
  { args: ["layer", "set", "msp_demo", "--tidy", "weekly", "--env", "demo.qa"] },
  { args: ["tidy", "msp_demo", "--person", sample, "--person", "other"] },
  { args: ["tidy", "msp_demo", "--group", `person=${sample}`] },
  { args: ["tidy", "list", "msp_demo", "--person", sample] },
  { args: ["tidy", "list", "msp_demo", "--group", `person=${sample}`] },
  { args: ["tidy", "show", "tidy_fixture", "--group", `org=${sample}`] },
  { args: ["tidy", "undo", "tidy_fixture", "--person", sample] },
  { args: ["tidy", "undo", "round_fixture", "--round", "--env", "production"] },
  { args: ["tidy", "show", "round_fixture", "--round", "--env", "demo.qa"] },
  { args: ["tidy", "undo", `../${sample}`, "--round"] },
])("rejects unsupported Tidy flags or IDs before any call ($args)", async ({ args }) => {
  const result = await main(["memory", ...args]).then(() => undefined, (error: unknown) => error);
  expect(result).toBeInstanceOf(Error);
  expect(formatCliError(result)).not.toContain(sample);
  expect(request).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test("includes environment commands and selectors in memory help", async () => {
  await main(["memory", "--help"]);
  expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/--env <name>[\s\S]+memory layer set <layer> --learn off\|daily\|weekly[\s\S]+memory env unassign[\s\S]+memory env clear <name> --yes/));
  expect(write).toHaveBeenLastCalledWith(expect.stringContaining("memory tidy undo <round> --round"));
  expect(request).not.toHaveBeenCalled();
});

test.each([
  { args: ["people", "forget", sample], error: "Add --yes" },
  { args: ["people", "forget", sample, "--org", "one", "--org", "two", "--yes"], error: "Use littledb memory --help" },
  { args: ["people", "forget", sample, "--scope", "production", "--yes"], error: "Supply --agent" },
  { args: ["people", "forget", sample, "--agent", "../private", "--yes"], error: "Supply a managed agent slug" },
  { args: ["people", "forget", sample, "--agent", "demo", "--scope", "dev", "--yes"], error: "Use production or branch:<name>" },
  { args: ["people", "open", sample, "--scope", "production"], error: "Supply --agent" },
  { args: ["people", "open", sample, "--agent", "agt_demo", "--scope", "branch:production"], error: "--scope must match" },
  { args: ["people", "open", sample, "--layer"], error: "Use littledb memory --help" },
  { args: ["list", "msp_demo", "--group", sample], error: "Use one --group name=value" },
  { args: ["list", "msp_demo", "--group", "org=first", "--group", "org=second"], error: "Use one --group name=value" },
  { args: ["list", sample + " bad"], error: "Supply a layer's ID or name. Run littledb memory layers to see them." },
  { args: ["layer", "publish", sample + "a".repeat(64)], error: "Supply a layer's ID or name" },
  { args: ["people", "--layer", sample + "/bad"], error: "Supply a layer's ID or name" },
  { args: ["people", "open", sample, "--layer", "A"], error: "Supply a layer's ID or name" },
  { args: ["list", sample, "--group", "invalid"], error: "Use one --group name=value" },
  { args: ["env", "layer", "Bad", sample, "--own"], error: "Memory environment must match" },
  { args: ["layer", "attach", sample], error: "Supply an agent slug" },
  { args: ["people", "--env", "Bad"], error: "Memory environment must match" },
  { args: ["people", "forget", sample, "--env", "demo.qa"], error: "Add --yes" },
  { args: ["list", "msp_demo", "--env", ""], error: "Memory environment must match" },
  { args: ["env", "create", "../unsafe"], error: "Memory environment must match" },
  { args: ["env", "use", "production", "--agent", "demo", "--branch", "dev"], error: "Production is built in" },
  { args: ["env", "unassign", "--agent", "demo", "--branch", "../unsafe"], error: "valid --agent slug and --branch name" },
  { args: ["env", "layer", "demo.qa", "msp_demo"], error: "Choose exactly one" },
  { args: ["env", "layer", "demo.qa", "msp_demo", "--own", "--reads-production"], error: "Choose exactly one" },
  { args: ["env", "clear", "demo.qa"], error: "Add --yes" },
  { args: ["env", "clear", "production", "--yes"], error: "Production is built in" },
])("rejects unsafe or malformed memory selectors before requesting data", async ({ args, error }) => {
  const failure = await main(["memory", ...args]).catch((err: unknown) => err);
  const diagnostic = formatCliError(failure, { verbose: true });
  expect(diagnostic).toContain(error);
  expect(diagnostic).not.toContain(sample);
  expect(request).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
});

test("failed memory opens omit the audit notice and private error data", async () => {
  request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: sample } }, { status: 403 }));
  const failure = await main(["memory", "people", "open", sample]).catch((error: unknown) => error);
  const diagnostic = formatCliError(failure, { verbose: true });
  expect(diagnostic).toContain("HTTP 403");
  expect(diagnostic).not.toContain(sample);
  expect(write).not.toHaveBeenCalled();
});

test.each([{ command: "pin", pinned: true }, { command: "unpin", pinned: false }])(
  "uses the same cell-owned route for memory $command in the selected environment", async ({ command, pinned }) => {
    await main(["memory", command, "mfile_synthetic", "--env", "test-one"]);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      new URL("/v1/memory/files/mfile_synthetic/pin?env=test-one", origin),
      expect.objectContaining({ method: "POST", body: JSON.stringify({ pinned }) }),
    );
  },
);

describe("project groups", () => {
  const run = (...args: string[]) => main(["groups", ...args]);
  const list = [
    { name: "team", kind: "apart", inside: "customer", new: true, last_value: "sales" },
    { name: "customer", kind: "apart", inside: null, new: false, last_value: "acme" },
    { name: "plan", kind: "sorts", inside: null, new: false, last_value: null },
  ];

  test("shows every command in both help pages without making a request", async () => {
    for (const args of [["--help"], ["groups", "--help"]]) {
      write.mockClear();
      await main(args);
      const help = write.mock.calls.flat().join("");
      for (const command of ["groups [", "groups add", "groups set", "groups order", "groups delete", "groups open", "groups close", "groups adopt"]) {
        expect(help).toContain(command);
      }
      expect(help).toContain("--keeps-apart | --only-sorts");
      expect(help).toContain("--inside <group> | --not-inside");
    }
    expect(request).not.toHaveBeenCalled();
  });

  test("keeps the server order and shows one line per group", async () => {
    request.mockResolvedValueOnce(Response.json({ groups: list }));
    await run();
    expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/groups", origin), expect.objectContaining({
      method: "GET", headers: expect.objectContaining({ "x-littledb-project": "saved-project" }),
    }));
    expect(write.mock.calls.flat().join("").trim().split("\n")).toEqual([
      "team · new, keeps things apart until you say otherwise · inside customer · last value sales",
      "customer · keeps things apart · last value acme",
      "plan · only sorts · no value yet",
    ]);
  });

  test("shows an admin whose chats a fix for everyone may use", async () => {
    request.mockResolvedValueOnce(Response.json({ groups: [{ ...list[1], open: ["our-own", "a\nb"] }] }));
    await run();
    expect(write.mock.calls.flat().join("").trim()).toBe("customer · keeps things apart · open to fixes for everyone: our-own, a b · last value acme");
  });

  test("keeps a chat's last value on one line and strips terminal controls", async () => {
    request.mockResolvedValueOnce(Response.json({ groups: [{ ...list[0], last_value: "a\nb\x1b[31m" }] }));
    await run();
    expect(write.mock.calls.flat().join("").trim()).toMatch(/^team .*last value a[^\n\x1b]*b[^\n\x1b]*$/);
  });

  test("explains how to send the first group only for an empty list", async () => {
    request.mockResolvedValueOnce(Response.json({ groups: [] }));
    await run();
    const output = write.mock.calls.flat().join("");
    expect(output).toContain("signUserToken");
    expect(output).toContain('groups: { customer: "acme" }');
    expect(output).toContain("first chat");
    write.mockClear();
    request.mockResolvedValueOnce(Response.json({ groups: [{ name: "plan", kind: "other" }] }));
    await expect(run()).rejects.toThrow(/group/i);
    expect(write).not.toHaveBeenCalled();
  });

  test("binds each request to the selected project with no fallback to the saved one", async () => {
    vi.stubEnv("LITTLEDB_PROJECT", "first");
    request.mockImplementation(async (_, init) => {
      const project = new Headers(init?.headers).get("x-littledb-project");
      return Response.json({ groups: [{ ...list[1], last_value: project }] });
    });
    await run();
    expect(write.mock.calls.flat().join("")).toContain("last value first");
    write.mockClear();
    await run("--project", "second");
    expect(write.mock.calls.flat().join("")).toContain("last value second");
    expect(write.mock.calls.flat().join("")).not.toContain("first");
    expect(request).toHaveBeenCalledTimes(2);
  });

  test.each([
    { args: [], method: "GET", path: "/groups", body: undefined },
    { args: ["add", "org"], method: "POST", path: "/groups", body: { name: "org" } },
    { args: ["add", "team", "--keeps-apart", "--inside", "org", "--label", "Our team", "--note", "A note"],
      method: "POST", path: "/groups", body: { name: "team", kind: "apart", inside: "org", label: "Our team", note: "A note" } },
    { args: ["add", "plan", "--only-sorts", "--not-inside"], method: "POST", path: "/groups",
      body: { name: "plan", kind: "sorts" } },
    { args: ["set", "order", "--keeps-apart"], method: "PATCH", path: "/groups/order", body: { kind: "apart" } },
    { args: ["set", "team", "--inside", "customer", "--label=Sales", "--note="], method: "PATCH",
      path: "/groups/team", body: { inside: "customer", label: "Sales", note: "" } },
    { args: ["set", "plan", "--only-sorts", "--not-inside"], method: "PATCH", path: "/groups/plan",
      body: { kind: "sorts", inside: null } },
    { args: ["order", "team", "org", "order"], method: "PUT", path: "/groups/order", body: { names: ["team", "org", "order"] } },
  ])("sends $args and preserves the original JSON", async ({ args, method, path, body }) => {
    const json = '{ "groups": [], "id":9007199254740993, "text":"littledb login" }';
    request.mockResolvedValueOnce(new Response(json, { status: method === "POST" ? 201 : 200 }));
    await run(...args, "--project", "chosen", "--json");
    expect(request).toHaveBeenCalledExactlyOnceWith(new URL(`/v1${path}`, origin), {
      method, redirect: "manual",
      headers: { accept: "application/json", authorization: `Bearer ${key}`, "x-littledb-project": "chosen",
        ...(body && { "content-type": "application/json" }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    expect(write).toHaveBeenCalledExactlyOnceWith(json + "\n");
  });

  test("uses explicit memory credentials only with a matching project selection and an explicit origin", async () => {
    vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_admin");
    await expect(run("add", "team")).rejects.toThrow("LITTLEDB_URL");
    vi.stubEnv("LITTLEDB_URL", "https://other.example");
    await expect(run("add", "team")).rejects.toThrow("project slug");
    expect(request).not.toHaveBeenCalled();
    await run("add", "team", "--project", "second");
    expect(request).toHaveBeenCalledExactlyOnceWith(new URL("https://other.example/v1/groups"), expect.objectContaining({
      method: "POST", headers: expect.objectContaining({
        authorization: "Bearer ldbm_synthetic_admin", "x-littledb-project": "second",
      }),
    }));
    expect(write).toHaveBeenCalledExactlyOnceWith("Added group team.\n");
  });

  test.each(["This needs an admin.", "This needs the project:admin permission."])("preserves %s without retrying", async message => {
    request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message } }, { status: 403 }));
    await expect(run("set", "team", "--only-sorts", "--project", "second")).rejects.toThrow(message);
    expect(request).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  test("rejects making a group its own parent before sending anything", async () => {
    await expect(run("set", "team", "--inside", "team")).rejects.toThrow("team is already inside team.");
    expect(request).not.toHaveBeenCalled();
  });

  test("does not widen public diagnostics on other routes or print credentials as group names", async () => {
    for (const [command, message] of [
      [["memory", "roles"], "There is no group called team."],
      [["groups", "set", "team", "--inside", "org"], `There is no group called ${key}.`],
    ] as const) {
      request.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message } }, { status: 400 }));
      await expect(main([...command])).rejects.toThrow(/^LittleDB API returned HTTP 400\.$/);
    }
    expect(write).not.toHaveBeenCalled();
  });

  test("stops at the terminal's browser-only delete denial without retries or approval", async () => {
    const message = "Do this in LittleDB in your browser. A terminal sign-in can't.";
    request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message } }, { status: 403 }));
    await expect(run("delete", "org", "--json")).rejects.toThrow(message);
    expect(request).toHaveBeenCalledExactlyOnceWith(new URL("/v1/groups/org", origin), {
      method: "DELETE", redirect: "manual",
      headers: { accept: "application/json", authorization: `Bearer ${key}`, "x-littledb-project": "saved-project" },
    });
    expect(write).not.toHaveBeenCalled();
  });

  test.each([
    ["set", "team", "--inside", "absent", "There is no group called absent."],
    ["set", "org", "--inside", "team", "team is already inside org."],
    ["set", "team", "--inside", "plan", "plan only sorts, so nothing can be inside it."],
    ["set", "plan", "--inside", "org", "plan only sorts, so it can't be inside another group."],
    ["set", "org", "--only-sorts", "team, class are inside org. Take them out first."],
  ])("prints the public group problem for %s %s %s", async (...args) => {
    const message = args.pop()!;
    request.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message } }, { status: 400 }));
    await expect(run(...args)).rejects.toThrow(message);
    expect(write).not.toHaveBeenCalled();
  });

  test.each([
    [400, "bad_request", "There is no group called team. " + sample],
    [400, "other", "There is no group called team."],
    [409, "conflict", "Private note " + sample],
    [500, "bad_request", "There is no group called team."],
    [400, "bad_request", "There is no group called team.\n"],
  ] as const)("hides unrecognized %s error bodies", async (status, code, message) => {
    request.mockResolvedValueOnce(Response.json({ error: { code, message } }, { status }));
    await expect(run("add", "team", "--note", sample)).rejects.toThrow(`LittleDB API returned HTTP ${status}.`);
    expect(write).not.toHaveBeenCalled();
  });

  test("rejects invalid operands, names, options and conflicting edits before requesting anything", async () => {
    for (const args of [
      ["list"], ["add"], ["add", "team", "extra"], ["set", "team"], ["order"], ["order", "org", "org"],
      ["delete"], ["delete", "team", "--yes"], ["delete", "../team"], ["order", "team", "no.space"],
      ["add", "Team"], ["add", "a".repeat(33)], ["set", "team", "--inside", "person"],
      ...["person", "user", "agent", "scope", "model", "purpose"].map(name => ["add", name]),
      ["--label", sample], ["add", "team", "--inside"], ["add", "team", "--note", sample, "--note", "again"],
      ["set", "team", "--inside", "org", "--not-inside"], ["set", "team", "--only-sorts", "--inside", "org"],
      ["add", "team", "--keeps-apart", "--only-sorts"], ["order", "org", "team", "--only-sorts"],
      ["--json=false"], ["--project", "one", "--project", "two"], ["--project", "../other"], ["--approve"],
    ]) {
      await expect(run(...args)).rejects.toThrow(/groups --help|group name|project slug/i);
    }
    expect(request).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
});
