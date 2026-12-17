import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const terminalKey = "ldbm_synthetic_terminal";
const managementKey = "ldbm_synthetic_management";
const org = { slug: "fixture-org", name: "Fixture Org" };
const project = { slug: "fixture-project", name: "Fixture Project", id: "prj_fixture_public_id" };
const base = "/api/org/memory";
const memory = {
  id: "fixtureMemory", partId: "fixturePart", title: "Fixture title", pinned: false, removed: false,
  revisionId: "fixtureRevision", updatedAt: 1700000000000,
};
const personal = { ...memory, id: "fixturePersonal", partId: "fixturePersonalPart" };
const oldRevision = {
  id: memory.revisionId, title: memory.title, text: "Fixture body", pinned: false, removed: false,
  at: memory.updatedAt, restoredFrom: null, author: { kind: "person", userId: "fixtureUser" },
};
const marker = "private-fixture-content";

type Call = { url: URL; method: string; key?: string | undefined; org?: string | undefined; body: any };
let server: Server;
let origin: string;
let homeDir: string;
let calls: Call[];
let responses: Array<{ status: number; payload: unknown }>;

async function capture(req: IncomingMessage): Promise<Call> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  return {
    url: new URL(req.url!, origin), method: req.method!, key: req.headers.authorization,
    org: req.headers["x-littledb-org"] as string | undefined,
    body: bytes.length ? JSON.parse(bytes.toString()) : undefined,
  };
}

beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "organization-memory-test-"));
  const bin = join(homeDir, "bin");
  await mkdir(bin);
  for (const command of ["open", "xdg-open"]) await writeFile(join(bin, command), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  calls = [];
  responses = [];
  server = createServer(async (req, res) => {
    const call = await capture(req);
    const reply = (payload: unknown, status = 200) => {
      res.writeHead(status, {
        "content-type": "application/json",
        ...(status === 302 ? { location: origin + "/redirect-target" } : {}),
      });
      res.end(JSON.stringify(payload));
    };
    if (call.url.pathname === "/api/cli/config") return reply({ agentsUrl: null });
    if (call.url.pathname === "/api/cli/logins") return reply({ code: "FIXTURE", verifyUrl: origin + "/approve", interval: 0 });
    if (call.url.pathname === "/api/cli/logins/poll" && call.body?.code === "FIXTURE") {
      return reply({ status: "approved", key: terminalKey, organization: org, project });
    }
    if (call.url.pathname === "/api/org/key" && call.key === `Bearer ${managementKey}`) {
      return reply({ organization: org, project, key: { scopes: ["read", "manage"] } });
    }
    calls.push(call);
    if (![terminalKey, managementKey].some(key => call.key === `Bearer ${key}`) || call.org !== org.slug) {
      return reply({ error: { message: "Bad fixture credentials" } }, 401);
    }
    if (call.key === `Bearer ${managementKey}` && (call.url.searchParams.get("part") === "personal" ||
      call.body?.part?.kind === "personal" || call.url.pathname === base + "/pause")) {
      return reply({ error: { message: marker } }, 403);
    }
    const response = responses.shift();
    return response ? reply(response.payload, response.status) : reply({ error: { message: "Unexpected fixture route" } }, 500);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  await rm(homeDir, { recursive: true, force: true });
});

function run(args: string[], input = "") {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { HOME: homeDir, PATH: join(homeDir, "bin"), LITTLEDB_PROJECT: "ignored-project", LITTLEDB_MANAGEMENT_KEY: managementKey },
      timeout: 5000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
    child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(input);
  });
}

async function signIn(key?: string) {
  const args = ["login", "--url", origin, "--project", project.slug];
  if (key) args.push("--key", key);
  const result = await run(args);
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(result.stdout).toContain("Signed in to Fixture Org");
}

function respond(payload: unknown, status = 200) {
  responses.push({ status, payload });
}

function page(items: unknown[], nextCursor: string | null = null) {
  respond({ items, nextCursor });
}

function requestLog() {
  return calls.splice(0).map(({ url, method, body }) => [method, url.pathname + url.search, body]);
}

