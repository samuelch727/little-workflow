import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "./service-api.js";
import { runTraceRerun } from "./trace-rerun.js";

const live = { id: "ver_3", number: 3, instructions: "Look it up.", model: "demo/flash", reasoning: "default" };
const settings = { instructions: "Look it up. Say when it is back.", model: "demo/flash", reasoning: "default" };
const attempt = (over: object = {}) => ({
  id: "exp_1", createdAt: Date.parse("2026-12-23T12:00:00Z"), baseVersionId: "ver_3", settings, status: "done", scoring: false,
  error: null, traceId: "run-2", output: "It is back on Friday.", worker: null, ...over,
});
const page = (...tries: object[]) => ({ agent: "library-desk", live, tries });
const run = (id: string, output: unknown, value: number, tools: object[] = []) => ({
  trace: { id, output, durationMs: 1240, costUsd: 0.00123, inputTokens: 10, outputTokens: 5 },
  spans: [{ type: "llm", name: "Answer" }, ...tools],
  scores: [
    { evaluatorId: "evl_1", name: "Says when", value: 0.2, label: null, createdAt: "2026-12-23T11:00:00Z" },
    { evaluatorId: "evl_1", name: "Says when", value, label: null, createdAt: "2026-12-23T12:00:00Z" },
    { evaluatorId: null, name: "quality", value: 1, label: null, createdAt: "2026-12-23T12:00:00Z" },
  ],
});
const answers: Record<string, unknown> = {
  "/traces/run-1": run("run-1", { text: "Ask at the desk." }, 0),
  "/traces/run-2": run("run-2", "It is back on Friday.", 1, [
    { type: "tool", name: "search" }, { type: "tool", name: "search", attributes: {} }, { type: "tool", name: "hold_book", attributes: { stubbed: true } },
  ]),
};

/** Each read of the tries gives the next page, and then the last one again. */
function server(pages: unknown[], other: Record<string, unknown> = {}) {
  const sent: { method: string; path: string; body?: unknown; project: string | undefined }[] = [];
  const request = vi.fn(async (flags: { project?: string }, method: string, path: string, body?: unknown) => {
    if (method === "POST" || !path.endsWith("/tries")) sent.push({ method, path, project: flags.project, ...(body === undefined ? {} : { body }) });
    const reply = method === "POST" ? other[path] ?? { id: "exp_1" } : path.endsWith("/tries") ? pages.length > 1 ? pages.shift() : pages[0] : other[path] ?? answers[path];
    if (reply instanceof Error) throw reply;
    if (reply === undefined) throw new ApiError(404, "LittleDB 404: Trace not found.");
    return reply;
  });
  const out: string[] = [];
  const status: string[] = [];
  const wait = vi.fn(async (_ms?: number, _value?: unknown, options?: { signal?: AbortSignal }) => { options?.signal?.throwIfAborted(); });
  const go = (...argv: string[]) => runTraceRerun(argv, request, line => out.push(line), line => status.push(line), wait as never);
  return { go, out, status, sent, wait };
}

beforeEach(() => { vi.stubEnv("npm_command", undefined); });
afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
});

