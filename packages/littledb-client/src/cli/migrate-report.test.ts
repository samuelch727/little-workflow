import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";
import { appendCheckHistory } from "./migrate-history.js";
import { runMigrationReport } from "./migrate-report.js";
import { migrationReportSchema } from "./migrate-report-format.js";
import { littledbPackageVersion } from "./messages.js";

vi.mock("./auth.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("./auth.js")>(),
  savedLogin: async () => ({ url: "https://littledb.example.test", key: "ldbm_synthetic_fixture_key" }),
}));

const savedId = "3f0c1a52-9d1e-4c7b-8a55-0b7a4f6c2e19";
const gap = "The connect guide did not say where the trace id comes from in a streamed reply.";
const file = (records: object[]) => records.map(record => JSON.stringify(record)).join("\n") + "\n";

let folder: string;
let notes: string;
beforeEach(async () => {
  folder = await mkdtemp(join(await realpath(tmpdir()), "migration-report-"));
  notes = join(folder, "littledb-migration");
  await mkdir(notes);
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(folder, { recursive: true, force: true });
});

async function status(extra: object = {}) {
  await writeFile(join(notes, "status.json"), JSON.stringify({
    skill: "0.2.0-alpha.8", agent: "codex", source: "langgraph", route: "connect", stage: 3, gaps: [gap], ...extra,
  }));
}

const savedLogin = async () => ({ url: "https://littledb.example.test", key: "ldbm_synthetic_fixture_key" });
const tty = (isTTY = false) => Object.assign(new PassThrough(), { isTTY });

async function show(argv: string[] = [], env: NodeJS.ProcessEnv = {}, send = {
  input: tty(), terminal: tty(), savedLogin: savedLogin as () => Promise<Awaited<ReturnType<typeof savedLogin>> | undefined>,
}) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMigrationReport(argv, value => { out.push(value + "\n"); }, value => err.push(value), {
    cwd: folder, env, ...send,
  });
  return { code, stdout: out.join(""), stderr: err };
}

test("summarizes worst and latest check outcomes and the last usage of each stretch", async () => {
  await status();
  await writeFile(join(notes, "checks.jsonl"), file([
    { type: "report", id: savedId },
    { type: "check", rows: [
      { id: "typecheck", status: "warn", code: "no_typescript", ms: 501 },
      { id: "typecheck", status: "fail", code: "type_errors", ms: 5210 },
      { id: "typecheck", status: "pass", code: null, ms: 200 },
      { id: "build", status: "skip", code: "needs_flag", ms: 0 },
    ] },
    { type: "check", rows: [{ id: "typecheck", status: "pass", code: null, ms: 120 }] },
  ]), { mode: 0o600 });
  await writeFile(join(notes, "run.jsonl"), file([
    { type: "littledb.run", agent: "codex", agentVersion: "0.63.0", startedAt: "2026-12-11T04:00:00.000Z" },
    { type: "command" },
    { type: "usage", usage: { inputTokens: 7, outputTokens: 5 } },
    { type: "usage", usage: { inputTokens: 12, outputTokens: 9, cachedInputTokens: 2 } },
    { type: "exit", code: 0, endedAt: "2026-12-11T04:00:42.000Z" },
    { type: "littledb.run", agent: "codex", agentVersion: "0.63.0", continue: true },
    { type: "usage", usage: { inputTokens: 4, outputTokens: 3 } },
    { type: "exit", code: 1 },
    { type: "littledb.run", agent: "claude", agentVersion: "2.1.2" },
    { type: "usage", usage: { costUsd: 0.125 } },
  ]));
  const preview = await show();
  expect(preview.code).toBe(0);
  const expected = {
    version: 1, id: savedId, cli: littledbPackageVersion, skill: "0.2.0-alpha.8",
    agent: "codex", source: "langgraph", route: "connect", stage: 3,
    checks: [{ id: "typecheck", runs: 2, failed: 1, status: "pass", code: null, ms: 120 }],
    runs: [
      { agent: "codex", version: "0.63.0", stretches: 2, continued: 1, failed: 1, seconds: 42, commands: 1, inputTokens: 16, outputTokens: 12, cachedInputTokens: 2 },
      { agent: "claude", version: "2.1.2", stretches: 1, continued: 0, failed: 0, seconds: null, commands: 0, costUsd: 0.125 },
    ],
    gaps: [gap],
  };
  expect(preview.stdout).toBe(JSON.stringify(migrationReportSchema.parse(expected), null, 2) + "\n");
  expect(preview.stderr).toEqual([
    "This report would go to https://littledb.example.test.",
    "Nothing was sent. Only the gaps contain free text.",
    "The coding agent wrote the gaps. Recognizable secrets, links, email addresses and paths were filtered. Read the gaps before sending.",
    "Edit littledb-migration/status.json and run littledb migrate report again to review changes.",
    "To send, run littledb migrate report --send and answer yes at a terminal. That prompt is a CLI safeguard. The server verifies the management key and cannot verify who approved.",
  ]);
});