test("ordinary terminal login lists general memory and opens project memory using the project public ID", async () => {
  await signIn();
  page([memory], "fixture cursor+");
  page([]);
  const list = await run(["org", "memory", "list", "--json"]);
  expect(list).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(list.stdout)).toEqual({ items: [memory] });
  expect(requestLog()).toEqual([
    ["GET", base + "?part=general&limit=50", undefined],
    ["GET", base + "?part=general&limit=50&cursor=fixture+cursor%2B", undefined],
  ]);

  respond({ projects: [project] });
  page([memory]);
  const text = "Fixture text\nsecond line\u202e";
  respond({ ...memory, text });
  const show = await run(["org", "memory", "show", memory.id, "--project", project.slug, "--json"]);
  expect(show).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(show.stdout)).toEqual({ ...memory, text });
  expect(show.stdout).not.toContain("\u202e");
  expect(requestLog()).toEqual([
    ["GET", "/api/org/projects", undefined],
    ["GET", base + "?part=project&limit=50&projectId=" + project.id, undefined],
    ["GET", base + "/" + memory.id, undefined],
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("shared writes use the selected part and removal leaves history available for restoration", async () => {
  await signIn(managementKey);
  const file = join(homeDir, "memory fixture.txt");
  await writeFile(file, " Fixture title \r\nFixture body\n");
  const part = { kind: "project", projectId: project.id };
  respond({ projects: [project] });
  respond(memory);
  const add = await run(["org", "memory", "add", "--file", file, "--project", project.slug]);
  expect(add).toEqual({ code: 0, stdout: "Saved fixtureMemory.\n", stderr: "" });
  expect(requestLog()).toEqual([
    ["GET", "/api/org/projects", undefined],
    ["POST", base, { part, change: { kind: "save", title: memory.title, text: "Fixture body\n" } }],
  ]);

  respond(memory);
  expect((await run(["org", "memory", "edit", memory.id, "--file", "-"], "New title\nNew body")).code).toBe(0);
  for (const action of ["pin", "unpin"]) {
    page([memory]);
    respond(memory);
    expect((await run(["org", "memory", action, memory.id])).code).toBe(0);
  }
  const removed = { ...memory, removed: true };
  respond(removed);
  expect((await run(["org", "memory", "remove", memory.id])).code).toBe(0);
  page([]);
  page([removed]);
  page([oldRevision]);
  const history = await run(["org", "memory", "history", memory.id, "--json"]);
  expect(history).toMatchObject({ code: 0, stderr: "" });
  expect(JSON.parse(history.stdout)).toEqual({ items: [oldRevision] });
  page([]);
  page([removed]);
  respond(memory);
  expect((await run(["org", "memory", "restore", memory.id, oldRevision.id])).code).toBe(0);
  const active = base + "?part=general&limit=50";
  const deleted = active + "&removed=true";
  const target = base + "/" + memory.id;
  expect(requestLog()).toEqual([
    ["POST", base, { part: { kind: "general" }, change: { kind: "save", memoryId: memory.id, title: "New title", text: "New body" } }],
    ["GET", active, undefined], ["POST", target + "/pin", { pinned: true }],
    ["GET", active, undefined], ["POST", target + "/pin", { pinned: false }],
    ["POST", base, { part: { kind: "general" }, change: { kind: "remove", memoryId: memory.id } }],
    ["GET", active, undefined], ["GET", deleted, undefined], ["GET", target + "/history", undefined],
    ["GET", active, undefined], ["GET", deleted, undefined], ["POST", target + "/restore", { revisionId: oldRevision.id }],
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("personal commands use the terminal person's part and shared IDs cannot escape it", async () => {
  await signIn();
  page([personal]);
  const list = await run(["me", "memory", "list", "--json"]);
  expect(list.code).toBe(0);
  expect(JSON.parse(list.stdout)).toEqual({ items: [personal] });
  page([personal]);
  respond({ ...personal, text: "Personal fixture" });
  const show = await run(["me", "memory", "show", personal.id, "--json"]);
  expect(show.code).toBe(0);
  expect(JSON.parse(show.stdout)).toEqual({ ...personal, text: "Personal fixture" });
  respond(personal);
  expect((await run(["me", "memory", "edit", personal.id, "--file", "-"], "Title\nText")).code).toBe(0);
  respond({ ...personal, removed: true });
  expect((await run(["me", "memory", "remove", personal.id])).code).toBe(0);
  for (const action of ["pause", "resume"]) {
    respond({ paused: action === "pause" });
    expect((await run(["me", "memory", action])).code).toBe(0);
  }
  page([]);
  page([]);
  const wrongScope = await run(["me", "memory", "show", memory.id]);
  expect(wrongScope).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("selected part") });
  page([memory]);
  const wrongPin = await run(["org", "memory", "pin", personal.id]);
  expect(wrongPin).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("selected part") });
  expect(calls.every(call => call.key === `Bearer ${terminalKey}`)).toBe(true);
  const active = base + "?part=personal&limit=50";
  const part = { kind: "personal" };
  expect(requestLog()).toEqual([
    ["GET", active, undefined], ["GET", active, undefined], ["GET", base + "/" + personal.id, undefined],
    ["POST", base, { part, change: { kind: "save", memoryId: personal.id, title: "Title", text: "Text" } }],
    ["POST", base, { part, change: { kind: "remove", memoryId: personal.id } }],
    ["POST", base + "/pause", { paused: true }], ["POST", base + "/pause", { paused: false }],
    ["GET", active, undefined], ["GET", active + "&removed=true", undefined],
    ["GET", base + "?part=general&limit=50", undefined],
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("personal memory rejects missing sign-in, management keys and unsupported actions", async () => {
  const help = await run(["me", "memory", "--help"]);
  expect(help.stdout).toContain("organization owners and admins");
  expect((await run(["me", "memory", "list"])).stderr).toContain("login");
  expect((await run(["org", "memory", "decide", memory.id])).code).toBe(1);
  expect(calls).toHaveLength(0);
  await signIn(managementKey);
  const forbidden = await run(["me", "memory", "list", "--verbose"]);
  expect(forbidden).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("403") });
  expect(forbidden.stderr).not.toContain(marker);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("memory errors omit input, paths and response text, and redirects send no second request", async () => {
  await signIn();
  for (const [args, input] of [
    [["add", "--file", "-", "--invalid=" + marker], marker],
    [["show", "../" + marker], ""],
    [["add", "--file", join(homeDir, marker)], ""],
    [["add", "--file", "-"], marker.repeat(20_000)],
    [["add", "--file", "-"], marker + "\u2028" + marker],
  ] as const) {
    const result = await run(["org", "memory", ...args, "--verbose"], input);
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).not.toContain(marker);
  }
  expect(calls).toHaveLength(0);
  for (const status of [302, 409, 200]) {
    respond({ error: { message: marker } }, status);
    const result = await run(["org", "memory", "add", "--file", "-", "--verbose"], `Fixture title\n${marker}`);
    expect(result).toMatchObject({ code: 1, stdout: "" });
    expect(result.stderr).not.toContain(marker);
    expect(calls).toHaveLength(1);
    calls.length = 0;
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
