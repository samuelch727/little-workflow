import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";
import { runProjectFiles } from "./project-files.js";
import { ApiError } from "./service-api.js";

const bin = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const run = promisify(execFile);
const key = "ldb_synthetic_fixture";
const projectId = "prj_fixture";
const input = [{ role: "user", content: "x".repeat(5_000) }, { role: "assistant", content: [{ type: "text", text: "Second part" }] }];
const fullPage = (traces: { id: string; input?: unknown; output?: unknown }[], nextCursor: string | null, scope = projectId) => ({
  download: true, projectId: scope, traces: traces.map(trace => ({ ...trace, projectId: scope })), nextCursor,
});

test("imports mapped rows with one project connection and resumes a lost batch response", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littledb-cli-files-"));
  const added: unknown[] = [];
  const batches: number[] = [];
  const tokens = new Set<string>();
  const scopes: unknown[][] = [];
  let lost = true;
  const server = createServer(async (request, response) => {
    scopes.push([request.headers.authorization, request.headers["x-littledb-project"]]);
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    const progress = () => ({ rows: added.length, nextBatch: batches.length });
    tokens.add(body.fileImport.key);
    response.setHeader("content-type", "application/json");
    if (request.url === "/v1/datasets") {
      response.end(JSON.stringify({ dataset: { id: "dst_fixture" }, fileImport: progress() }));
    } else if (request.url === "/v1/datasets/dst_fixture/items") {
      batches.push(body.fileImport.batch);
      added.push(...body.items);
      if (lost) {
        lost = false;
        response.destroy();
      } else response.end(JSON.stringify({ fileImport: progress() }));
    } else response.writeHead(404).end("{}");
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    await writeFile(join(directory, "cases.csv"), 'question;answer;topic\n"sample; question";yes;support\n;left out;\n' + "question;answer;support\n".repeat(250));
    const args = [bin, "datasets", "import", "cases.csv", "--input", "question", "--expected", "answer", "--tags", "topic", "--project", "fixture"];
    const exec = () => run(process.execPath, args, { cwd: directory, env: { HOME: directory, TMPDIR: directory, LITTLEDB_URL: url, LITTLEDB_API_KEY: key } });
    await expect(exec()).rejects.toMatchObject({ code: 1, stdout: "" });
    const completed = await exec();
    expect(completed.stderr).toContain("Line 3: missing input");
    expect(completed.stderr).toContain("all 251 test cases");
    expect(tokens.size).toBe(1);
    expect(batches).toEqual([0, 1]);
    expect(added).toHaveLength(251);
    expect(added[0]).toEqual({ input: "sample; question", expected: "yes", metadata: { tags: ["support"] } });
    expect(scopes).toEqual(Array.from({ length: 4 }, () => [`Bearer ${key}`, "fixture"]));
    expect(await readdir(directory)).toEqual(["cases.csv"]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("exports without overwriting and releases temporary files after a refused page", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littledb-cli-files-"));
  const filters: URLSearchParams[] = [];
  const dataset = { id: "dst_fixture", projectId: "prj_fixture", updatedAt: "2026-12-22T18:00:00Z" };
  const row = { datasetId: dataset.id, input: "=literal", expected: { answer: 1 }, metadata: { tags: ["support"] }, split: "holdout", archived: false };
  let failure: "refused" | "oversize" | "mismatch" | null = null;
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://fixture");
    response.setHeader("content-type", "application/json");
    if (url.pathname === "/v1/datasets/dst_fixture") {
      expect(url.searchParams.get("pagination")).toBe("cursor");
      expect(url.searchParams.get("limit")).toBe("10");
      const archived = url.searchParams.has("cursor");
      const items = [{ ...row, id: archived ? "archived" : "active", archived }];
      response.end(JSON.stringify({ dataset, total: 2, items, nextCursor: archived ? null : "second" }));
    } else if (url.pathname === "/v1/traces") {
      filters.push(url.searchParams);
      const cursor = url.searchParams.get("cursor");
      if (failure === "refused" && cursor) response.writeHead(403).end(JSON.stringify({ error: { message: "Permission revoked." } }));
      else if (failure === "oversize" && cursor) response.writeHead(413).end(JSON.stringify({ error: { message: "A trace is too large to download." } }));
      else response.end(JSON.stringify(fullPage(
        [{ id: "one", input, output: "<redacted>" }, ...(cursor ? [{ id: "two", input: null, output: "<redacted>" }] : [])],
        cursor || url.searchParams.get("ids") === "one" ? null : "next", cursor && failure === "mismatch" ? "prj_other" : projectId,
      )));
    } else response.writeHead(404).end("{}");
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const cli = (...args: string[]) => run(process.execPath, [bin, ...args], { cwd: directory, env: { HOME: directory, TMPDIR: directory, LITTLEDB_URL: url, LITTLEDB_API_KEY: key } });
    const result = await cli("datasets", "export", dataset.id);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim().split("\n").map(line => JSON.parse(line))).toEqual([
      { input: row.input, expected: row.expected, metadata: row.metadata, split: row.split, archived: false },
      { input: row.input, expected: row.expected, metadata: row.metadata, split: row.split, archived: true },
    ]);
    expect(await cli("datasets", "export", dataset.id, "--format", "csv", "--out", "cases.csv"))
      .toEqual({ stdout: "", stderr: "Saved 2 cases to cases.csv.\n" });
    const original = await readFile(join(directory, "cases.csv"), "utf8");
    expect(original).toContain('"' + "'" + '=literal"');
    expect((await stat(join(directory, "cases.csv"))).mode & 0o777).toBe(0o600);
    await expect(cli("datasets", "export", dataset.id, "--out", "cases.csv")).rejects.toMatchObject({
      code: 1, stdout: "", stderr: "Error: cases.csv already exists. Choose another name.\n",
    });
    expect(await readFile(join(directory, "cases.csv"), "utf8")).toBe(original);
    const command = ["traces", "export", "--status", "error", "--env", "trial", "--score", "example", "--max", "0.2"];
    const traces = await cli(...command);
    expect(traces.stderr).toBe("");
    expect(traces.stdout.trim().split("\n").map(line => JSON.parse(line))).toEqual([
      { id: "one", input, output: "<redacted>" }, { id: "two", input: null, output: "<redacted>" },
    ]);
    expect(filters.every(params => params.get("download") === "full")).toBe(true);
    expect(filters.every(params => params.get("limit") === "50")).toBe(true);
    expect(filters.map(p => [p.get("status"), p.get("environment"), p.get("scoreName"), p.get("maxScore"), p.get("cursor")])).toEqual([
      ["error", "trial", "example", "0.2", null], ["error", "trial", "example", "0.2", "next"],
    ]);
    expect(await cli(...command, "--out", "saved.jsonl"))
      .toEqual({ stdout: "", stderr: "Saved 2 traces to saved.jsonl.\n" });
    expect(await cli(...command, "--ids", "one", "--out", "one.jsonl"))
      .toEqual({ stdout: "", stderr: "Saved 1 trace to one.jsonl.\n" });
    for (const outcome of ["refused", "oversize", "mismatch"] as const) {
      failure = outcome;
      await expect(cli(...command, "--out", "traces.jsonl")).rejects.toMatchObject({
        code: 1, stdout: "", stderr: expect.not.stringContaining("Saved "),
      });
      await expect(cli(...command)).rejects.toMatchObject({ code: 1, stdout: "" });
    }
    expect((await readdir(directory)).sort()).toEqual(["cases.csv", "one.jsonl", "saved.jsonl"]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("exports refuse existing destinations before requesting data and retain the atomic check for late arrivals", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littledb-cli-files-"));
  const out = join(directory, "fixture.jsonl");
  const request = vi.fn();
  const status = vi.fn();
  const exportFile = (command: "dataset-export" | "trace-export") => runProjectFiles(
    command, command === "dataset-export" ? ["dst_fixture"] : [], { out }, new Set(), request, status, process.stdout,
  );
  const refusal = `${out} already exists. Choose another name.`;
  try {
    await writeFile(out, "original");
    await expect(exportFile("dataset-export")).rejects.toThrow(refusal);
    await expect(exportFile("trace-export")).rejects.toThrow(refusal);
    expect(request).not.toHaveBeenCalled();
    expect(await readFile(out, "utf8")).toBe("original");

    await rm(out);
    request.mockImplementationOnce(async () => {
      await writeFile(out, "created during export", { flag: "wx" });
      return fullPage([{ id: "one" }], null);
    });
    await expect(exportFile("trace-export")).rejects.toThrow(refusal);
    expect(request).toHaveBeenCalledTimes(1);
    expect(await readFile(out, "utf8")).toBe("created during export");
    expect(status).not.toHaveBeenCalled();
    expect(await readdir(directory)).toEqual(["fixture.jsonl"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("stopping a download removes the temporary sibling and preserves a file created during export", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littledb-cli-files-"));
  let nextRequested!: () => void;
  const next = new Promise<void>((resolve) => { nextRequested = resolve; });
  const server = createServer((request, response) => {
    if (request.url?.includes("cursor=")) {
      nextRequested();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(fullPage([{ id: "one" }], "next")));
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const child = spawn(process.execPath, [bin, "traces", "export", "--out", "traces.jsonl"], {
      cwd: directory,
      env: { HOME: directory, TMPDIR: directory, LITTLEDB_URL: url, LITTLEDB_API_KEY: key },
    });
    const closed = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject).once("close", resolve);
    });
    try {
      await Promise.race([next, closed.then(() => { throw new Error("The download ended before its second page."); })]);
      await writeFile(join(directory, "traces.jsonl"), "existing output", { flag: "wx" });
      child.kill("SIGINT");
      expect(await closed).toBe(1);
      expect(await readFile(join(directory, "traces.jsonl"), "utf8")).toBe("existing output");
      expect(await readdir(directory)).toEqual(["traces.jsonl"]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the full export reads runs, steps and the agent, hides keys, and says what is in the file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littledb-cli-files-"));
  const out = join(directory, "session.json");
  const secret = ["sk", "live", "51HxxABCDEFGHijklmnop99"].join("_");
  const trace = { id: "tr_1", kind: "turn", status: "error", harness: "desk", subjectId: "sub_1", versionId: "ver_1", sessionId: "main", sessionKey: "main", userId: "user_8812", startTime: "2027-01-02T08:00:00.000Z", input: "Charge user_8812", metadata: {}, toolCount: 1 };
  const asked: string[] = [];
  const answers: Record<string, unknown> = {
    "/sessions/main": { traces: [trace] },
    "/traces": { traces: [trace], nextCursor: null },
    "/traces/tr_1": { trace, scores: [], version: { number: 4 }, spans: [{ id: "s1", name: "charge", type: "tool", status: "error", startTime: trace.startTime, input: { apiKey: secret }, error: { message: "declined" } }] },
    "/subjects/sub_1": { subject: { slug: "desk", kind: "harness" }, model: "claude-sonnet-5-6", releases: [], versions: [] },
    "/subjects/sub_1/settings": { settings: [] },
    "/subjects/sub_1/versions/ver_1": { version: { id: "ver_1", number: 4, content: { instructions: "Be careful." } } },
  };
  const request = async <T>(_method: string, path: string): Promise<T> => {
    asked.push(path);
    const answer = answers[path.split("?")[0]!];
    if (!answer) throw Object.assign(new Error("not found"), { status: 404 });
    return answer as T;
  };
  const said: string[] = [];
  const full = (flags: Record<string, string>) => runProjectFiles("trace-export", [], { full: "true", ...flags }, new Set(), request, (line) => said.push(line), process.stdout);
  try {
    await full({ session: "main", out });
    const file = JSON.parse(await readFile(out, "utf8"));
    expect(file).toMatchObject({ format: "littledb-export", sessions: [{ id: "main", runs: [{ id: "tr_1", version: 4, input: "Charge person 1", steps: [{ name: "charge", input: { apiKey: "[hidden key 1]" } }] }] }], agents: [{ slug: "desk", versions: [{ content: { instructions: "Be careful." } }] }] });
    expect(await readFile(out, "utf8")).not.toContain(secret);
    expect(said[0]).toMatch(/^Saved 1 session, 1 run and 1 step to .*session\.json \(\d+ KB\)\.$/);
    expect(said).toContain("  [hidden key 1] 1 time: charge, input.apiKey");

    asked.length = 0;
    await full({ since: "24h", status: "error", "leave-out": "words,instructions", "real-ids": "true", out: join(directory, "errors.json") });
    const query = new URLSearchParams(asked[0]!.split("?")[1]);
    expect(query.get("status")).toBe("error");
    expect(Date.now() - Date.parse(query.get("since")!)).toBeLessThan(86_500_000);
    const errors = await readFile(join(directory, "errors.json"), "utf8");
    expect(errors).toContain("user_8812");
    expect(errors).toContain("declined");
    expect(errors).not.toContain("Charge");
    expect(errors).not.toContain("Be careful.");

    asked.length = 0;
    await expect(full({ out: join(directory, "all.json") })).rejects.toThrow("Say what to export");
    await expect(full({ since: "yesterday" })).rejects.toThrow("--since expects a time");
    await expect(full({ session: "main", "leave-out": "names" })).rejects.toThrow("--leave-out expects");
    await expect(runProjectFiles("trace-export", [], { "real-ids": "true" }, new Set(), request, () => {}, process.stdout)).rejects.toThrow("--real-ids needs --full.");
    expect(asked).toEqual([]);
    expect((await readdir(directory)).sort()).toEqual(["errors.json", "session.json"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the full export goes on past a workflow and what LittleDB refuses, and names it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littledb-cli-files-"));
  const out = join(directory, "session.json");
  const trace = { id: "tr_2", kind: "workflow", status: "ok", workflow: "briefing", subjectId: "sub_flow", versionId: "ver_9", sessionId: "main", sessionKey: "main", startTime: "2027-01-02T08:00:00.000Z", metadata: {} };
  const asked: string[] = [];
  const answers: Record<string, unknown> = {
    "/sessions/main": { traces: [trace] },
    "/traces/tr_2": { trace, scores: [], version: { number: 1 }, spans: [] },
    "/subjects/sub_flow": { subject: { slug: "briefing", kind: "workflow" }, model: null, releases: [], versions: [] },
  };
  const request = async <T>(_method: string, path: string): Promise<T> => {
    asked.push(path);
    if (!answers[path]) throw new ApiError(400, "LittleDB 400: Only a harness (an agent) has settings.");
    return answers[path] as T;
  };
  const said: string[] = [];
  try {
    await runProjectFiles("trace-export", [], { full: "true", session: "main", out }, new Set(), request, (line) => said.push(line), process.stdout);
    expect(JSON.parse(await readFile(out, "utf8"))).toMatchObject({ sessions: [{ runs: [{ id: "tr_2" }] }], agents: [{ slug: "briefing", kind: "workflow" }] });
    expect(asked).not.toContain("/subjects/sub_flow/settings");
    expect(said).toContain("Not in it: A version of briefing: LittleDB refused it (400)");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