test("sends only what changed from the live version, waits, and prints both answers", async () => {
  const directory = await mkdtemp(join(tmpdir(), "littledb-rerun-"));
  try {
    const file = join(directory, "instructions.md");
    await writeFile(file, settings.instructions);
    const s = server([page(), page(attempt({ status: "waiting", traceId: null, output: null })), page(attempt({ status: "running", traceId: null, output: null })),
      page(attempt({ status: "running", traceId: null, output: null })), page(attempt({ scoring: true })), page(attempt())]);
    await s.go("run-1", "--instructions", `@${file}`, "--project", "library");
    expect(s.sent).toEqual([
      { method: "POST", path: "/traces/run-1/tries", project: "library", body: { baseVersionId: "ver_3", instructions: settings.instructions } },
      { method: "GET", path: "/traces/run-1", project: "library" }, { method: "GET", path: "/traces/run-2", project: "library" },
    ]);
    expect(s.status).toEqual([
      "library-desk v3 with changed instructions answers the same message again. Tools that change things only pretend to.",
      "Starting.", "Answering.", "It answered. Its evals are running.",
    ]);
    expect(s.out).toEqual([[
      "Before (1.2 s, $0.00123)", "Ask at the desk.", "",
      "Now, library-desk v3 with changed instructions (1.2 s, $0.00123)", "It is back on Friday.", "",
      "Says when: Didn't pass before, Passed now",
      "Tools that ran: search", "Tools that only pretended: hold_book",
      "Compare every step: littledb traces compare run-1 run-2",
    ].join("\n")]);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test("the model and reasoning can change, and with no change the live version answers again", async () => {
  for (const [argv, body] of [
    [["--model", "demo/pro", "--reasoning", "high"], { model: "demo/pro", reasoning: "high" }],
    [["--reasoning", "custom:adaptive-2"], { reasoning: { custom: "adaptive-2" } }],
    [[], {}],
  ] as const) {
    const s = server([page(), page(attempt())]);
    await s.go("run-1", ...argv, "--json");
    expect(s.sent[0]!.body).toEqual({ baseVersionId: "ver_3", ...body });
    expect(JSON.parse(s.out.join())).toMatchObject({
      agent: "library-desk", version: { id: "ver_3", number: 3 },
      before: { traceId: "run-1", output: { text: "Ask at the desk." }, evals: [{ id: "evl_1", name: "Says when", value: 0 }] },
      try: { id: "exp_1", status: "done", traceId: "run-2", output: "It is back on Friday.", costUsd: 0.00123, evals: [{ value: 1 }], tools: { ran: ["search"], pretended: ["hold_book"] } },
    });
  }
});

test("says what a try waits for", async () => {
  const waiting = (over: object) => page(attempt({ status: "waiting", traceId: null, output: null, ...over }));
  const s = server([page(), waiting({ status: "held" }), waiting({ worker: { waiting: true } }), waiting({ worker: { waiting: true, reason: "It has no runner." } }), page(attempt())]);
  await s.go("run-1");
  expect(s.status.slice(1)).toEqual([
    "Waiting for room under your project's spending limit. It goes on by itself.",
    'No eval worker is asking for this try. It waits until your app runs one, for example db.evalWorker({ subjects: ["harness:library-desk"] }).',
    "This deployment can't run hosted evals. It has no runner.",
  ]);
});

test("a server that is away for a moment doesn't end the wait, and a refusal does", async () => {
  const s = server([page(), new ApiError(503, "LittleDB 503: Updating."), new TypeError("fetch failed"), page(attempt())]);
  await s.go("run-1");
  expect(s.status.slice(1)).toEqual(["LittleDB didn't answer. Asking again."]);
  expect(s.out).toHaveLength(1);
  const refused = server([page(), new ApiError(403, "LittleDB 403: Not allowed.")]);
  await expect(refused.go("run-1")).rejects.toThrow("Not allowed");
});

test("the steps can come in after the answer, or be gone", async () => {
  let reads = 0;
  const s = server([page(), page(attempt())], { get "/traces/run-2"() { return ++reads < 3 ? new ApiError(404, "LittleDB 404: Trace not found.") : answers["/traces/run-2"]; } });
  await s.go("run-1");
  expect(s.out[0]).toContain("Tools that ran: search");
  const gone = server([page(), page(attempt())], { "/traces/run-2": new ApiError(404, "LittleDB 404: Trace not found.") });
  await gone.go("run-1");
  expect(gone.out[0]).toContain("Now, library-desk v3, unchanged\nIt is back on Friday.");
  expect(gone.out[0]).toContain("Its steps are gone.");
});

test("a try that failed or was stopped ends with an error", async () => {
  await expect(server([page(), page(attempt({ status: "failed", error: "The model\u001b[2J refused.", output: null, traceId: null }))]).go("run-1")).rejects.toThrow("The model\\u001b[2J refused.");
  await expect(server([page(), page(attempt({ status: "canceled", output: null, traceId: null }))]).go("run-1")).rejects.toThrow("Stopped before it answered.");
  const s = server([page(), page(attempt({ status: "failed", error: "No key.", output: null, traceId: null }))]);
  await s.go("run-1", "--json");
  expect(JSON.parse(s.out[0]!)).toMatchObject({ try: { status: "failed", error: "No key." } });
  expect(process.exitCode).toBe(1);
});

test("Ctrl-C leaves the try running and says how to find it", async () => {
  const s = server([page(), page(attempt({ status: "running", traceId: null, output: null }))]);
  s.wait.mockImplementation(async (_ms, _value, options) => {
    process.emit("SIGINT");
    expect(process.emit("SIGINT")).toBe(true);
    options?.signal?.throwIfAborted();
  });
  await s.go("run-1");
  expect(s.status.at(-1)).toBe("The try goes on. See it with littledb traces rerun run-1 --list, or stop it with --stop.");
  expect(s.sent.map(({ path }) => path)).toEqual(["/traces/run-1/tries"]);
  expect(process.exitCode).toBe(130);
  expect(process.listenerCount("SIGTERM")).toBe(0);
});

test("lists the tries, newest first", async () => {
  const older = attempt({ id: "exp_0", baseVersionId: "ver_2", status: "failed", error: "No key.", traceId: null, output: null });
  const s = server([page(attempt({ output: "It is back.\nOn Friday." }), older)]);
  await s.go("run-1", "--list");
  expect(s.out).toEqual([[
    "2  Answered  2026-12-23T12:00:00.000Z  demo/flash, reasoning default, changed instructions", "   It is back.…", "   littledb traces compare run-1 run-2",
    "1  Failed  2026-12-23T12:00:00.000Z  demo/flash, reasoning default, from an earlier version", "   No key.",
  ].join("\n")]);
  await s.go("run-1", "--list", "--json");
  expect(JSON.parse(s.out[1]!)).toMatchObject({ agent: "library-desk", live: { id: "ver_3" }, tries: [{ id: "exp_1" }, { id: "exp_0" }] });
  const none = server([page()]);
  await none.go("run-1", "--list");
  expect(none.out).toEqual(["Nothing was tried on this run yet."]);
});

test("stops the try that is going", async () => {
  const s = server([page(attempt({ status: "running", traceId: null, output: null }))]);
  await s.go("run-1", "--stop");
  expect(s.sent).toEqual([{ method: "POST", path: "/experiments/exp_1/cancel", project: undefined }]);
  expect(s.out).toEqual(["Stopped."]);
  await expect(server([page(attempt())]).go("run-1", "--stop")).rejects.toThrow("No try is going on this run.");
});

test("shows the server's own sentence for a run that can't go again", async () => {
  const s = server([page()], { "/traces/run-1/tries": new ApiError(422, "LittleDB 422: This run's message wasn't saved in full, so it can't be sent again.") });
  await expect(s.go("run-1")).rejects.toThrow("This run's message wasn't saved in full");
  await expect(server([{ agent: null, live: null, tries: [] }]).go("run-1")).rejects.toThrow("isn't an answer of one of the project's agents");
  await expect(server([{ agent: "library-desk", live: null, tries: [] }]).go("run-1")).rejects.toThrow("no live version");
});

test.each([
  [[]], [["run-1", "run-2"]], [["run-1", "--list", "--stop"]], [["run-1", "--list", "--model", "demo/pro"]], [["run-1", "--model", " "]],
  [["run-1", "--model", "a/b", "--model", "a/c"]], [["run-1", "--force"]], [["run-1", "--reasoning", "hihg"]], [["run-1", "--reasoning", "custom:"]],
])("refuses %j before it asks for anything", async argv => {
  const s = server([page()]);
  await expect(s.go(...argv)).rejects.toThrow(/^Usage: littledb traces rerun|^Use --reasoning/);
  expect(s.sent).toEqual([]);
});
