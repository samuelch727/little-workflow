import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LittleAgentError } from "../agents/client/index.js";
import type { WireUIMessage } from "../agents/protocol.js";
import { main } from "./main.js";
import { migrationCheckCodes, parseParityFile, type MigrationDependencies } from "./migrate-check.js";
import type { MigrationAgent, MigrationLiveDependencies } from "./migrate-check-live.js";
import { localMigrationDependencies } from "./migrate-check-local.js";
import { ApiError } from "./service-api.js";

const ids = ["folder", "instructions", "build", "connectors", "typecheck", "smoke", "login", "tracing-key", "parity"];
const liveIds = ["deployed", "turn", "trace"];
const defaultMessage = "Reply with the single word: ready.";
const branchUrl = "https://agents.example.test/c/fixture";
const branchFlags = ["--live", "--branch", "preview", "--only", liveIds.join(",")];
const readyReply: WireUIMessage = {
  id: "reply", role: "assistant", parts: [{ type: "text", text: "ready" }],
  metadata: { littledb: { traceId: "trace-fixture" } },
};
const deployment: MigrationAgent = {
  productionBranch: "main",
  branches: [{ name: "preview", url: branchUrl, deployment: { id: "dep-current", number: 3 } }],
  deployments: [{ id: "dep-current", git: { commit: "local-head" } }],
};
const tsx = "node_modules/tsx/dist/cli.mjs";
const tsc = "node_modules/typescript/bin/tsc";
const savedLogin = ".config/littledb/config.json";
const parityFile = "littledb-migration/parity.jsonl";
const parity = Array.from({ length: 5 }, (_, index) => ({
  id: `fixture-${index}`,
  input: index === 0 ? "What is my balance?" : { messages: [{ role: "user", content: "What is my balance?" }] },
  expected: { output: "Ten dollars.", ...(index === 0 ? {} : { toolCalls: [{ name: "balance", input: {} }] }) },
  ...(index === 0 ? {} : { note: "Calls the balance tool." }),
}));
const jsonl = (cases: unknown[]) => cases.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
let scratch: string;
let folder: string;
let home: string;
let processRun: ReturnType<typeof makeRunner>;
let bundle: ReturnType<typeof makeBundle>;
let readText: ReturnType<typeof makeReadText>;
let fileKind: ReturnType<typeof makeFileKind>;
let dependencies: MigrationDependencies;
let previousExitCode: typeof process.exitCode;
const makeRunner = () => vi.fn<MigrationDependencies["run"]>().mockResolvedValue({ code: 0, output: "" });
const makeBundle = () => vi.fn<MigrationDependencies["bundle"]>().mockResolvedValue({ tools: 2, skills: 1, warnings: [] });
const makeReadText = () => vi.fn<MigrationDependencies["readText"]>(async (path) => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT" && error.code !== "EISDIR") throw error;
  return undefined;
}));
const makeFileKind = () => vi.fn<MigrationDependencies["fileKind"]>(async (path) => {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (info?.isFile()) return "file";
  if (info?.isDirectory()) return "directory";
});

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "littledb-migration-test-"));
  folder = join(scratch, "project");
  home = join(scratch, "home");
  await Promise.all([mkdir(folder), mkdir(home)]);
  processRun = makeRunner();
  bundle = makeBundle();
  readText = makeReadText();
  fileKind = makeFileKind();
  dependencies = { cwd: folder, env: {}, home, node: "/fixture/node", now: () => 42, fileKind, readText, run: processRun, bundle };
  previousExitCode = process.exitCode;
});
afterEach(async () => {
  process.exitCode = previousExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(scratch, { recursive: true, force: true });
});

async function file(path: string, value = "fixture", root = folder) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, value);
}

