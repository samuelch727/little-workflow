import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { type Flags } from "./auth.js";
import { improvementCommand, runImprovement } from "./improvement.js";
import { commandHint } from "./messages.js";
import { ApiError } from "./service-api.js";

function fixture(...replies: unknown[]) {
  const request = vi.fn<(flags: Flags, method: string, path: string, body?: unknown) => Promise<unknown>>()
    .mockRejectedValue(new Error("Unexpected request"));
  for (const reply of replies) {
    if (reply instanceof Error) request.mockRejectedValueOnce(reply);
    else request.mockResolvedValueOnce(reply);
  }
  const write = vi.fn<(line: string) => void>();
  const hint = vi.fn<(line: string) => void>();
  const run = (...args: string[]) => runImprovement(improvementCommand(args)!, args,
    <T>(flags: Flags, method: string, path: string, body?: unknown) => request(flags, method, path, body) as Promise<T>, write, hint);
  return { request, write, hint, run };
}

const page = { total: 0, nextOffset: null, traces: [] };
const search = ["reviews", "traces", "--subject", "harness:demo"];

test.each(["production", "trial", "experiment", "any"])("passes through explicit trace environment %s without a default hint", async environment => {
  const { run, request, write, hint } = fixture(page);
  await run(...search, "--environment", environment);
  expect(request).toHaveBeenCalledExactlyOnceWith({}, "GET", `/review/traces?subject=harness%3Ademo&environment=${environment}`, undefined);
  expect(write).toHaveBeenCalledExactlyOnceWith(JSON.stringify(page, null, 2));
  expect(hint).not.toHaveBeenCalled();
});

test("default trace search omits the environment and only hints when the total is zero", async () => {
  const { run, request, hint } = fixture({ ...page, total: 1 }, page);
  await run(...search, "--offset", "2");
  expect(hint).not.toHaveBeenCalled();
  await run(...search);
  expect(request.mock.calls.map(([, , path]) => path)).toEqual([
    "/review/traces?subject=harness%3Ademo&offset=2", "/review/traces?subject=harness%3Ademo",
  ]);
  expect(hint).toHaveBeenCalledExactlyOnceWith("Searched production only. Use --environment any to search all environments.");
});

test.each([
  { args: ["traces", "flag", "trace", "--span", "span", "--comment", "check"], path: "/traces/trace/flags", method: "POST", hint: " Check the trace and span IDs." },
  { args: ["proposals", "comments", "prp_sample"], path: "/proposals/prp_sample", method: "GET", hint: " Check the proposal ID and project." },
  { args: ["queue", "--proposal", "prp_sample"], path: "/proposals/prp_sample", method: "GET", hint: "" },
])("returns a fixed 404 for $path (%#)", async ({ args, path, method, hint }) => {
  const f = fixture(new ApiError(404, "private diagnostic", "private code"));
  await expect(f.run(...args, "--verbose")).rejects.toMatchObject({ message: `LittleDB returned HTTP 404.${hint}` });
  expect(f.request.mock.calls.map(([, method, path]) => [method, path])).toEqual([[method, path]]);
  expect(f.write).not.toHaveBeenCalled();
});

test("test memory 404 points to the environment and pins the request to the selected deployment", async () => {
  const agent = { name: "demo", production: null, productionConnection: "lc_live", branches: [
    { name: "preview", connection: "lc_preview", deployment: { id: "dep_preview" } },
  ] };
  const { run, request, write } = fixture({ agent }, new ApiError(404, "private environment diagnostics"));
  await expect(run("test-user", "demo", "--memory-env", "missing", "--branch", "preview", "--verbose"))
    .rejects.toThrow(/^LittleDB returned HTTP 404\. Check the memory environment name and selected deployment\.$/);
  expect(request.mock.calls).toEqual([
    [{}, "GET", "/agents/demo", undefined],
    [{}, "POST", "/agents/demo/test-user", { memoryEnv: "missing", connection: "lc_preview", expectedDeploymentId: "dep_preview", keys: undefined, name: undefined }],
  ]);
  expect(write).not.toHaveBeenCalled();
});

