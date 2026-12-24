import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const key = "ldbm_synthetic_saved_login";
const organization = { id: "org_fixture", slug: "fixture-org", name: "Fixture Org", role: "viewer" };
const project = { slug: "fixture-project", name: "Fixture Project" };
const graphArgs = ["workflows", "graph", "example.workflow", "dev_1", "--version", "ver_fixture"];
const marker = "synthetic-private-response-field";
let home: string;
let origin: string;
let server: Server;
let calls: { method?: string | undefined; url?: string | undefined; authorization?: string | undefined; body: string }[];
let response: unknown;
let status: number;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "littledb-administration-reads-"));
  calls = [];
  status = 200;
  server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method, url: req.url, authorization: req.headers.authorization, body });
    res.writeHead(status, {
      "content-type": "application/json",
      ...(status === 302 ? { location: `${origin}/redirected` } : {}),
    });
    res.end(JSON.stringify(response));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const config = join(home, ".config", "littledb");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.json"), JSON.stringify({ url: origin, key, organization, project }), { mode: 0o600 });
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await rm(home, { recursive: true, force: true });
});

function run(args: string[], env: NodeJS.ProcessEnv = {}) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [cli, ...args], {
      env: { HOME: home, LITTLEDB_MANAGEMENT_KEY: "ldbm_unused_environment_key", ...env }, timeout: 5_000,
    }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      if (typeof code !== "number") return reject(error);
      resolve({ code, stdout, stderr });
    });
  });
}

function get(url: string) {
  return { method: "GET", url, authorization: `Bearer ${key}`, body: "" };
}

