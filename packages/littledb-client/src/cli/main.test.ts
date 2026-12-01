import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm, mkdir, readFile, symlink, truncate, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const bundle = (folder: string, name = "support") => ({
  name,
  folder,
  bundle: "export default {}",
  manifest: { tools: [], skills: [] },
  warnings: [],
  inputs: [],
  traversals: [],
  searchPaths: [],
  provenanceInspected: true,
});
vi.mock("../agents/bundle/index.js", () => ({
  bundleAgent: async (folder: string) => bundle(folder),
}));
vi.mock("../agents/bundle/workspace.js", () => ({
  bundleWorkspace: async (folder: string) => [
    bundle(folder),
    bundle(folder, "research"),
  ],
}));
vi.mock("./git.js", () => ({
  git: () => undefined,
  GitProvenance: class {
    dirty() {
      return false;
    }
    hasRepository() {
      return false;
    }
  },
}));
import { main } from "./main.js";
import { commandHint } from "./messages.js";
import { MAX_SOURCE_FILE_BYTES, MAX_SOURCE_FILES } from "../agents/source.js";

let home: string;
const cleanups: Array<() => Promise<void>> = [];
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "onb-command-"));
  vi.stubEnv("HOME", home);
  for (const name of [
    "LITTLEDB_URL",
    "LITTLEDB_MANAGEMENT_KEY",
    "LITTLEDB_AGENTS_URL",
    "LITTLEDB_AGENTS_KEY",
    "LITTLEDB_PROJECT",
    "LITTLEDB_API_KEY",
    "npm_command",
  ]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
});
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()));
  await rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
async function service(
  reply: (path: string, body: any, method: string, headers: IncomingHttpHeaders) => { status?: number; body: unknown },
  sourceReply?: (path: string, body: any, method: string) => { status?: number; body: unknown },
) {
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const binary = req.headers["content-type"] === "application/octet-stream";
    const body = binary ? bytes : bytes.length ? JSON.parse(bytes.toString()) : undefined;
    const path = req.url!;
    const method = req.method!;
    requests.push({ path, method, body });
    const result = path.endsWith("/deployments/source")
      ? sourceReply?.(path, body, method) ?? { body: { source: [] } }
      : reply(path, body, method, req.headers);
    res.statusCode = result.status ?? 200;
    if (Buffer.isBuffer(result.body)) {
      res.setHeader("content-type", "application/octet-stream");
      res.end(result.body);
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(result.body));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  vi.stubEnv("LITTLEDB_AGENTS_URL", url);
  vi.stubEnv("LITTLEDB_URL", url);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_test");
  vi.stubEnv("LITTLEDB_PROJECT", "project");
  return { url, requests };
}
function output() {
  const lines: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((line: any) => {
    lines.push(String(line));
    return true;
  });
  return () => lines.join("");
}

test("--version prints the installed package version", async () => {
  const { version } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const stdout = output();
  await main(["--version"]);
  expect(stdout()).toBe(`${version}\n`);
});

test("settings and test-user commands select the production or branch connection", async () => {
  const memoryKeys = { project: "fixture=preview" };
  const token = { user: "u:littledb-test:cli", token: "synthetic-test-token", expiresAt: "2026-12-01T00:10:00Z", connection: "lc_preview" };
  const { requests } = await service((path) => ({ body: path.endsWith("/test-user") ? token : path.endsWith("/patient")
    ? { agent: { branches: [{ name: "preview", connection: token.connection }] } }
    : { memoryKeys } }));
  const stdout = output();
  await main(["settings", "show", "patient"]);
  expect(JSON.parse(stdout())).toEqual({ memoryKeys });
  await main(["settings", "set", "patient", "--branch", "preview", `--memory-keys=${JSON.stringify(memoryKeys)}`]);
  await main(["test-user", "patient", "--branch", "preview", "--keys", '{"team":"fixture"}', "--name", "Fixture Tester"]);
  expect(stdout()).toContain(token.token);
  await main(["test-user", "patient"]);
  expect(requests).toEqual([
    { method: "GET", path: "/v1/agents/patient/settings", body: undefined },
    { method: "PATCH", path: "/v1/agents/patient/settings?branch=preview", body: { memoryKeys } },
    { method: "GET", path: "/v1/agents/patient", body: undefined },
    { method: "POST", path: "/v1/agents/patient/test-user", body: { connection: token.connection, keys: { team: "fixture" }, name: "Fixture Tester" } },
    { method: "POST", path: "/v1/agents/patient/test-user", body: {} },
  ]);
});