async function invoke(args: string[], { realAdapters = false, events }: { realAdapters?: boolean; events?: string[] } = {}) {
  const chunks: string[] = [];
  const errors: string[] = [];
  const out = vi.spyOn(process.stdout, "write").mockImplementation((line) => { chunks.push(String(line)); return true; });
  const err = vi.spyOn(process.stderr, "write").mockImplementation((line) => {
    errors.push(String(line));
    events?.push("stderr");
    return true;
  });
  process.exitCode = undefined;
  try {
    await main(args, false, realAdapters ? undefined : { migration: dependencies });
    return { out: chunks.join(""), writes: chunks.length, err: errors.join(""), code: process.exitCode ?? 0 };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}

async function report(...args: string[]) {
  const result = await invoke(["migrate", "check", "--json", ...args]);
  expect(result.writes).toBe(1);
  const parsed = JSON.parse(result.out);
  for (const row of parsed.checks) {
    if (row.status === "pass") expect(row).not.toHaveProperty("code");
    else expect(migrationCheckCodes).toContain(row.code);
  }
  return { ...result, report: parsed };
}

async function check(id: string) {
  const runProject = ["build", "typecheck", "smoke"].includes(id) ? ["--run-project"] : [];
  return report("--only", id, ...runProject);
}

async function passingFolder() {
  await Promise.all([
    file("agent.ts"), file("instructions.md"), file("tsconfig.little.json", "{}"), file("tsconfig.json", "{}"),
    file(tsc), file(tsx), file("scripts/little-smoke.mts"), file(parityFile, jsonl(parity)),
    file(savedLogin, JSON.stringify({ url: "https://littledb.example", key: "ldbm_saved_fixture" }), home),
    file(".env", "LITTLEDB_API_KEY=ldb_dotenv_fixture"),
  ]);
}

function fakeLive({ signedIn = true } = {}) {
  const readAgent = vi.fn<MigrationLiveDependencies["readAgent"]>().mockResolvedValue(deployment);
  const sendTurn = vi.fn<MigrationLiveDependencies["sendTurn"]>().mockResolvedValue({ version: 3, reply: readyReply });
  const readTrace = vi.fn<MigrationLiveDependencies["readTrace"]>().mockResolvedValue({ agent: "project", version: 3, spans: 4 });
  let clock = 0;
  const sleep = vi.fn(async (ms: number) => { clock += ms; });
  const headCommit = vi.fn(() => "local-head");
  const fake = { readAgent, sendTurn, readTrace, sleep, headCommit };
  dependencies.live = fake;
  dependencies.now = () => clock;
  if (signedIn) dependencies.env = { LITTLEDB_MANAGEMENT_KEY: "ldbm_fake_live" };
  return fake;
}

test("a ready folder passes the nine local checks and skips the live checks in one versioned JSON object", async () => {
  await passingFolder();
  dependencies.env = {
    Path: "/fixture/bin", HOME: home, NODE_ENV: "test", NODE_OPTIONS: "--require ./preload-fixture.cjs",
    OPENAI_API_KEY: "synthetic-provider-key", DATABASE_URL: "synthetic-credential-url",
    HTTPS_PROXY: "synthetic-proxy-url", LITTLE_DEMO: "0",
  };
  const result = await report("--run-project");
  expect(result.code).toBe(0);
  expect(result.report).toEqual({ ok: true, version: 1, folder, checks: [
    ...ids.map((id) => ({ id, status: "pass", detail: expect.any(String), ms: 0 })),
    ...liveIds.map((id) => ({ id, status: "skip", code: "needs_flag", detail: "Live checks require --live.", ms: 0 })),
  ] });
  expect(result.report.checks[2].detail).toBe("Bundled 2 tools and 1 skill.");
  const projectEnv = { Path: "/fixture/bin", HOME: home, NODE_ENV: "test" };
  expect(processRun.mock.calls).toEqual([
    [dependencies.node, [join(folder, tsc), "--noEmit", "-p", "tsconfig.little.json"], { cwd: folder, env: projectEnv }],
    [dependencies.node, [join(folder, tsx), "scripts/little-smoke.mts"], { cwd: folder, env: { ...projectEnv, LITTLE_DEMO: "1" } }],
  ]);
  expect(bundle).toHaveBeenCalledExactlyOnceWith({ cwd: folder, env: { ...projectEnv, LITTLE_DEMO: "1" } });
  expect(result.err).toBe("Project execution enabled for build, typecheck, smoke. Project code can read or write files and use your network permissions.\n");
});

test("folder fails for missing and directory entries and accepts each bundler entry extension", async () => {
  await mkdir(join(folder, "agent.ts"));
  expect((await check("folder")).report.checks[0]).toMatchObject({ status: "fail", fix: expect.any(String) });
  for (const entry of ["agent.mts", "agent.js", "agent.mjs"]) {
    await file(entry);
    expect((await check("folder")).report.checks[0]).toMatchObject({ status: "pass", detail: `Found ${entry}.` });
    await rm(join(folder, entry));
  }
});

test("instructions warn for missing or blank content and connectors warn only for a directory", async () => {
  expect((await check("instructions")).report.checks[0].status).toBe("warn");
  await file("instructions.md", " \t\n");
  await file("connectors");
  expect((await check("connectors")).report.checks[0].status).toBe("pass");
  await rm(join(folder, "connectors"));
  await mkdir(join(folder, "connectors"));
  const result = await report("--only", "instructions,connectors");
  expect(result.code).toBe(0);
  expect(result.report.checks).toMatchObject([{ id: "instructions", status: "warn" }, { id: "connectors", status: "warn", detail: expect.stringContaining("on your server") }]);
});

test("build reports each bundler warning, the counts, and the actual build failure", async () => {
  bundle.mockResolvedValueOnce({ tools: 1, skills: 2, warnings: ["first warning", "second warning"] });
  const warning = await check("build");
  expect(warning.code).toBe(0);
  expect(warning.report.checks).toMatchObject([
    { id: "build", status: "pass", detail: "Bundled 1 tool and 2 skills." },
    { id: "build", status: "warn", detail: "first warning", fix: expect.any(String) },
    { id: "build", status: "warn", detail: "second warning", fix: expect.any(String) },
  ]);
  bundle.mockRejectedValueOnce(new Error("agent.ts must default-export createHarness(...)."));
  const failure = await check("build");
  expect(failure.code).toBe(1);
  expect(failure.report.ok).toBe(false);
  expect(failure.report.checks[0]).toMatchObject({ id: "build", status: "fail", detail: "agent.ts must default-export createHarness(...)." });
});

test("typecheck skips missing config or compiler and otherwise uses the fallback config and first failure lines", async () => {
  expect((await check("typecheck")).report.checks[0]).toMatchObject({ status: "skip", detail: "No project tsconfig." });
  await file("tsconfig.json", "{}");
  expect((await check("typecheck")).report.checks[0]).toMatchObject({ status: "skip", detail: "Local TypeScript is missing." });
  expect(processRun).not.toHaveBeenCalled();
  await file(tsc);
  processRun.mockResolvedValueOnce({ code: 1, output: "one\ntwo\nthree\nfour\nfive\nsix\n" });
  expect((await check("typecheck")).report.checks[0]).toMatchObject({ status: "fail", detail: "one | two | three | four | five" });
  expect(processRun).toHaveBeenCalledWith(dependencies.node, [join(folder, tsc), "--noEmit", "-p", "tsconfig.json"], { cwd: folder, env: {} });
  expect((await check("typecheck")).report.checks[0]).toMatchObject({ status: "pass", detail: expect.stringContaining("tsconfig.json") });
});

test("smoke skips absent scripts, reports missing tsx, and shows the last lines of a failed demo", async () => {
  expect((await check("smoke")).report.checks[0]).toMatchObject({ status: "skip", fix: expect.stringContaining("create-little-stack") });
  await file("scripts/little-smoke.mts");
  expect((await check("smoke")).report.checks[0]).toMatchObject({ status: "fail", detail: "Local tsx is missing." });
  expect(processRun).not.toHaveBeenCalled();
  await file(tsx);
  processRun.mockResolvedValueOnce({ code: 1, output: "one\ntwo\nthree\nfour\nfive\nsix\n" });
  expect((await check("smoke")).report.checks[0]).toMatchObject({ status: "fail", detail: "two | three | four | five | six" });
  expect(processRun).toHaveBeenCalledWith(dependencies.node, [join(folder, tsx), "scripts/little-smoke.mts"], { cwd: folder, env: { LITTLE_DEMO: "1" } });
});

test("login fails for no or corrupt saved sign-in and honors the environment override without reading home", async () => {
  expect((await check("login")).report.checks[0]).toMatchObject({ status: "fail", fix: "Run littledb login." });
  await file(savedLogin, "not JSON", home);
  expect((await check("login")).report.checks[0].status).toBe("fail");
  readText.mockClear();
  dependencies.env = { LITTLEDB_MANAGEMENT_KEY: "ldbm_fixture" };
  expect((await check("login")).report.checks[0]).toMatchObject({ status: "pass", detail: "LITTLEDB_MANAGEMENT_KEY is set." });
  expect(readText).not.toHaveBeenCalled();
});

test("tracing-key skips unset keys and selects environment, .env.local, then .env", async () => {
  expect((await check("tracing-key")).report.checks[0].status).toBe("skip");
  await file(".env", 'LITTLEDB_API_KEY="ldb_fixture"\n');
  expect((await check("tracing-key")).report.checks[0].status).toBe("pass");
  await file(".env.local", "export LITTLEDB_API_KEY=ldbm_fixture # comment\n");
  expect((await check("tracing-key")).report.checks[0]).toMatchObject({ status: "fail", detail: expect.stringContaining("prefix ldbm_.") });
  dependencies.env = { LITTLEDB_API_KEY: "wrong-prefix" };
  expect((await check("tracing-key")).report.checks[0]).toMatchObject({ status: "fail", detail: expect.stringContaining("valid project key format") });
  dependencies.env = { LITTLEDB_API_KEY: "ldb_environment_fixture" };
  expect((await check("tracing-key")).report.checks[0].status).toBe("pass");
  dependencies.env = { LITTLEDB_API_KEY: "" };
  expect((await check("tracing-key")).report.checks[0].status).toBe("skip");
});

test("parity handles missing, short, malformed JSON and malformed shape with physical line numbers", async () => {
  expect((await check("parity")).report.checks[0].status).toBe("skip");
  await file(parityFile, "");
  expect((await check("parity")).report.checks[0]).toMatchObject({ status: "warn", detail: expect.stringContaining("0 valid parity cases") });
  await file(parityFile, jsonl(parity.slice(0, 1)) + "[bad JSON]\n");
  expect((await check("parity")).report.checks[0]).toMatchObject({ status: "fail", detail: "Parity line 2 is not valid JSON." });
  await file(parityFile, jsonl([parity[0], { ...parity[1], expected: { toolCalls: [] } }]));
  expect((await check("parity")).report.checks[0]).toMatchObject({ status: "fail", detail: "Parity line 2 does not match the parity case format." });
  expect(parseParityFile(jsonl(parity).replace(/\n/g, "\r\n"))).toEqual(parity);
  expect(() => parseParityFile(jsonl(parity) + "\n")).toThrow("Parity line 6");
});

test.each([
  { ...parity[0], id: 1 },
  { ...parity[0], input: { messages: "text" } },
  { ...parity[0], expected: { output: 10 } },
  { ...parity[0], expected: { output: "ok", toolCalls: [{ name: "tool" }] } },
  { ...parity[0], expected: { output: "ok", toolCalls: [{ name: 1, input: {} }] } },
  { ...parity[0], note: false },
])("the parity parser rejects invalid case fields %#", (entry) => {
  expect(() => parseParityFile(jsonl([entry]))).toThrow("Parity line 1 does not match the parity case format.");
});

test("only runs the selected checks in report order and usage errors exit 2 before touching dependencies", async () => {
  expect((await report("--only=connectors,folder,folder")).report.checks.map(({ id }: { id: string }) => id)).toEqual(["folder", "connectors"]);
  expect(bundle).not.toHaveBeenCalled();
  expect(processRun).not.toHaveBeenCalled();
  expect(readText).not.toHaveBeenCalled();
  expect(fileKind.mock.calls.map(([path]) => path)).toEqual(["agent.ts", "agent.mts", "agent.js", "agent.mjs", "connectors"].map((path) => join(folder, path)));
  fileKind.mockClear();
  for (const args of [["--only", "folder,toString"], ["--only"], ["--only="], ["--live"], ["one", "two"]]) {
    const result = await invoke(["migrate", "check", "--json", ...args]);
    expect(result).toMatchObject({ code: 2, out: "", err: expect.stringContaining([...ids, ...liveIds].join(", ")) });
  }
  expect(fileKind).not.toHaveBeenCalled();
});

test("doctor and migrate check emit the same human and JSON output and failure exit status", async () => {
  for (const format of [[], ["--json"]]) {
    const flags = [...format, "--run-project", "--only", "folder,instructions,smoke", "project"];
    dependencies.cwd = scratch;
    const migrate = await invoke(["migrate", "check", ...flags]);
    expect(await invoke(["doctor", ...flags])).toEqual(migrate);
    expect(migrate.code).toBe(1);
    if (!format.length) expect(migrate.out).toBe([
      "✗ folder No supported agent entry file.",
      "  Fix: Add agent.ts with a default export from createHarness(...).",
      "! instructions instructions.md is missing or empty.",
      "  Fix: Write the agent's instructions in instructions.md.",
      "– smoke No scripts/little-smoke.mts.",
      "  Fix: Use create-little-stack to generate a keyless smoke script.",
      "",
    ].join("\n"));
  }
});

test("both formats redact environment and dotenv keys even when a diagnostic echoes them", async () => {
  const environmentKey = "ldbm_short_fake";
  const token = "synthetic fixture token!";
  const dotenvKey = "not-a-real-dotenv-key";
  dependencies.env = { LITTLEDB_MANAGEMENT_KEY: environmentKey, OPENAI_API_KEY: token };
  await file(".env", `LITTLEDB_API_KEY=${dotenvKey}\n`);
  await file(".env.local", "LITTLEDB_API_KEY=ldbm_local_fixture\n");
  await file("scripts/little-smoke.mts");
  await file(tsx);
  bundle.mockRejectedValue(new Error(`Cannot build: ${environmentKey} ${encodeURIComponent(token)}\nLITTLEDB_API_KEY=${dotenvKey}`));
  processRun.mockResolvedValue({ code: 1, output: `Cannot smoke: ldbm_local_fixture ${dotenvKey}` });
  for (const format of [[], ["--json"]]) {
    const { out, err, code } = await invoke(["doctor", "--run-project", "--only", "build,smoke,login,tracing-key", ...format]);
    expect(code).toBe(1);
    for (const value of [environmentKey, token, encodeURIComponent(token), dotenvKey, "ldbm_local_fixture"]) {
      expect(out).not.toContain(value);
      expect(err).not.toContain(value);
    }
    expect(out).toContain("prefix ldbm_.");
    expect(out).toContain("[redacted]");
    expect(out).not.toContain("LITTLEDB_API_KEY=");
  }
});

test("project checks skip by default even when selected, and static checks continue", async () => {
  await passingFolder();
  const result = await report();
  expect(result.code).toBe(0);
  expect(result.err).toBe("");
  expect(result.report.checks.map(({ status }: { status: string }) => status)).toEqual([
    "pass", "pass", "skip", "pass", "skip", "skip", "pass", "pass", "pass", "skip", "skip", "skip",
  ]);
  const selected = await report("--only", "build,typecheck,smoke");
  expect(selected.report.checks).toMatchObject(["build", "typecheck", "smoke"].map((id) => ({
    id, status: "skip", fix: expect.stringContaining(`--run-project --only ${id}`),
  })));
  const human = await invoke(["doctor", "--only", "smoke"]);
  expect(human.out).toContain("– smoke Project execution requires --run-project.");
  const staticOnly = await report("--run-project", "--only", "folder");
  expect(staticOnly.err).toBe("");
  expect(bundle).not.toHaveBeenCalled();
  expect(processRun).not.toHaveBeenCalled();
});

test("the local runner spawns directly with the supplied working directory and environment", async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  const spawnChild = vi.fn(() => child);
  const local = localMigrationDependencies(() => 0, spawnChild);
  const args = [join(folder, tsx), "scripts/little-smoke.mts"];
  const env = { PATH: "/fixture/bin", LITTLE_DEMO: "1" };
  const result = local.run(dependencies.node, args, { cwd: folder, env });
  expect(spawnChild).toHaveBeenCalledExactlyOnceWith(dependencies.node, args, { cwd: folder, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.write("fixture stdout\n");
  child.stderr.write("fixture stderr\n");
  child.emit("close", 7);
  await expect(result).resolves.toMatchObject({ code: 7, output: "fixture stdout\nfixture stderr\n" });
});

test("without --live the selected live rows skip and use no transport", async () => {
  const { readAgent, sendTurn, readTrace } = fakeLive();
  const result = await report("--only", liveIds.join(","));
  expect(result.code).toBe(0);
  expect(result.err).toBe("");
  expect(result.report.checks).toEqual(liveIds.map((id) => ({
    id, status: "skip", code: "needs_flag", detail: "Live checks require --live.", ms: 0,
  })));
  expect(readText).not.toHaveBeenCalled();
  expect(readAgent).not.toHaveBeenCalled();
  expect(sendTurn).not.toHaveBeenCalled();
  expect(readTrace).not.toHaveBeenCalled();
});

test.each([
  ["--live"],
  ["--live", "--branch", "preview", "--trace", "some-id"],
  ["--branch", "preview"],
  ["--trace", "some-id"],
  ["--agent", "support"],
  ["--message", "synthetic input"],
  ["--wait", "2"],
  ["--live", "--branch", "preview", "--only", "deployed,trace"],
  ["--live", "--branch"],
  ["--live", "--branch="],
  ["--live", "--branch", "preview", "--agent="],
  ["--live", "--trace", ".."],
  ["--live", "--branch", "preview", "--message="],
  ["--live", "--trace", "some-id", "--wait=0"],
  ["--live", "--trace", "some-id", "--wait=-1"],
  ["--live", "--trace", "some-id", "--wait=Infinity"],
])("rejects invalid live arguments before any read or send (%j %j %j)", async (...args: string[]) => {
  const { readAgent, sendTurn, readTrace } = fakeLive();
  const result = await invoke(["doctor", "--json", ...args]);
  expect(result).toMatchObject({ code: 2, out: "", err: expect.stringContaining("--live") });
  expect(readText).not.toHaveBeenCalled();
  expect(fileKind).not.toHaveBeenCalled();
  expect(readAgent).not.toHaveBeenCalled();
  expect(sendTurn).not.toHaveBeenCalled();
  expect(readTrace).not.toHaveBeenCalled();
  expect(result.err).not.toContain("synthetic input");
});

test("the login check fails and all live checks skip without a terminal sign-in", async () => {
  const { readAgent, sendTurn, readTrace } = fakeLive({ signedIn: false });
  const result = await report("--live", "--branch", "preview", "--only", "login,deployed,turn,trace");
  expect(result.code).toBe(1);
  expect(result.err).toBe("");
  expect(result.report.checks).toMatchObject([
    { id: "login", status: "fail", fix: "Run littledb login." },
    ...liveIds.map((id) => ({ id, status: "skip", detail: expect.stringContaining("terminal sign-in") })),
  ]);
  expect(readText).toHaveBeenCalledExactlyOnceWith(join(home, savedLogin));
  expect(readAgent).not.toHaveBeenCalled();
  expect(sendTurn).not.toHaveBeenCalled();
  expect(readTrace).not.toHaveBeenCalled();
});

test("branch verification announces a single paid message before any request and passes in both formats", async () => {
  const { readAgent, sendTurn, readTrace } = fakeLive();
  const events: string[] = [];
  readAgent.mockImplementation(async () => { events.push("agent"); return deployment; });
  sendTurn.mockImplementation(async () => { events.push("turn"); return { version: 3, reply: readyReply }; });
  readTrace.mockImplementation(async () => { events.push("trace"); return { agent: "support", version: 3, spans: 4 }; });
  for (const format of [[], ["--json"]]) {
    events.length = 0;
    readAgent.mockClear();
    sendTurn.mockClear();
    readTrace.mockClear();
    const result = await invoke(["migrate", "check", "agents/Support", ...branchFlags, ...format], { events });
    expect(result.code).toBe(0);
    expect(result.err.trim().split("\n")).toEqual([expect.stringContaining("The project pays for the model call.")]);
    expect(events).toEqual(["stderr", "agent", "turn", "trace"]);
    expect(readAgent).toHaveBeenCalledExactlyOnceWith("support");
    expect(sendTurn).toHaveBeenCalledExactlyOnceWith(branchUrl, expect.stringMatching(/^migrate-check-/), defaultMessage);
    expect(readTrace).toHaveBeenCalledExactlyOnceWith("trace-fixture", expect.any(AbortSignal));
    const details = ["support v3 is on preview.", "Replied with 5 characters and no tool calls.", "Trace trace-fixture arrived: support v3, 4 spans."];
    if (format.length) {
      expect(JSON.parse(result.out)).toEqual({
        ok: true, version: 1, folder: join(folder, "agents", "Support"),
        checks: liveIds.map((id, index) => ({ id, status: "pass", detail: details[index], ms: 0 })),
      });
    } else {
      expect(result.out.trim().split("\n")).toEqual(liveIds.map((id, index) => `✓ ${id} ${details[index]}`));
    }
  }
  expect(processRun).not.toHaveBeenCalled();
  expect(bundle).not.toHaveBeenCalled();
});

test.each([undefined, { productionBranch: "main", branches: [] }])("missing agent or branch fails with the deploy line (%j)", async (agent) => {
  const { readAgent, sendTurn, readTrace } = fakeLive();
  readAgent.mockResolvedValue(agent);
  const result = await report("agents/support", ...branchFlags);
  expect(result.code).toBe(1);
  expect(result.report.checks).toMatchObject([
    { id: "deployed", status: "fail", fix: "littledb deploy agents/support --branch preview" },
    { id: "turn", status: "skip" },
    { id: "trace", status: "skip" },
  ]);
  expect(sendTurn).not.toHaveBeenCalled();
  expect(readTrace).not.toHaveBeenCalled();
});

test("explicitly targeting production warns and still sends one turn", async () => {
  const { readAgent, sendTurn } = fakeLive();
  readAgent.mockResolvedValue({ ...deployment, productionBranch: "preview" });
  const result = await report(...branchFlags, "--agent", "named-agent");
  expect(readAgent).toHaveBeenCalledExactlyOnceWith("named-agent");
  expect(result.code).toBe(0);
  expect(result.report.checks[0]).toMatchObject({ status: "warn", detail: expect.stringContaining("production traffic") });
  expect(sendTurn).toHaveBeenCalledTimes(1);
});

test.each([
  [{ commit: "another-head" }, "differs from this folder's HEAD"],
  [{ dirty: true }, "uncommitted changes"],
])("warns using provenance joined to the current deployment by ID (%j)", async (git, reason) => {
  const { readAgent, sendTurn } = fakeLive();
  readAgent.mockResolvedValue({ ...deployment, deployments: [{ id: "dep-other", git: { commit: "local-head" } }, { id: "dep-current", git }] });
  const result = await report("agents/Support Team", "--agent", "support", ...branchFlags);
  expect(result.code).toBe(0);
  expect(result.report.checks[0]).toMatchObject({
    id: "deployed", status: "warn", detail: expect.stringContaining(reason),
    fix: "Deploy again: littledb deploy 'agents/Support Team' --branch preview --name support",
  });
  expect(sendTurn).toHaveBeenCalledTimes(1);
});

test("deployment-only selection does not send a turn and absent provenance needs no Git read", async () => {
  const { readAgent, sendTurn, readTrace, headCommit } = fakeLive();
  readAgent.mockResolvedValue({ ...deployment, deployments: [{ id: "dep-other", git: { dirty: true } }] });
  const result = await report("--live", "--branch", "preview", "--only", "deployed");
  expect(result.code).toBe(0);
  expect(result.err).toContain("No model call is needed.");
  expect(result.report.checks).toMatchObject([{ id: "deployed", status: "pass" }]);
  expect(sendTurn).not.toHaveBeenCalled();
  expect(readTrace).not.toHaveBeenCalled();
  expect(headCommit).not.toHaveBeenCalled();
});

test.each([
  [new LittleAgentError("Too many turns.", 429, { code: "rate_limited" }), "rate_limited: Too many turns.", undefined],
  [new LittleAgentError("This agent needs a signed user token from your backend.", 401), "HTTP 401: This agent needs a signed user token from your backend.", "littledb migrate check --live --trace <id>"],
  [new Error("The stream ended with an error."), "The stream ended with an error.", undefined],
])("a refused or errored turn is never retried (%s)", async (error, detail, fix) => {
  const { readAgent, sendTurn, readTrace } = fakeLive();
  sendTurn.mockResolvedValue({ error, reply: readyReply });
  const result = await report("--live", "--branch", "preview", "--only", "turn,trace");
  expect(result.code).toBe(1);
  expect(result.report.checks).toMatchObject([
    { id: "turn", status: "fail", detail, ...(fix ? { fix: expect.stringContaining(fix) } : {}) },
    { id: "trace", status: "skip" },
  ]);
  expect(readAgent).toHaveBeenCalledTimes(1);
  expect(sendTurn).toHaveBeenCalledTimes(1);
  expect(readTrace).not.toHaveBeenCalled();
});

test("a default turn with tools warns, and a custom message can pass with the same tools", async () => {
  const { sendTurn } = fakeLive();
  sendTurn.mockResolvedValue({
    version: 3,
    reply: {
      ...readyReply,
      parts: [...readyReply.parts,
        { type: "tool-balance", output: "hidden tool output" },
        { type: "dynamic-tool", toolName: "audit", input: "hidden tool input" },
      ],
    },
  });
  const warning = await report(...branchFlags);
  expect(warning.code).toBe(0);
  expect(warning.report.checks[1]).toMatchObject({
    id: "turn", status: "warn", detail: "Replied with 5 characters and called balance, audit.",
    fix: expect.stringContaining("--message"),
  });
  expect(warning.out).not.toContain("hidden tool");
  expect(sendTurn).toHaveBeenCalledExactlyOnceWith(branchUrl, expect.stringMatching(/^migrate-check-/), defaultMessage);
  sendTurn.mockClear();
  const custom = await report(...branchFlags, "--message", "Custom synthetic input.");
  expect(custom.code).toBe(0);
  expect(custom.report.checks[1]).toMatchObject({ id: "turn", status: "pass" });
  expect(sendTurn).toHaveBeenCalledExactlyOnceWith(branchUrl, expect.stringMatching(/^migrate-check-/), "Custom synthetic input.");
});

test("a turn needs reply text and a successful reply without a trace ID shows the tracing repair command", async () => {
  const { sendTurn, readTrace } = fakeLive();
  sendTurn.mockResolvedValueOnce({ reply: { ...readyReply, parts: [{ type: "text", text: " " }] } });
  const empty = await report(...branchFlags);
  expect(empty.report.checks[1]).toMatchObject({ id: "turn", status: "fail", detail: expect.stringContaining("containing text") });
  sendTurn.mockResolvedValueOnce({ reply: { ...readyReply, metadata: {} } });
  const missing = await report("agents/support", ...branchFlags);
  expect(missing.code).toBe(1);
  expect(missing.report.checks[2]).toMatchObject({
    id: "trace", status: "fail", fix: expect.stringContaining("littledb deploy agents/support --branch preview --rotate-tracing-key"),
  });
  expect(readTrace).not.toHaveBeenCalled();
});

test("the third trace read passes, with exporter backoff between reads", async () => {
  const { readTrace, sleep, sendTurn } = fakeLive();
  readTrace.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
  const result = await report(...branchFlags);
  expect(result.code).toBe(0);
  expect(result.report.checks[2]).toMatchObject({ id: "trace", status: "pass", ms: 1_500 });
  expect(readTrace).toHaveBeenCalledTimes(3);
  expect(sleep.mock.calls).toEqual([[500], [1_000]]);
  expect(sendTurn).toHaveBeenCalledTimes(1);
});

test("trace polling has a 17 second default and honors a shorter override after the turn", async () => {
  const { readTrace, sleep, sendTurn } = fakeLive();
  readTrace.mockResolvedValue(undefined);
  const result = await report(...branchFlags);
  expect(result.code).toBe(1);
  expect(result.report.checks[2]).toMatchObject({
    id: "trace", status: "fail", detail: expect.stringContaining("trace-fixture did not arrive after 17 seconds"),
    fix: expect.stringContaining("littledb migrate check --live --trace trace-fixture"), ms: 17_000,
  });
  expect(sleep.mock.calls).toEqual([[500], [1_000], [2_000], [4_000], [4_000], [4_000], [1_500]]);
  expect(sendTurn).toHaveBeenCalledTimes(1);

  sleep.mockClear();
  sendTurn.mockImplementationOnce(async () => {
    await sleep(60_000);
    return { version: 3, reply: readyReply };
  });
  const shorter = await report(...branchFlags, "--wait", "0.75");
  expect(shorter.report.checks[1]).toMatchObject({ id: "turn", status: "pass", ms: 60_000 });
  expect(shorter.report.checks[2]).toMatchObject({
    id: "trace", status: "fail", detail: expect.stringContaining("after 0.75 seconds"), ms: 750,
  });
  expect(sleep.mock.calls).toEqual([[60_000], [500], [250]]);
});

test("trace-only verification reads no deployment and sends no messages", async () => {
  const { readAgent, sendTurn, readTrace } = fakeLive();
  readTrace.mockResolvedValueOnce({ spans: 1 });
  const result = await report("--live", "--trace", "external-trace", "--only", liveIds.join(","));
  expect(result.code).toBe(0);
  expect(result.report.checks).toMatchObject([
    { id: "deployed", status: "skip", detail: expect.stringContaining("--trace") },
    { id: "turn", status: "skip", detail: expect.stringContaining("--trace") },
    { id: "trace", status: "pass", detail: "Trace external-trace arrived: 1 span." },
  ]);
  expect(result.err).toContain("No model call is needed.");
  expect(readAgent).not.toHaveBeenCalled();
  expect(sendTurn).not.toHaveBeenCalled();
  expect(readTrace).toHaveBeenCalledExactlyOnceWith("external-trace", expect.any(AbortSignal));
});

test("a trace version mismatch warns and a non-404 read error fails without polling again", async () => {
  const { readTrace, sleep } = fakeLive();
  readTrace.mockResolvedValueOnce({ version: 4, spans: 2 });
  const mismatch = await report(...branchFlags);
  expect(mismatch.code).toBe(0);
  expect(mismatch.report.checks[2]).toMatchObject({
    id: "trace", status: "warn", detail: "Trace trace-fixture arrived: v4, 2 spans. The agent connection reported v3.",
  });
  readTrace.mockClear();
  readTrace.mockRejectedValueOnce(new ApiError(403, "Read permission required."));
  const forbidden = await report("--live", "--trace", "external-trace", "--only", "trace");
  expect(forbidden.code).toBe(1);
  expect(forbidden.report.checks[0]).toMatchObject({ id: "trace", status: "fail", code: "trace_read_failed", detail: "HTTP 403: Read permission required." });
  expect(readTrace).toHaveBeenCalledTimes(1);
  expect(sleep).not.toHaveBeenCalled();
});

test("live errors keep codes and redact transcript and credential markers in both output formats", async () => {
  const { sendTurn, readTrace } = fakeLive();
  const input = "private fixture input!";
  const reply = "private fixture reply";
  const key = "fake provider credential";
  dependencies.env = { ...dependencies.env, PROVIDER_KEY: key };
  const turnResult = {
    reply: { ...readyReply, parts: [{ type: "text", text: reply }] },
    error: new LittleAgentError(`Turn refused: ${encodeURIComponent(input)} ${reply} ${key}`, 429, { code: "rate_limited" }),
  };
  sendTurn.mockResolvedValue(turnResult);
  for (const format of [[], ["--json"]]) {
    const result = await invoke(["doctor", ...branchFlags, "--message", input, ...format]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("rate_limited: Turn refused:");
    for (const marker of [input, encodeURIComponent(input), reply, key]) {
      expect(result.out).not.toContain(marker);
      expect(result.err).not.toContain(marker);
    }
  }
  expect(readTrace).not.toHaveBeenCalled();
  sendTurn.mockResolvedValue({ reply: turnResult.reply, version: 3 });
  readTrace.mockRejectedValue(new ApiError(500, `Trace read failed: ${input} ${reply} ${key}`));
  const result = await report(...branchFlags, "--message", input);
  expect(result.report.checks[2].detail).toBe("HTTP 500: Trace read failed: [redacted] [redacted] [redacted]");
});

test("the CLI adapters use terminal sign-in for reads and send one anonymous POST through a fake transport", async () => {
  const littleDBOrigin = "https://littledb.example.test";
  const agentsOrigin = new URL(branchUrl).origin;
  const key = "ldbm_trusted_fixture";
  const reply = "private response fixture";
  const message = "private input fixture";
  vi.stubEnv("HOME", home);
  vi.stubEnv("LITTLEDB_URL", undefined);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", undefined);
  vi.stubEnv("LITTLEDB_AGENTS_URL", undefined);
  vi.stubEnv("LITTLEDB_PROJECT", undefined);
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_other_project_fixture");
  await file(savedLogin, JSON.stringify({
    url: littleDBOrigin, agentsUrl: agentsOrigin, key, project: { slug: "project", name: "Project" },
  }), home);

  const events: string[] = [];
  const transport = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    events.push(`${init?.method ?? "GET"} ${url}`);
    if (url === `${agentsOrigin}/v1/agents/support` || url === `${littleDBOrigin}/v1/traces/trace-fixture`) {
      expect(headers.get("authorization")).toBe(`Bearer ${key}`);
      expect(headers.get("x-littledb-project")).toBe("project");
    } else {
      expect(headers.has("authorization")).toBe(false);
      expect(headers.get("x-little-user")).toBe("anon:migrate-check");
      expect(init?.redirect).toBe("error");
    }
    if (url === `${agentsOrigin}/v1/agents/support`) return Response.json({ agent: { ...deployment, deployments: [] } });
    if (url === branchUrl) return Response.json({ agent: "support", branch: "preview", version: { number: 3 }, users: "anonymous" });
    if (url === `${branchUrl}/chat`) {
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        chatId: expect.stringMatching(/^migrate-check-/), message: { parts: [{ type: "text", text: message }] },
      });
      const chunks = [
        { type: "start", messageMetadata: readyReply.metadata },
        { type: "text-start", id: "a" },
        { type: "text-delta", id: "a", delta: reply },
        { type: "text-end", id: "a" },
        { type: "finish", finishReason: "stop" },
      ];
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    }
    if (url === `${littleDBOrigin}/v1/traces/trace-fixture`) {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(init?.redirect).toBe("error");
      return Response.json({
        trace: { id: "trace-fixture", harness: "support", input: message, output: reply },
        spans: [{ input: message, output: reply }], subject: null, version: { number: 3 },
      });
    }
    throw new Error("Unexpected request to the fake transport.");
  });
  vi.stubGlobal("fetch", transport);
  const result = await invoke([
    "migrate", "check", join(folder, "support"), ...branchFlags, "--message", message, "--json",
  ], { realAdapters: true, events });
  expect(result.code).toBe(0);
  expect(JSON.parse(result.out).checks).toMatchObject(liveIds.map((id) => ({ id, status: "pass" })));
  expect(JSON.parse(result.out).checks[2].detail).toBe("Trace trace-fixture arrived: support v3, 1 span.");
  expect(events).toEqual([
    "stderr", `GET ${agentsOrigin}/v1/agents/support`, `GET ${branchUrl}`,
    `POST ${branchUrl}/chat`, `GET ${littleDBOrigin}/v1/traces/trace-fixture`,
  ]);
  for (const marker of [key, message, reply]) {
    expect(result.out).not.toContain(marker);
    expect(result.err).not.toContain(marker);
  }
});