const pass = { id: "parity", status: "pass", code: null, ms: 1 };
const fail = { id: "parity", status: "fail", code: "invalid_parity", ms: 7 };
const warn = { id: "parity", status: "warn", code: "few_cases", ms: 3 };
const skip = { id: "parity", status: "skip", code: "no_parity", ms: 0 };

test.each([
  { order: "pass then skip", rows: [pass, skip], expected: { ...pass, runs: 1, failed: 0 } },
  { order: "fail then pass then skip", rows: [fail, pass, skip], expected: { ...pass, runs: 2, failed: 1 } },
  { order: "pass then skip then fail then skip", rows: [pass, skip, fail, skip], expected: { ...fail, runs: 2, failed: 1 } },
  { order: "skip then warn then skip", rows: [skip, warn, skip], expected: { ...warn, runs: 1, failed: 0 } },
  { order: "only skips", rows: [skip, skip], expected: { ...skip, runs: 1, failed: 0 } },
])("reports the latest executed check or a single v1 skip for $order", async ({ rows, expected }) => {
  await status();
  await writeFile(join(notes, "checks.jsonl"), file(rows.map(row => ({ type: "check", rows: [row] }))), { mode: 0o600 });
  const preview = await show();
  expect(preview.code).toBe(0);
  expect(JSON.parse(preview.stdout).checks).toEqual([expected]);
});

test("cleans planted private values, drops suspicious lines, and bounds the remaining gaps", async () => {
  const envSecret = "synthetic_env_sensitive_value";
  const dotenvSecret = "synthetic_dotenv_sensitive_value";
  const key = "ldbm_synthetic_fixture_value";
  const sessionId = "9d6c7903-8ad2-4a64-af18-e32c06482888";
  const workspace = "a0b7c34d56e78fa0".repeat(4);
  const path = "/private/secret-project";
  const home = "~/private/project";
  const windows = "C:\\private\\secret";
  const url = "https://synthetic.example.test/private";
  const email = "developer@synthetic.example.test";
  const unwanted = [envSecret, dotenvSecret, key, sessionId, workspace, path, home, windows, url, email, "private-other-field", "alice@example"];
  await writeFile(join(folder, ".env"), "PRIVATE_TOKEN=" + dotenvSecret + "\n");
  await writeFile(join(notes, "run.jsonl"), file([
    { type: "littledb.run", agent: "codex", agentVersion: "private-other-field", workspace },
    { type: "session", sessionId },
  ]));
  await writeFile(join(notes, "checks.jsonl"), file([
    { type: "check", rows: [
      { id: "typecheck", status: "fail", code: "private-other-field", ms: 2 },
      { id: "parity", status: "warn", code: "few_cases", ms: 3, detail: "private-other-field" },
    ] },
  ]), { mode: 0o600 });
  await status({
    unknown: "private-other-field", source: "private-other-field",
    gaps: ["Oldest should be dropped.", ...Array(17).fill(gap), "x".repeat(600), unwanted.slice(0, 10).join(" "), "Owner alice@example"],
  });
  const preview = await show(["--show"], { SYNTHETIC_PASSWORD: envSecret });
  expect(preview.code).toBe(0);
  const data = JSON.parse(preview.stdout);
  expect(data.source).toBeNull();
  expect(data.runs[0].version).toBeNull();
  expect(data.checks).toEqual([{ id: "parity", status: "warn", code: "few_cases", ms: 3, runs: 1, failed: 0 }]);
  expect(data.gaps).toHaveLength(19);
  expect(data.gaps[17]).toBe("x".repeat(499) + "…");
  expect(data.gaps[18]).toBe("[redacted] [redacted] [redacted] [redacted] [redacted] [path] [path] [path] [link] [email]");
  for (const value of unwanted) expect(preview.stdout + preview.stderr.join("\n")).not.toContain(value);
  expect(preview.stderr).toContain("Dropped 1 older status.json gaps.");
  expect(preview.stderr).toContain("Omitted 1 status.json gaps that could not be cleaned.");
});