test("settings and test-user reject malformed arguments without requests", async () => {
  const { requests } = await service(() => ({ body: {} }));
  await expect(main(["settings", "set", "patient", "--memory-keys", "[]"], true)).rejects.toThrow("JSON object");
  await expect(main(["settings", "show", "patient", "--branch", "wrong/branch"], true)).rejects.toThrow("must name a branch");
  await expect(main(["test-user", "patient", "--name"], true)).rejects.toThrow("needs a display name");
  expect(requests).toEqual([]);
});

test("the built agents code-editing command reads the control API and prints its JSON", async () => {
  const off = { mode: "off", surfaces: [], callableTools: [] };
  const states = {
    support: {
      eligible: true, installationId: "synthetic-installation", deploymentSequence: 3,
      configured: off, effective: off, cap: "propose", canChange: false, canWiden: false,
      options: { surfaces: [{ id: "tool", available: true }], tools: [{ name: "lookup", effect: "read", callable: true }] },
    },
    reviewer: { eligible: false, reason: "system" },
    archived: { eligible: false, reason: "not_managed" },
  };
  const pathFor = (agent: string) => `/v1/subjects/harness%3A${agent}/code-editing`;
  const key = "ldbm_synthetic_test";
  const { url, requests } = await service((path, _body, _method, headers) => {
    if (headers.authorization !== `Bearer ${key}` || headers["x-littledb-project"] !== "fixture") {
      return { status: 403, body: { error: { message: "Expected the synthetic project login" } } };
    }
    const match = Object.entries(states).find(([agent]) => path === pathFor(agent));
    return match ? { body: match[1] } : { status: 404, body: { error: { message: "Subject not found" } } };
  });
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const run = (agent: string) => promisify(execFile)(process.execPath, [cli, "agents", "code-editing", agent, "--project", "fixture"], {
    env: { HOME: home, LITTLEDB_URL: url, LITTLEDB_MANAGEMENT_KEY: key },
    timeout: 10_000,
  });
  for (const [agent, state] of Object.entries(states)) {
    const { stdout, stderr } = await run(agent);
    expect(JSON.parse(stdout)).toEqual(state);
    expect(stderr).toBe("");
  }
  await expect(run("missing")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("LittleDB 404: Subject not found") });
  expect(requests).toEqual([...Object.keys(states), "missing"].map((agent) => ({
    path: pathFor(agent), method: "GET", body: undefined,
  })));
});

test("agents code-editing rejects invalid arguments before sending a request", async () => {
  const { requests } = await service(() => ({ body: {} }));
  await expect(main(["agents", "code-editing"])).rejects.toThrow("code-editing <agent>");
  await expect(main(["agents", "code-editing", "support", "--enable"])).rejects.toThrow("code-editing <agent>");
  await expect(main(["agents", "code-editing", "support", "off"])).rejects.toThrow("code-editing <agent>");
  await expect(main(["agents", "code-editing", "../support"])).rejects.toThrow("Invalid agent name.");
  expect(requests).toEqual([]);
});

function deployed(reporting: unknown) {
  return {
    deployment: { number: 3 },
    branch: { url: "http://localhost/c/demo", production: false },
    productionUrl: "http://localhost/c/prod",
    agent: { productionBranch: "main" },
    reporting,
  };
}