test.each([
  { fields: { users: "anonymous", allowedOrigins: ["*"] }, warns: true },
  { fields: { users: "anonymous", allowedOrigins: ["https://portal.fixture.invalid"] }, warns: false },
  { fields: { users: "signed", allowedOrigins: ["*"] }, warns: false },
  { fields: { users: "anonymous" }, warns: false },
  { fields: { users: "anonymous", allowedOrigins: "*" }, warns: false },
  { fields: {}, warns: false },
])("only warns about anonymous wildcard access when creation confirms it (%#)", async ({ fields, warns }) => {
  const agent = { id: "agt_fixture", name: "demo", subject: { id: "sub_fixture", slug: "demo" } };
  const { run, request, write, hint } = fixture({ agent: { ...agent, ...fields, secret: "private" } });
  await run("agents", "create", "demo", "--model", "provider/model", "--instructions", "Synthetic instructions", "--json");
  expect(request).toHaveBeenCalledExactlyOnceWith({}, "POST", "/agents", {
    name: "demo", model: "provider/model", instructions: "Synthetic instructions", allowedOrigins: undefined,
  });
  expect(write).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ agent }, null, 2));
  if (warns) expect(hint).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("settings set <agent> --users signed"));
  else expect(hint).not.toHaveBeenCalled();
});

test("shows explicit access setup when agent creation confirms private defaults", async () => {
  const agent = { id: "agt_fixture", name: "demo", subject: { id: "sub_fixture", slug: "demo" } };
  const { run, request, write, hint } = fixture({ agent: { ...agent, users: "signed", allowedOrigins: [] } });
  await run("agents", "create", "demo", "--model", "provider/model", "--instructions", "Synthetic instructions", "--json");
  expect(request).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ agent }, null, 2));
  expect(hint).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`settings set demo --users anonymous --allowed-origins '["https://app.example"]'`));
});

test("lab reads and changes what the reviews of an agent keep", async () => {
  const lab = { available: true, enabled: true, files: [] }, file = { text: "# Tried\n", digest: "d1" }, ok = { ok: true };
  const { run, request, write, hint } = fixture(lab, file, file, ok, ok, { enabled: false }, new ApiError(404, "private diagnostic"));
  await run("lab", "list", "desk");
  await run("lab", "show", "desk", "notes/tried & done.md");
  await run("lab", "show", "desk", "tried.md", "--json");
  await run("lab", "set", "desk", "tried.md", "Shorter prompts.");
  await run("lab", "remove", "desk", "tried.md");
  await run("lab", "off", "desk");
  await expect(run("lab", "remove", "desk", "gone.md")).rejects.toThrow("LittleDB returned HTTP 404. See the files with lab list.");
  const path = "/subjects/harness%3Adesk/lab";
  expect(request.mock.calls.map(([, ...call]) => call)).toEqual([
    ["GET", path, undefined], ["GET", `${path}/file?path=notes%2Ftried+%26+done.md`, undefined], ["GET", `${path}/file?path=tried.md`, undefined],
    ["PUT", `${path}/file`, { path: "tried.md", text: "Shorter prompts." }], ["DELETE", `${path}/file?path=tried.md`, undefined],
    ["PATCH", path, { enabled: false }], ["DELETE", `${path}/file?path=gone.md`, undefined],
  ]);
  expect(write.mock.calls).toEqual([[JSON.stringify(lab, null, 2)], [file.text], [JSON.stringify(file, null, 2)]]);
  expect(hint.mock.calls.flat().at(-1)).toBe("Reviews of desk keep nothing from now on. The files stay until you delete them.");
  for (const wrong of [["set", "desk", "tried.md"], ["list"], ["list", "harness:desk"]]) await expect(run("lab", ...wrong)).rejects.toThrow(/Usage|Name an agent/);
});

test("cases lists the runs that wait for a right answer, and adds or dismisses one", async () => {
  const waiting = { datasetId: "dst_1", suggestions: [{ traceId: "tr_1", reason: "review", expected: "On Sunday." }] };
  const { run, request, write, hint } = fixture(waiting, waiting, { split: "dev", filesNotKept: 0 }, { split: null, filesNotKept: 0 }, { datasetId: null, suggestions: [] });
  await run("cases", "list", "desk");
  await run("cases", "add", "desk", "tr_1", "On Sunday, in a second parcel.");
  await run("cases", "dismiss", "desk", "tr_2", "--dataset", "dst_2");
  await expect(run("cases", "dismiss", "desk", "tr_3")).rejects.toThrow("Name the dataset that this one goes to with --dataset.");
  const listed = ["GET", "/subjects/harness%3Adesk/suggested-cases", undefined];
  expect(request.mock.calls.map(([, ...call]) => call)).toEqual([
    listed, listed, ["POST", "/datasets/dst_1/suggestions/tr_1", { expected: "On Sunday, in a second parcel." }],
    ["POST", "/datasets/dst_2/suggestions/tr_2", { dismiss: true }], listed,
  ]);
  expect(write.mock.calls).toEqual([[JSON.stringify(waiting, null, 2)]]);
  expect(hint.mock.calls.flat()).toEqual(["tr_1 is a dev test case now.", "tr_2 is no test case, and it isn't suggested again."]);
});