test("defaults to preview, persists one ID, and rejects send flags without transport", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await status();
  const first = await show();
  const second = await show(["--show"]);
  const rejected = await show(["--send"]);
  expect(first.code).toBe(0);
  expect(second.stdout).toBe(first.stdout);
  expect(rejected).toMatchObject({ code: 1, stdout: first.stdout });
  expect(rejected.stderr.at(-1)).toBe("Sending a report needs a person at a terminal. Nothing was sent.");
  expect(await show(["--send", "--yes"])).toMatchObject({ code: 2, stdout: "" });
  expect((await readFile(join(notes, "checks.jsonl"), "utf8")).trim().split("\n")).toHaveLength(1);
  expect(fetch).not.toHaveBeenCalled();
});

test("fails closed for linked inputs and for unreadable redaction sources", async () => {
  await status();
  await symlink(join(notes, "status.json"), join(folder, ".env"));
  expect(JSON.parse((await show()).stdout).gaps).toEqual([]);
  await link(join(notes, "status.json"), join(folder, "linked-status"));
  const linked = await show();
  expect(JSON.parse(linked.stdout).skill).toBeNull();
  expect(linked.stderr).toContain("Could not read status.json safely.");
  await chmod(join(notes, "checks.jsonl"), 0o640);
  await writeFile(join(notes, "checks.jsonl"), "");
  const unsaved = await show();
  expect(unsaved.code).toBe(0);
  expect(unsaved.stderr).toContain("Could not save this report ID. The preview uses a temporary ID.");
});

test("fails with one diagnostic when there is no migration directory", async () => {
  await rm(notes, { recursive: true });
  expect(await show()).toEqual({
    code: 1, stdout: "", stderr: ["The migration folder needs a regular littledb-migration/ directory."],
  });
});

test("accepts the exact synthetic example from the pinned v1 contract", () => {
  const golden = {
    "version": 1,
    "id": "3f0c1a52-9d1e-4c7b-8a55-0b7a4f6c2e19",
    "cli": "0.2.0-alpha.9",
    "skill": "0.2.0-alpha.8",
    "agent": "codex",
    "source": "langgraph",
    "route": "connect",
    "stage": 3,
    "checks": [
      { "id": "typecheck", "runs": 4, "failed": 3, "status": "pass", "code": null, "ms": 5210 },
      { "id": "parity", "runs": 2, "failed": 0, "status": "warn", "code": "few_cases", "ms": 3 }
    ],
    "runs": [
      { "agent": "codex", "version": "0.63.0", "stretches": 3, "continued": 2, "failed": 0,
        "seconds": 1260, "commands": 41, "inputTokens": 812345, "outputTokens": 40211,
        "cachedInputTokens": 700100 }
    ],
    "gaps": ["The connect guide did not say where the trace id comes from in a streamed reply."]
  };
  expect(migrationReportSchema.parse(golden)).toEqual(golden);
});