test("appends one private history row per check or doctor run without diagnostic fields", async () => {
  await mkdir(join(folder, "littledb-migration"));
  await invoke(["migrate", "check", "--only", "folder"]);
  await invoke(["doctor", "--only", "build"]);
  const path = join(folder, "littledb-migration", "checks.jsonl");
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const events = (await readFile(path, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  expect(events).toEqual([
    { type: "check", at: expect.any(String), rows: [{ id: "folder", status: "fail", code: "no_entry", ms: 0 }] },
    { type: "check", at: expect.any(String), rows: [{ id: "build", status: "skip", code: "needs_flag", ms: 0 }] },
  ]);
});

test("leaves no directory when absent and keeps output and exit status if history cannot be written", async () => {
  const argv = ["migrate", "check", "--only", "folder", "--json"];
  const before = await invoke(argv);
  await expect(stat(join(folder, "littledb-migration"))).rejects.toMatchObject({ code: "ENOENT" });
  await mkdir(join(folder, "littledb-migration", "checks.jsonl"), { recursive: true });
  expect(await invoke(argv)).toEqual(before);
});

test("records checks at the launcher root when checking a subfolder", async () => {
  await mkdir(join(folder, "agent"));
  await mkdir(join(folder, "littledb-migration"));
  dependencies.env = { LITTLEDB_MIGRATION_CHECK_ROOT: folder };
  await invoke(["migrate", "check", "agent", "--only", "folder"]);
  const record = JSON.parse(await readFile(join(folder, "littledb-migration", "checks.jsonl"), "utf8"));
  expect(record.rows).toEqual([{ id: "folder", status: "fail", code: "no_entry", ms: 0 }]);
  await expect(stat(join(folder, "agent", "littledb-migration"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("records checks in the working directory when a different folder is checked directly", async () => {
  await mkdir(join(folder, "agent", "littledb-migration"), { recursive: true });
  await mkdir(join(folder, "littledb-migration"));
  await invoke(["migrate", "check", "agent", "--only", "folder"]);
  const record = JSON.parse(await readFile(join(folder, "littledb-migration", "checks.jsonl"), "utf8"));
  expect(record.rows).toEqual([{ id: "folder", status: "fail", code: "no_entry", ms: 0 }]);
  await expect(stat(join(folder, "agent", "littledb-migration", "checks.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });
});