test("questions lists what the reviewer asks, and saves the owner's answer or that there is no rule", async () => {
  const asked = {
    issue: { id: "iss_1", number: 12, title: "Refunds", state: "open", runs: 4, users: 3 }, agent: "desk", text: "Are damaged final-sale items refunded?",
    status: "open", asked_at: "2026-12-28T01:00:00.000Z", asked_by_name: "Reviewer", answer: null, answered_at: null, answered_by_name: null, every_agent: false,
  };
  const answered = { ...asked, issue: { ...asked.issue, users: 1 }, status: "answered", answer: "Yes,\u001b[2J in full.", answered_at: "2026-12-28T02:00:00.000Z", answered_by_name: "Mia", every_agent: true };
  const dismissed = { ...asked, status: "dismissed", answered_at: "2026-12-28T02:00:00.000Z", answered_by_name: "Mia" };
  const { run, request, write, hint } = fixture({ questions: [asked] }, { questions: [answered] }, { questions: [dismissed] }, { questions: [] }, { questions: [asked] });
  await run("questions", "list", "--project", "shop");
  await run("questions", "list", "--status", "answered");
  await run("questions", "list", "--status", "dismissed");
  await run("questions", "list");
  await run("questions", "list", "--json");
  expect(request.mock.calls.map(([flags, method, path]) => [flags, method, path])).toEqual([
    [{ project: "shop" }, "GET", "/questions?status=open"], [{}, "GET", "/questions?status=answered"],
    [{}, "GET", "/questions?status=dismissed"], [{}, "GET", "/questions?status=open"], [{}, "GET", "/questions?status=open"],
  ]);
  expect(write.mock.calls.flat()).toEqual([
    "#12 desk, 3 people: Are damaged final-sale items refunded?",
    `  ${commandHint('questions answer 12 "<answer>" --project shop')}`,
    "#12 desk, 1 person: Are damaged final-sale items refunded?",
    "  Answered 2026-12-28 by Mia, for every agent: Yes,\\u001b[2J in full.",
    "#12 desk, 3 people: Are damaged final-sale items refunded?",
    "  Dismissed 2026-12-28 by Mia",
    "No open questions.",
    JSON.stringify({ questions: [asked] }, null, 2),
  ]);
  expect(hint.mock.calls.flat()).toEqual([`No such rule? ${commandHint("questions dismiss <issue> --project shop")}`]);
});

test("an answer to a question can come from a file, and the server's own refusals are shown", async () => {
  const folder = await mkdtemp(join(tmpdir(), "littledb-answer-"));
  onTestFinished(() => rm(folder, { recursive: true }));
  const file = join(folder, "answer.md");
  await writeFile(file, "Yes, in full.\n");
  const rule = '- 2026-12-28, Mia (#12): "Are damaged final-sale items refunded?" Yes, in full.';
  const refusals = [[403, "A person answers this."], [404, "Issue #12 has no question."], [409, 'This question has an answer: "Yes."']] as const;
  const errors = refusals.map(([status, message]) => new ApiError(status, `LittleDB ${status}: ${message}`));
  const { run, request, write, hint } = fixture({ rule, review: true }, { rule, review: false }, { ok: true }, ...errors);
  await run("questions", "answer", "#12", `@${file}`);
  await run("questions", "answer", "12", "Yes, in full.", "--every-agent");
  await run("questions", "dismiss", "iss_1");
  for (const error of errors) await expect(run("questions", "answer", "12", "Yes.")).rejects.toBe(error);
  expect(request.mock.calls.slice(0, 3).map(([, ...call]) => call)).toEqual([
    ["POST", "/issues/12/question/answer", { answer: "Yes, in full." }],
    ["POST", "/issues/12/question/answer", { answer: "Yes, in full.", everyAgent: true }],
    ["POST", "/issues/iss_1/question/dismiss", undefined],
  ]);
  expect(write.mock.calls.flat()).toEqual([rule, rule]);
  expect(hint.mock.calls.flat()).toEqual([
    "Added to the business rules of the agent. A review starts in a minute.",
    "Added to the business rules of every agent. The next review reads them.",
    "No rule. The agent stays as it is.",
  ]);
  for (const wrong of [["list", "desk"], ["list", "--status", "new"], ["list", "--every-agent"], ["answer", "12"], ["answer", "12", " "], ["dismiss"], ["dismiss", "12", "--every-agent"]]) {
    await expect(run("questions", ...wrong)).rejects.toThrow("Usage");
  }
  expect(request).toHaveBeenCalledTimes(6);
});