test("shows the saved organization's identity through the existing scoped GET", async () => {
  response = { organization: { ...organization, email: marker }, credential: marker };
  const result = await run(["orgs", "show", "--json"]);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toEqual({ organization });
  expect(calls).toEqual([get("/api/org")]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("reads only exact branch topology, including nested steps and decision targets", async () => {
  const steps = [{ id: "first", uses: "decision", needs: [], targets: ["second"], maxVisits: 2,
    steps: [{ id: "second", uses: "ai.generate", needs: ["first"] }],
  }];
  response = { status: "ready", steps: [{ ...steps[0], with: { tool: marker }, steps: [{ ...steps[0]!.steps[0], input: marker }] }] };
  const result = await run([...graphArgs, "--project", "selected", "--json"]);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(result.stdout)).toEqual({ status: "ready", steps });
  response = { status: "planning", content: marker };
  expect(await run(graphArgs)).toEqual({ code: 0, stdout: "planning\n", stderr: "" });
  expect(calls).toEqual([get("/api/projects/selected/workflows/example.workflow/branches/dev_1/graph?versionId=ver_fixture"),
    get("/api/projects/fixture-project/workflows/example.workflow/branches/dev_1/graph?versionId=ver_fixture")]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("lists stored connection and model metadata in both scopes without printing private fields", async () => {
  const orgConnection = { id: "mc_fixture", name: "custom-fixture", provider: "custom", level: "org", status: "connected", overridden: false,
    models: { listed: ["known/model"], enabled: ["known/model"], truncated: false },
  };
  response = { connections: [{ ...orgConnection, keyHint: "9876", sealedKey: marker, baseUrl: marker, createdBy: marker,
    lastTest: { error: marker }, models: { ...orgConnection.models, private: marker } }], secretsReady: true };
  const org = await run(["model-connections", "list", "--org", "--json"]);
  expect(org).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(org.stdout)).toEqual({ connections: [orgConnection] });
  const projectList = await run(["model-connections", "list", "--project", "selected"]);
  expect(projectList).toEqual({ code: 0, stderr: "", stdout:
    "custom-fixture\tcustom\torg\tconnected\n  Enabled models: known/model\n  Stored model list: known/model\n" });
  response = { connections: [{ ...orgConnection, level: "project" }] };
  expect(await run(["model-connections", "list", "--org"])).toMatchObject({ code: 1, stdout: "" });
  expect(calls).toEqual([get("/api/org/model-connections"), get("/api/projects/selected/model-connections"), get("/api/org/model-connections")]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("reads project and organization presets from the cell only", async () => {
  const preset = { id: "custom", label: "Custom endpoint", api: "openai", popular: false };
  response = { presets: [{ ...preset, baseUrl: "https://provider.fixture.invalid", keyUrl: marker }] };
  for (const scope of [[], ["--org"]]) {
    const result = await run(["model-connections", "presets", "--json", ...scope]);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({ presets: [preset] });
  }
  expect(calls).toEqual([get("/api/projects/fixture-project/model-connections/presets"), get("/api/org/model-connections/presets")]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("blocks credential overrides, conflicting scopes and malformed graph selectors before transport", async () => {
  for (const args of [
    ["orgs", "show", "--key", marker], ["model-connections", "list", "--org", "--project", "other"],
    ["model-connections", "test"], [...graphArgs, "--version", "second"],
    ["workflows", "graph", "../other", "dev", "--version", "ver_fixture"], graphArgs.slice(0, -2),
  ]) {
    const result = await run(args);
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).not.toContain(marker);
  }
  expect(await run(graphArgs, { LITTLEDB_URL: "https://other.fixture.invalid" })).toMatchObject({ code: 1, stdout: "" });
  expect(calls).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("fails closed on redirects, denied reads, and credentials in retained output fields", async () => {
  for (const httpStatus of [302, 403]) {
    status = httpStatus;
    response = { error: { message: marker } };
    const result = await run(["orgs", "show", "--verbose"]);
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).toContain(`HTTP ${httpStatus}`);
    expect(result.stderr).not.toContain(marker);
  }
  status = 200;
  response = { organization: { ...organization, name: key } };
  const result = await run(["orgs", "show", "--json"]);
  expect(result).toMatchObject({ code: 1, stdout: "" });
  expect(result.stderr).not.toContain(key);
  expect(calls).toEqual([get("/api/org"), get("/api/org"), get("/api/org")]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("audit reads filtered project changes as sentences and keeps JSON metadata redacted", async () => {
  const event = { at: "2026-12-18T10:56:00.000Z", action: "key_created", targetType: "api_key" };
  const managementKey = { ...event, action: "management_key_created", targetType: "management_key" };
  const issue = { ...event, action: "issue.create", targetType: "issue" };
  response = { events: [{ ...event, sentence: "made an API key", actor: marker, targetId: marker, data: { name: marker } }, managementKey, issue], nextCursor: "next_page" };
  const args = ["audit", "--project", "selected", "--about", "keys", "--since", "2026-12-01"];
  expect(await run(args)).toEqual({ code: 0, stderr: "", stdout: `${event.at}\tMade an API key\tapi key\n${event.at}\tMade a management key\tmanagement key\nNext page with --cursor next_page\n` });
  expect(JSON.parse((await run([...args, "--json"])).stdout)).toEqual({ events: [event, managementKey], nextCursor: "next_page" });
  expect(calls).toEqual(Array(2).fill(get("/v1/audit?history=true")));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("audit lists the allowed groups in help and on an invalid --about without a request", async () => {
  const groups = "anything, agents, versions, proposals, issues, evals, memory, models, keys, settings, deleted, reads";
  expect(await run(["audit", "--help"])).toMatchObject({ code: 0, stdout: expect.stringContaining(groups), stderr: "" });
  const error = await run(["audit", "--about", marker]);
  expect(error).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining(groups) });
  expect(error.stderr).not.toContain(marker);
  expect(calls).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("audit filters its existing redacted pages without changing the REST request", async () => {
  const event = { at: "2026-12-18T10:56:00.000Z", action: "memory.layer.open", targetType: "memory_space" };
  response = { events: [{ ...event, sentence: "opened a memory layer" }], nextCursor: null };
  expect(await run(["audit", "--about", "reads", "--since", "2026-12-01"])).toMatchObject({ code: 0, stdout: `${event.at}\tOpened a memory layer\tmemory space\n` });
  expect(calls[0]?.url).toBe("/v1/org/audit");
  response = { events: [event], nextCursor: "older_page" };
  expect(JSON.parse((await run(["audit", "--since", "2026-12-20", "--json"])).stdout)).toEqual({ events: [], nextCursor: null });
  for (const args of [["--since", "0d"], ["--by", "someone"], ["--about", "api_key"], ["--about", "bad value"]]) {
    expect(await run(["audit", ...args])).toMatchObject({ code: 1, stdout: "" });
  }
  expect(calls).toHaveLength(2);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