test("concurrent check runs append complete private records", async () => {
  const path = join(notes, "checks.jsonl");
  await Promise.all(Array.from({ length: 12 }, (_, ms) =>
    appendCheckHistory(folder, [{ id: "typecheck", status: "fail", code: "type_errors", detail: "synthetic secret detail", ms }]),
  ));
  const records = (await readFile(path, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
  expect(records).toHaveLength(12);
  expect(records.map(record => record.rows[0].ms).sort((a, b) => a - b)).toEqual(Array.from({ length: 12 }, (_, ms) => ms));
  for (const record of records) {
    expect(record).toEqual({
      type: "check", at: expect.any(String),
      rows: [{ id: "typecheck", status: "fail", code: "type_errors", ms: expect.any(Number) }],
    });
  }
});

test("the CLI entrypoint writes the same preview with one trailing newline and makes no request", async () => {
  await status();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const stdout: string[] = [];
  const stderr: string[] = [];
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk, encodingOrCallback) => {
    stdout.push(String(chunk));
    const callback: unknown = encodingOrCallback;
    if (typeof callback === "function") callback();
    return true;
  });
  const warn = vi.spyOn(process.stderr, "write").mockImplementation(chunk => { stderr.push(String(chunk)); return true; });
  try {
    await main(["migrate", "report", folder, "--show"]);
  } finally {
    write.mockRestore();
    warn.mockRestore();
  }
  const preview = await show();
  expect(stdout).toEqual([preview.stdout]);
  expect(stderr.join("")).toBe(preview.stderr.join("\n") + "\n");
  expect(fetch).not.toHaveBeenCalled();
});

function ttyAnswer(answer: string) {
  const input = tty(true);
  const terminal = tty(true);
  const prompts: string[] = [];
  let answered = false;
  terminal.on("data", chunk => {
    prompts.push(String(chunk));
    if (!answered && prompts.join("").includes("[y/N]")) {
      answered = true;
      queueMicrotask(() => input.write(answer + "\n"));
    }
  });
  return { input, terminal, prompts, savedLogin };
}

test("requires an interactive yes and sends the exact reviewed bytes only once", async () => {
  await status({ gaps: ["The guide omitted how to check a trace for fixture@synthetic.example."] });
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(null, { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  const preview = await show();
  const declined = ttyAnswer("no");
  expect(await show(["--send"], {}, declined)).toMatchObject({ code: 0, stdout: preview.stdout });
  expect(fetch).not.toHaveBeenCalled();

  const consent = ttyAnswer("yes");
  const sent = await show(["--send"], {}, consent);
  expect(sent.code).toBe(0);
  expect(consent.prompts.join("")).toContain("Send this report to https://littledb.example.test? [y/N]");
  expect(fetch).toHaveBeenCalledExactlyOnceWith("https://littledb.example.test/v1/migrations/reports", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer ldbm_synthetic_fixture_key" },
    body: preview.stdout, redirect: "manual",
  });
  expect(sent.stdout).toBe(preview.stdout);
  expect(sent.stdout).not.toContain("fixture@synthetic.example");
  expect(sent.stderr.at(-1)).toBe("Sent migration report " + JSON.parse(preview.stdout).id + ".");
});

test("never prompts or sends with a launcher marker, project key, or unsaved report ID", async () => {
  await status();
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const consent = ttyAnswer("yes");
  expect((await show(["--send"], { LITTLEDB_MIGRATION_CHECK_ROOT: folder }, consent)).code).toBe(1);
  const noLogin = { ...consent, savedLogin: async () => undefined };
  expect((await show(["--send"], { LITTLEDB_API_KEY: "ldb_synthetic_project_key" }, noLogin)).code).toBe(1);
  await show();
  const path = join(notes, "checks.jsonl");
  await writeFile(path, "");
  await chmod(path, 0o640);
  expect((await show(["--send"], {}, consent)).code).toBe(1);
  expect(consent.prompts).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  [200, "Sent migration report", 0],
  [400, "did not accept the report format", 1],
  [404, "Nothing was stored.", 1],
  [429, "Try again tomorrow.", 1],
  [500, "HTTP 500", 1],
  [302, "HTTP 302", 1],
] as const)("handles HTTP %s once without exposing the server body", async (statusCode, message, expectedCode) => {
  await status();
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response("synthetic-private-server-response", { status: statusCode }));
  vi.stubGlobal("fetch", fetch);
  const preview = await show(["--send"], { LITTLEDB_MANAGEMENT_KEY: "ldbm_env_fixture", LITTLEDB_URL: "https://explicit.example.test" }, ttyAnswer("y"));
  expect(preview.code).toBe(expectedCode);
  expect(preview.stderr.at(-1)).toContain(message);
  expect(preview.stderr.join(" ")).not.toContain("synthetic-private-server-response");
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[0]).toBe("https://explicit.example.test/v1/migrations/reports");
});