function sourceEntry(path: string, data: Buffer) {
  return { path, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
}

function fixtureGit(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

test("ordinary deploy retains nested source, skips excluded files, and uploads only new bytes", async () => {
  const folder = join(home, "support");
  await mkdir(join(folder, "tools"), { recursive: true });
  fixtureGit(folder, "init", "-q");
  const agent = Buffer.from("synthetic agent");
  const tool = Buffer.from([1, 0, 2, 255]);
  await writeFile(join(folder, "agent.ts"), agent);
  await writeFile(join(folder, "tools", "fixture.bin"), tool);
  await writeFile(join(folder, "tools", "duplicate.bin"), tool);
  for (const path of [".env.sample", ".dev.vars", ".npmrc", "synthetic.pem"]) await writeFile(join(folder, path), "synthetic exclusion");
  for (const dir of ["knowledge", "node_modules", "dist"]) {
    await mkdir(join(folder, dir));
    await writeFile(join(folder, dir, "ignored.txt"), "synthetic exclusion");
  }
  await symlink(join(home, "outside.txt"), join(folder, "linked.txt"));
  await writeFile(join(home, "outside.txt"), "synthetic outside file");
  const previous = sourceEntry("agent.ts", agent);
  const { requests } = await service(() => ({ body: deployed(undefined) }), (_, body, method) => ({
    body: method === "GET" ? { source: [previous] } : sourceEntry("unused", body),
  }));
  output();
  await main(["deploy", folder]);
  expect(requests.filter(({ path, method }) => path.endsWith("/deployments/source") && method === "POST")
    .map(({ body }) => body)).toEqual([tool]);
  expect(requests.find(({ path }) => path.endsWith("/deployments"))?.body.manifest.source).toEqual([
    previous, sourceEntry("tools/duplicate.bin", tool), sourceEntry("tools/fixture.bin", tool),
  ]);

  requests.length = 0;
  await main(["deploy", folder, "--no-source"]);
  expect(requests.map(({ path }) => path)).toEqual(["/v1/agents/support/deployments"]);
  expect(requests[0]?.body.manifest).not.toHaveProperty("source");
});

test("deploy honors Git's standard excludes within a nested agent in a linked worktree", async () => {
  const repo = join(home, "repo");
  const checkout = join(home, "checkout");
  const agentDir = "agents/support";
  await mkdir(join(repo, agentDir, "notes"), { recursive: true });
  fixtureGit(repo, "init", "-q");
  await writeFile(join(repo, ".gitignore"), "*.cache\n*.note\n");
  await writeFile(join(repo, agentDir, ".gitignore"), "notes/*.db\n");
  await writeFile(join(repo, agentDir, "tracked.note"), "synthetic tracked file");
  await writeFile(join(repo, agentDir, ".env.fixture"), "synthetic denied file");
  fixtureGit(repo, "add", "-f", "--", ".");
  fixtureGit(repo, "-c", "user.name=Test Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
    "commit", "-qm", "seed synthetic worktree");
  fixtureGit(repo, "worktree", "add", "-q", "--detach", checkout, "HEAD");

  const excludes = join(home, "fixture-excludes");
  await writeFile(excludes, "globally-excluded.txt\n");
  fixtureGit(repo, "config", "core.excludesFile", excludes);
  await writeFile(join(repo, ".git", "info", "exclude"), "locally-excluded.txt\n");
  const folder = join(checkout, agentDir);
  await mkdir(join(folder, "notes"));
  const ignored = ["folder.cache", "untracked.note", "notes/placeholder.db", "locally-excluded.txt", "globally-excluded.txt"];
  for (const path of ignored) await writeFile(join(folder, path), "synthetic ignored content");
  await writeFile(join(checkout, "outside.txt"), "synthetic sibling file");
  await writeFile(join(folder, "agent.ts"), "synthetic agent");
  await writeFile(join(folder, "notes", "visible.txt"), "synthetic note");
  await mkdir(join(folder, "embedded"));
  fixtureGit(join(folder, "embedded"), "init", "-q");
  await writeFile(join(folder, "embedded", "unrelated.txt"), "synthetic nested checkout");

  const { requests } = await service(() => ({ body: deployed(undefined) }), (_, body, method) => ({
    body: method === "GET" ? { source: [] } : sourceEntry("unused", body),
  }));
  output();
  await main(["deploy", folder]);
  const deployment = requests.find(({ path }) => path.endsWith("/deployments"));
  expect(deployment?.body.manifest.source.map(({ path }: { path: string }) => path))
    .toEqual([".gitignore", "agent.ts", "notes/visible.txt", "tracked.note"]);
  expect(requests.filter(({ method, path }) => method === "POST" && path.endsWith("/deployments/source"))
    .map(({ body }) => (body as Buffer).toString())).toEqual([
    "notes/*.db\n", "synthetic agent", "synthetic note", "synthetic tracked file",
  ]);
});

test.each(["worktree marker", "index"])("deploy fails closed with an invalid Git %s", async (broken) => {
  const folder = join(home, "support");
  fixtureGit(home, "init", "-q");
  await mkdir(folder);
  if (broken === "worktree marker") await mkdir(join(folder, ".git"));
  else await writeFile(join(home, ".git", "index"), "synthetic invalid index");
  await writeFile(join(folder, "agent.ts"), "synthetic agent");
  const { requests } = await service(() => ({ body: deployed(undefined) }));
  output();
  await expect(main(["deploy", folder])).rejects.toThrow("Could not safely list agent source with Git.");
  expect(requests).toEqual([]);
});

test.each([
  { count: MAX_SOURCE_FILES + 1, size: 0, limit: "file count" },
  { count: 1, size: MAX_SOURCE_FILE_BYTES + 1, limit: "size" },
  { count: 9, size: MAX_SOURCE_FILE_BYTES, limit: "size" },
])("deploys the bundle without retained source when $count files of $size bytes exceed the $limit limit", async ({ count, size, limit }) => {
  const folder = join(home, "support");
  await mkdir(folder);
  fixtureGit(folder, "init", "-q");
  for (let i = 0; i < count; i++) {
    const path = join(folder, `synthetic-placeholder-${i}.txt`);
    await writeFile(path, "");
    if (size) await truncate(path, size);
  }
  const { requests } = await service(() => ({ body: deployed(undefined) }));
  const printed = output();
  await main(["deploy", folder]);
  expect(requests.map(({ path }) => path)).toEqual(["/v1/agents/support/deployments"]);
  expect(requests[0]?.body.bundle).toBe("export default {}");
  expect(requests[0]?.body.manifest).not.toHaveProperty("source");
  expect(printed().split("\n").filter((line) => line.startsWith("warning:")))
    .toEqual([`warning: Source was not retained because the folder exceeds the ${limit} limit.`]);
  expect(printed()).not.toContain("synthetic-placeholder");
});

test("pull chooses production files and live instructions, and asks before replacing local content", async () => {
  const folder = join(home, "pulled");
  const agent = Buffer.from("synthetic agent");
  const oldInstructions = Buffer.from("synthetic instructions from deploy");
  const source = [sourceEntry("agent.ts", agent), sourceEntry("instructions.md", oldInstructions)];
  const original = Buffer.from([0, 4, 255, 1]);
  const knowledgeFile = sourceEntry("fixture/original.dat", original);
  let knowledge = [knowledgeFile];
  const { requests } = await service((path) => {
    if (path.endsWith("/pull")) return { body: {
      deployment: "dep_fixture", managed: true, source,
      content: { version: "ver_fixture", instructions: "live synthetic instructions", knowledge },
    } };
    if (path.endsWith("/source/" + source[0]!.sha256)) return { body: agent };
    if (path === `/v1/agents/support/deployments/dep_fixture/pull/ver_fixture/knowledge/${knowledgeFile.sha256}`)
      return { body: original };
    return { status: 404, body: {} };
  });
  const printed = output();
  await main(["pull", "support", folder]);
  expect(await readFile(join(folder, "agent.ts"))).toEqual(agent);
  expect(await readFile(join(folder, "instructions.md"), "utf8")).toBe("live synthetic instructions");
  expect(await readFile(join(folder, "knowledge", knowledgeFile.path))).toEqual(original);
  expect(requests.some(({ path }) => path.endsWith(source[1]!.sha256))).toBe(false);
  await writeFile(join(folder, "agent.ts"), "local synthetic edit");
  await writeFile(join(folder, "local-only.txt"), "local synthetic notes");
  await expect(main(["pull", "support", folder])).rejects.toThrow("Local files differ");
  expect(printed()).toContain("replace agent.ts");
  expect(await readFile(join(folder, "agent.ts"), "utf8")).toBe("local synthetic edit");
  await main(["pull", "support", folder, "--force"]);
  expect(await readFile(join(folder, "agent.ts"))).toEqual(agent);
  expect(await readFile(join(folder, "local-only.txt"), "utf8")).toBe("local synthetic notes");

  knowledge = [{ ...knowledgeFile, path: "../fixture.dat" }];
  const incomplete = join(home, "incomplete");
  await expect(main(["pull", "support", incomplete])).rejects.toThrow("Invalid knowledge export file");
  await expect(readFile(join(incomplete, "agent.ts"))).rejects.toHaveProperty("code", "ENOENT");
});

test.each([
  { tty: true, manifest: true, installed: false, legacy: false, hint: true },
  { tty: false, manifest: true, installed: false, legacy: false, hint: false },
  { tty: true, manifest: false, installed: false, legacy: false, hint: false },
  { tty: true, manifest: true, installed: true, legacy: false, hint: false },
  { tty: true, manifest: true, installed: false, legacy: true, hint: false },
])("pull install hint with terminal=$tty, manifest=$manifest, installed=$installed and legacy=$legacy", async ({ tty, manifest, installed, legacy, hint }) => {
  const folder = join(home, "pulled");
  const agent = Buffer.from("synthetic agent");
  const packageJson = Buffer.from('{"private":true,"type":"module"}');
  const packageEntry = sourceEntry("package.json", packageJson);
  const source = [sourceEntry("agent.ts", agent), ...(manifest ? [packageEntry] : [])];
  await service((path) => path.endsWith("/pull")
    ? { body: { deployment: "dep_fixture", managed: false, source } }
    : { body: path.endsWith(packageEntry.sha256) ? packageJson : agent });
  if (installed) await mkdir(join(folder, "node_modules"), { recursive: true });

  const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
  try {
    const printed = output();
    await main(["pull", "support", folder], legacy);
    expect(printed().split("\n").filter((line) => line.startsWith("Run npm install")))
      .toEqual(hint ? ["Run npm install, then littledb deploy."] : []);
  } finally {
    if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
    else Reflect.deleteProperty(process.stdout, "isTTY");
  }
});

test("pull refuses unsafe destinations and checks all file bytes before writing", async () => {
  const folder = join(home, "pulled");
  const outside = join(home, "outside");
  await mkdir(folder);
  await mkdir(outside);
  await writeFile(join(outside, "fixture.txt"), "synthetic marker");
  await symlink(outside, join(folder, "tools"), "dir");
  const data = Buffer.from("fixture");
  let source = [sourceEntry("tools/fixture.txt", data)];
  const { requests } = await service((path) => path.endsWith("/pull")
    ? { body: { deployment: "dep_fixture", managed: false, source } }
    : { body: Buffer.from("different bytes") });
  output();
  await expect(main(["pull", "support", folder, "--force"])).rejects.toThrow("symbolic link");
  expect(requests).toHaveLength(1);
  expect(await readFile(join(outside, "fixture.txt"), "utf8")).toBe("synthetic marker");

  source = [sourceEntry("a.txt", data), sourceEntry("a.txt/fixture.txt", data)];
  await expect(main(["pull", "support", folder])).rejects.toThrow("conflicting");
  source = [sourceEntry("../fixture.txt", data)];
  await expect(main(["pull", "support", folder])).rejects.toThrow("Invalid deployment source");
  source = [sourceEntry("a.txt", data)];
  await expect(main(["pull", "support", folder])).rejects.toThrow("larger than its deployment entry");
  await expect(readFile(join(folder, "a.txt"))).rejects.toHaveProperty("code", "ENOENT");
});
test.each([false, true])(
  "deploy hints are copyable and npx-aware (npx=%s)",
  async (npx) => {
    fixtureGit(home, "init", "-q");
    vi.stubEnv("npm_command", npx ? "exec" : "");
    await service(() => ({
      body: deployed({
        ok: false,
        code: "key_exists",
        reason: "Reporting key exists",
      }),
    }));
    const printed = output();
    await main(["deploy", home, "--branch", "dev", "--rotate-tracing-key"]);
    expect(printed()).toContain(
      `Next: ${commandHint("chat support --branch dev")}`,
    );
    expect(printed()).toContain(
      `To ship it: ${commandHint("promote support dev")}`,
    );
    expect(printed().split("\n")).toContain(
      commandHint(`deploy ${home} --branch dev --rotate-tracing-key`),
    );
    expect(printed()).not.toContain("--rotate-tracing-key.");
  },
);
test("a workspace rotates the project's key only on its first deployment", async () => {
  fixtureGit(home, "init", "-q");
  const { requests } = await service(() => ({
    body: deployed({ ok: true, project: "project" }),
  }));
  output();
  await main([
    "deploy",
    home,
    "--all",
    "--branch",
    "dev",
    "--rotate-tracing-key",
  ]);
  expect(requests.filter((r) => r.path.endsWith("/deployments")).map((r) => r.body.rotateTracingKey)).toEqual([
    true,
    undefined,
  ]);
});
test("empty agents hints use the versioned npx command", async () => {
  vi.stubEnv("npm_command", "exec");
  await service(() => ({ body: { agents: [] } }));
  const printed = output();
  await main(["agents"]);
  expect(printed()).toContain(commandHint("deploy <folder>"));
});

const missingAgent = "support.v2_test";
const deployMissingAgent = `deploy <folder> --name ${missingAgent}`;
const missingAgentReason = `No agent named ${missingAgent}. Deploy it first: `;
const missingAgentError = `${missingAgentReason}littledb-agents ${deployMissingAgent}`;

test.each([
  { npmCommand: "", legacy: false },
  { npmCommand: "exec", legacy: false },
  { npmCommand: "dlx", legacy: false },
  { npmCommand: "exec", legacy: true },
])(
  "formats the missing-agent deploy hint (npm_command=$npmCommand, legacy=$legacy)",
  async ({ npmCommand, legacy }) => {
    vi.stubEnv("npm_command", npmCommand);
    await service(() => ({
      status: 404,
      body: { error: { message: missingAgentError } },
    }));

    const expected = legacy
      ? missingAgentError
      : missingAgentReason + commandHint(deployMissingAgent);
    await expect(main(["status", missingAgent], legacy)).rejects.toHaveProperty(
      "message",
      `404: ${expected}`,
    );
  },
);

test.each([
  {
    status: 404,
    name: missingAgent,
    error: `Custom error: ${missingAgentError}`,
  },
  { status: 404, name: "other-agent", error: missingAgentError },
  { status: 403, name: missingAgent, error: missingAgentError },
])(
  "preserves other Agent API errors ($status, $name)",
  async ({ status, name, error }) => {
    await service(() => ({ status, body: { error } }));
    await expect(main(["status", name])).rejects.toHaveProperty(
      "message",
      `${status}: ${error}`,
    );
  },
);

test.each([
  ["schedules", "support"],
  ["credits"],
  ["limits", "support"],
  ["retention", "support"],
  ["webhooks", "support"],
  ["email", "support"],
  ["user-secret", "support"],
])("developer command %s reaches its handler", async (...args) => {
  const { requests } = await service(() => ({
    status: 404,
    body: { error: "handler reached" },
  }));
  await expect(main(args)).rejects.toThrow("404: handler reached");
  expect(requests.length).toBeGreaterThan(0);
});
test.each([false, true])(
  "preserves non-scope 403 reasons (legacy=%s)",
  async (legacy) => {
    const { url } = await service(() => ({
      status: 403,
      body: { error: "End-user deletion is disabled." },
    }));
    await expect(
      main(["agents", "--url", url, "--key", "ldbak_synthetic"], legacy),
    ).rejects.toThrow(/^403: End-user deletion is disabled\.$/);
  },
);
test("adds sign-in guidance only for a scope refusal", async () => {
  vi.stubEnv("npm_command", "exec");
  await service(() => ({
    status: 403,
    body: { error: "This needs a management key with the deploy scope." },
  }));
  await expect(main(["agents"])).rejects.toThrow(commandHint("login"));
});
test("piped chat failure exits the compiled command with status one", async () => {
  const { url } = await service((path) =>
    path.endsWith("/chat")
      ? { status: 400, body: { error: "The model key is not set." } }
      : { body: { agent: "support", branch: "dev", version: { number: 1 } } },
  );
  // Vitest global setup builds the actual entry point so a clean checkout cannot test stale or absent output.
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const result = await new Promise<{ code: number | null; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [cli, "chat", url], {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
      let stderr = "";
      child.stdout.resume();
      child.stderr.on("data", (data) => {
        stderr += String(data);
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stderr }));
      child.stdin.end("hello\n");
    },
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("The model key is not set.");
}, 30_000);

test("a failed first workspace deployment never repeats a requested rotation", async () => {
  fixtureGit(home, "init", "-q");
  let attempts = 0;
  const { requests } = await service(() => {
    attempts++;
    return attempts === 1
      ? { status: 500, body: { error: "Deployment answer lost." } }
      : { body: deployed({ ok: true, project: "project" }) };
  });
  output();
  await expect(
    main(["deploy", home, "--all", "--branch", "dev", "--rotate-tracing-key"]),
  ).rejects.toThrow("Workspace deployment incomplete");
  expect(requests.filter((r) => r.path.endsWith("/deployments")).map((request) => request.body.rotateTracingKey)).toEqual([
    true,
    undefined,
  ]);
});

test("npx help pins hints to this package's own version", async () => {
  vi.stubEnv("npm_command", "exec");
  const printed = output();
  await main(["help"]);
  expect(printed()).toMatch(
    /npx @little-stack\/littledb@\d+\.\d+\.\d+[^ ]* <command>/,
  );
  expect(printed()).not.toContain("@alpha");
});

async function isolatedServer(
  handler: (path: string, authorization: string | undefined) => unknown,
) {
  const requests: Array<{ path: string; authorization: string | undefined }> =
    [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url!, authorization: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(handler(req.url!, req.headers.authorization)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    requests,
  };
}

test(
  "operator sign-in follows only its saved service's control address",
  async () => {
    const control = await isolatedServer(() => ({ models: [], agents: [] }));
    const service = await isolatedServer(() => ({ littledbUrl: control.url }));
    const other = await isolatedServer(() => ({ models: [], agents: [] }));
    await mkdir(join(home, ".config/littledb"), { recursive: true });
    await writeFile(
      join(home, ".config/littledb/agents.json"),
      JSON.stringify({ url: service.url, key: "ldbm_legacy", project: "p" }),
    );
    output();
    for (const explicitAddress of [false, true]) {
      vi.stubEnv("LITTLEDB_URL", explicitAddress ? control.url : "");
      await main(["models"], true);
    }
    expect(
      service.requests.every(
        (r) => r.path === "/v1/me" && r.authorization === "Bearer ldbm_legacy",
      ),
    ).toBe(true);
    expect(control.requests).toHaveLength(2);
    expect(
      control.requests.every(
        (r) =>
          r.path === "/v1/agent-models" &&
          r.authorization === "Bearer ldbm_legacy",
      ),
    ).toBe(true);
    vi.stubEnv("LITTLEDB_URL", other.url);
    await expect(main(["models"], true)).rejects.toThrow(
      "You are signed in to",
    );
    await expect(
      main(["models", "--littledb-url", other.url], true),
    ).rejects.toThrow("You are signed in to");
    expect(other.requests).toEqual([]);
  },
);

test("developer commands ignore saved operator sign-in and the operator environment key", async () => {
  const control = await isolatedServer(() => ({ models: [] }));
  const service = await isolatedServer(() => ({ agents: [] }));
  await mkdir(join(home, ".config/littledb"), { recursive: true });
  await writeFile(
    join(home, ".config/littledb/agents.json"),
    JSON.stringify({ url: service.url, key: "ldbm_operator_saved", project: "p" }),
  );
  vi.stubEnv("LITTLEDB_URL", control.url);
  vi.stubEnv("LITTLEDB_AGENTS_URL", service.url);
  vi.stubEnv("LITTLEDB_AGENTS_KEY", "ldbm_operator_env");
  output();
  await expect(main(["agents"])).rejects.toThrow("Not signed in");
  await expect(main(["models"])).rejects.toThrow("This needs a LittleDB key");
  expect(control.requests).toEqual([]);
  expect(service.requests).toEqual([]);
  await main(["agents", "--project", "p"], true);
  expect(service.requests[0]?.authorization).toBe("Bearer ldbm_operator_env");
});

test.each([false, true])(
  "never sends an agents key to LittleDB (legacy=%s)",
  async (legacy) => {
    const control = await isolatedServer(() => ({ models: [], agents: [] }));
    const service = await isolatedServer(() => ({ littledbUrl: control.url }));
    vi.stubEnv("LITTLEDB_AGENTS_URL", service.url);
    vi.stubEnv("LITTLEDB_AGENTS_KEY", "ldbak_agents_only");
    vi.stubEnv("LITTLEDB_URL", control.url);
    vi.stubEnv("LITTLEDB_API_KEY", "ldb_project_only");
    output();
    await main(["models"], legacy);
    expect(control.requests[0]?.authorization).toBe("Bearer ldb_project_only");
    expect(service.requests).toEqual([]);
    await main(["models", "--key", "ldbak_flag_only"], legacy);
    expect(control.requests[1]?.authorization).toBe("Bearer ldb_project_only");
  },
);

test("workspace repair prints once after the final agent", async () => {
  fixtureGit(home, "init", "-q");
  await service(() => ({
    body: deployed({
      ok: false,
      code: "partial_secrets",
      reason: "Incomplete reporting",
    }),
  }));
  const printed = output();
  await main(["deploy", home, "--all", "--branch", "dev"]);
  const text = printed();
  expect(text.match(/Repair \(the old tracing key/g)).toHaveLength(1);
  expect(text.match(/--rotate-tracing-key/g)).toHaveLength(1);
  expect(text.indexOf("Repair (")).toBeGreaterThan(text.lastIndexOf("Next:"));
});

test("pnpm dlx hints retain the installed package version", () => {
  vi.stubEnv("npm_command", "dlx");
  expect(commandHint("status support")).toBe(
    "pnpm dlx @little-stack/littledb@0.2.0-alpha.7 status support",
  );
});
