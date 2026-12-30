import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { openBrowser } from "./auth.js";
import { main } from "./main.js";

vi.mock("./auth.js", async original => ({
  ...await original<typeof import("./auth.js")>(), openBrowser: vi.fn(),
}));

const origin = "https://little.example";
const projectKey = "ldb_synthetic_checks";
const terminalKey = "ldbm_synthetic_terminal";
const projectId = "prj_synthetic";
const projectSlug = "starter";
const approvalId = "apr_" + "a".repeat(96);
const digest = "b".repeat(64);
const rubric = "The answer stays on topic.";
const judge = { name: "Useful answer", kind: "judge", config: { rubric } };
const exact = { name: "Contains a note", kind: "code", config: { check: "contains", value: "Note" } };
const disclosure = { name: "Tells only what was asked", kind: "rules", config: {
  labels: { path: "context.case.topics", id: "id", describe: ["topic", "answer"] },
  seenPath: "context.told",
  known: ["context.case.opening"],
  instructions: "Greetings state no fact.",
  rules: [
    { name: "Private topic", when: { label: { share: { eq: "never" } } } },
    { name: "Too early", message: "Its prerequisite comes first.", when: { label: { share: { eq: "after" } }, unseen: "requires" } },
    { name: "Invented fact", when: { unlabelled: true } },
  ],
} };
const complete = { name: "Guide entry is complete", kind: "code", config: { check: "data_rules", tool: "show_entry", rules: [
  { name: "Not filled in", when: { blank: ["entry.title"] } },
  { name: "Too few sites", when: { count: { of: "entry.sites", where: { share: { ne: "never" } }, is: { lt: 2 } } } },
  { name: "Site named twice", when: { each: "entry.sites", repeats: "id" } },
  { name: "Unknown nearby site", message: "Move it down.", when: { each: "entry.sites", where: { near: { exists: true } }, unseen: { field: "near", id: "id" } } },
  { name: "Private site named", when: { says: { terms: ["entry.private"], in: ["entry.title", "entry.sites"] } } },
] } };
const caseId = "littledb.caseId";

type Packet = { method: string; url: URL; headers: Headers; payload: unknown };
type Item = { id: string; input: unknown; expected: unknown; split: string; metadata: Record<string, unknown>;
  archived: boolean; verification: string; inputHash: string; expectedHash: string };
type Dataset = { id: string; name: string; subject_slug: string; subject_kind: string; items: Item[] };
type Evaluator = { id: string; name: string; kind: string; config: Record<string, unknown>; subject_slug: string;
  subject_kind: string; sample_rate: number; enabled: boolean; role: string };
type ApprovalAction = { path: string; bodyJson: string };
let root: string;
let folder: string;
let stdout: string[];
let stderr: string[];
let packets: Packet[];
let datasets: Dataset[];
let evaluators: Evaluator[];
let intercept: (packet: Packet) => Response | undefined;
let approve: ApprovalAction[];
let approveTarget: string;

const named = (body: { name: string; subject: string }) => {
  const [subject_kind, subject_slug] = body.subject.split(":");
  return { name: body.name, subject_kind: subject_kind!, subject_slug: subject_slug! };
};
const publicId = (prefix: string, index: number) => prefix + "_" + index.toString(10).padStart(26, "0");

async function fixture(file: string, text: string | object) {
  const path = join(folder, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof text === "string" ? text : JSON.stringify(text));
}

async function login() {
  const path = join(root, ".config/littledb/config.json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ url: origin, agentsUrl: origin, key: terminalKey,
    project: { slug: projectSlug }, organization: { slug: "team" }, scopes: ["read", "deploy"] }));
}

function fakeService(input: URL | string | Request, init?: RequestInit) {
  const url = new URL(String(input));
  if (url.origin !== origin) throw new Error("Unexpected request origin");
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  const binary = headers.get("content-type") === "application/octet-stream";
  const payload = init?.body === undefined ? undefined : binary ? init.body : JSON.parse(String(init.body));
  const packet = { method, url, headers, payload };
  packets.push(packet);
  const overridden = intercept(packet);
  if (overridden) return overridden;
  const path = url.pathname;
  if (path === "/v1/settings") return Response.json({ project: {
    id: headers.get("authorization") === `Bearer ${terminalKey}` ? approveTarget : projectId, slug: projectSlug,
  } });
  if (path === "/v1/evaluators") {
    if (method === "GET") return Response.json({ evaluators });
    const evalBody = payload as Evaluator & { subject: string; sampleRate: number };
    evaluators.push({ ...evalBody, ...named(evalBody), id: publicId("evl", evaluators.length), sample_rate: evalBody.sampleRate });
    return Response.json({ evaluator: evaluators.at(-1) }, { status: 201 });
  }
  if (path === "/v1/datasets") {
    if (method === "GET") return Response.json({ datasets });
    datasets.push({ ...named(payload), id: publicId("dst", datasets.length), items: [] });
    return Response.json({ dataset: datasets.at(-1) }, { status: 201 });
  }
  const dataset = datasets.find(row => path === `/v1/datasets/${row.id}` || path === `/v1/datasets/${row.id}/items`);
  if (dataset && method === "GET") {
    const items = dataset.items.filter(row => row.archived === url.searchParams.has("archived"));
    const offset = Number(url.searchParams.get("offset") ?? 0);
    return Response.json({ dataset, items: items.slice(offset, offset + 1_000), total: items.length });
  }
  if (dataset && method === "POST") {
    const items = payload.items as Item[];
    dataset.items.push(...items.map((row, index) => ({
      ...row, id: publicId("itm", dataset.items.length + index), expected: row.expected ?? null, archived: false,
      verification: "unverified", inputHash: digest, expectedHash: digest,
    })));
    return Response.json({ added: items.length }, { status: 201 });
  }
  if (path === "/v1/guardrails" && method === "GET") return Response.json({ guardrails: [] });
  if (path === "/v1/guardrails/compile" && method === "POST") return Response.json({ draft: { text: payload.text, checks: {} } });
  if (path === "/v1/approvals" && method === "POST") {
    if (headers.get("authorization") !== `Bearer ${terminalKey}`) throw new Error("Wrong approval credential");
    approve = payload.requests;
    return Response.json({ id: approvalId, url: `${origin}/approve/${approvalId}`,
      expiresAt: new Date(Date.now() + 600_000).toISOString(), interval: 5 }, { status: 201 });
  }
  if (path === `/v1/approvals/${approvalId}` && method === "GET") {
    for (const action of approve) {
      const dataset = datasets.find(row => action.path === `/v1/datasets/${row.id}/expected/attest`)!;
      const ids = new Set(JSON.parse(action.bodyJson).items.map((row: Item) => row.id));
      for (const item of dataset.items.filter(row => ids.has(row.id))) item.verification = "attested_import";
    }
    return Response.json({ status: "approved", results: approve.map((_, index) => ({ index, status: 200, json: { applied: true } })) });
  }
  if (path.endsWith("/deployments/source") && method === "GET") return Response.json({ source: [] });
  if (path.endsWith("/deployments/source") && method === "POST") {
    const bytes = Buffer.from(init!.body as Uint8Array);
    return Response.json({ sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
  }
  if (path.endsWith("/deployments") && method === "POST") return Response.json({
    deployment: { number: 2 }, branch: { url: origin, production: true },
    agent: { productionBranch: "dev" }, productionUrl: origin, reused: true,
  });
  throw new Error(`Unexpected ${method} ${path}`);
}

const apply = (args: string[] = []) => main(["checks", "apply", folder, "--json", ...args]);
const writes = () => packets.filter(row => row.method === "POST");
const results = () => JSON.parse(stdout.join("")).results;
const rows = (length: number, withExpected = false) => Array.from({ length }, (_, index) =>
  JSON.stringify({ id: `case-${index}`, input: { index }, ...(withExpected ? { expected: { pass: true } } : {}),
    split: index % 2 ? "holdout" : "dev" })).join("\n");

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "checks-cli-"));
  folder = join(root, "support");
  await mkdir(folder);
  vi.stubEnv("HOME", root);
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_API_KEY", projectKey);
  vi.stubEnv("LITTLEDB_PROJECT", undefined);
  vi.stubEnv("LITTLEDB_AGENTS_URL", origin);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", undefined);
  vi.stubEnv("npm_command", undefined);
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) vi.stubEnv(name, undefined);
  packets = [];
  datasets = [];
  evaluators = [];
  approve = [];
  approveTarget = projectId;
  process.exitCode = undefined;
  intercept = () => undefined;
  stdout = [];
  stderr = [];
  vi.stubGlobal("fetch", vi.fn(async (input, init) => fakeService(input, init)));
  vi.mocked(openBrowser).mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { stdout.push(String(chunk)); return true; });
  vi.spyOn(process.stderr, "write").mockImplementation(chunk => { stderr.push(String(chunk)); return true; });
});

afterEach(async () => {
  process.exitCode = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

test("applies two evals and a 25-line dataset twice and makes no second write", async () => {
  await fixture("evals/useful.json", judge);
  await fixture("evals/exact.json", exact);
  await fixture("cases/samples.jsonl", rows(25));
  await apply();
  expect(results().map((x: { status: string }) => x.status)).toEqual(["created", "created", "created"]);
  expect(datasets[0]?.items).toHaveLength(25);
  expect(datasets[0]?.items[1]).toMatchObject({ split: "holdout", metadata: { [caseId]: "case-1" } });
  stdout = [];
  packets = [];
  await apply();
  expect(results().map((x: { status: string }) => x.status)).toEqual(["same", "same", "same"]);
  expect(writes()).toEqual([]);
});

test("creates a rules eval from a file, then reports the same and a changed rule", async () => {
  await fixture("evals/disclosure.json", disclosure);
  await apply();
  expect(results()).toEqual([{ file: "evals/disclosure.json", status: "created" }]);
  expect(writes()[0]?.payload).toMatchObject({ ...disclosure, subject: "harness:support", config: { ...disclosure.config, maxRequestBytes: 65_536 } });
  stdout = [];
  packets = [];
  await apply();
  expect(results()).toEqual([{ file: "evals/disclosure.json", status: "same" }]);
  await fixture("evals/disclosure.json", { ...disclosure, config: { ...disclosure.config, rules: disclosure.config.rules.slice(0, 2) } });
  stdout = [];
  await apply();
  expect(results()).toEqual([{ file: "evals/disclosure.json", status: "differs" }]);
  expect(writes()).toEqual([]);
});

test.each([
  [{ rules: [] }, "config.rules"],
  [{ rules: [{ name: "Both", when: { unlabelled: true, unseen: "requires" } }] }, "config.rules.0.when"],
  [{ rules: [{ name: "Empty", when: { label: { share: {} } } }] }, "config.rules.0.when"],
  [{ labels: { path: "context.case.topics", id: "id", describe: [] } }, "config.labels.describe"],
])("refuses an unusable rules eval before any request (%#)", async (change, field) => {
  await fixture("evals/disclosure.json", { ...disclosure, config: { ...disclosure.config, ...change } });
  await expect(apply()).rejects.toThrow(`evals/disclosure.json: ${field}`);
  expect(packets).toEqual([]);
});

test("creates a data rules check from a file, then reports the same", async () => {
  await fixture("evals/complete.json", complete);
  await apply();
  expect(results()).toEqual([{ file: "evals/complete.json", status: "created" }]);
  expect(writes()[0]?.payload).toMatchObject({ ...complete, subject: "harness:support" });
  stdout = [];
  await apply();
  expect(results()).toEqual([{ file: "evals/complete.json", status: "same" }]);
});

test.each([
  [{ each: "entry.sites" }],
  [{ each: "entry.sites", where: { share: { eq: "never" } }, repeats: "" }],
  [{ repeats: "id" }],
  [{ unseen: { field: "near", id: "id" } }],
  [{ blank: [] }],
  [{ count: { of: "entry.sites" } }],
])("refuses an unusable data rule before any request (%#)", async when => {
  await fixture("evals/complete.json", { ...complete, config: { check: "data_rules", rules: [{ name: "Rule", when }] } });
  await expect(apply()).rejects.toThrow("evals/complete.json: config.rules.0.when");
  expect(packets).toEqual([]);
});

test("creates data rules over a reply and its request, and refuses a tool beside them", async () => {
  const body = { name: "Keeps the site back", kind: "code", config: { check: "data_rules", over: "run", rules: [
    { name: "Named the site", when: { where: { "params.member": { eq: false } }, says: { terms: ["params.sites"], in: ["reply"] } } },
  ] } };
  await fixture("evals/site.json", body);
  await apply();
  expect(results()).toEqual([{ file: "evals/site.json", status: "created" }]);
  expect(writes()[0]?.payload).toMatchObject(body);
  packets = [];
  await fixture("evals/site.json", { ...body, config: { ...body.config, tool: "show_entry" } });
  await expect(apply()).rejects.toThrow("evals/site.json: config.over");
  expect(packets).toEqual([]);
});

const row = (body: { name: string; kind: string; config: Record<string, unknown> }) =>
  ({ ...body, id: publicId("evl", evaluators.length), subject_kind: "harness", subject_slug: "support", sample_rate: 0, enabled: true, role: "gate" });
const checkFile = (...args: string[]) => main(["checks", "data", complete.name, join(folder, "entry.json"), ...args]);
const answers = (body: object) => {
  intercept = ({ url }) => url.pathname.endsWith("/check") ? Response.json({ version: "v1", ...body }) : undefined;
};

test("checks a JSON file with an eval's data rules and names each broken rule", async () => {
  evaluators.push(row(exact), row(complete));
  await fixture("entry.json", { entry: { title: "", sites: [] } });
  answers({ verdict: "fail", broken: [
    { rule: "Not filled in", at: ["entry.title"] },
    { rule: "Private site named", at: ["entry.sites.0.note"], terms: ["North ridge"], message: "Say the area only." },
  ], unread: ["Unknown nearby site: couldn't read near.\u001b[2J"] });
  await checkFile();
  expect(packets.at(-1)).toMatchObject({ method: "POST", payload: { data: { entry: { title: "", sites: [] } } } });
  expect(packets.at(-1)?.url.pathname).toBe(`/v1/evaluators/${evaluators[1]!.id}/check`);
  expect(stdout.join("")).toBe([
    "Fail.",
    "  Not filled in: entry.title",
    "  Private site named: entry.sites.0.note (North ridge). Say the area only.",
    "  Unknown nearby site: couldn't read near.\\u001b[2J",
    "",
  ].join("\n"));
  expect(process.exitCode).toBe(1);
});

test("exits 0 only for a pass, and prints the whole answer with --json", async () => {
  evaluators.push(row(complete));
  await fixture("entry.json", { entry: {} });
  answers({ verdict: "pass", broken: [], unread: [] });
  await checkFile();
  expect(stdout.join("")).toBe("Pass. Every rule holds.\n");
  expect(process.exitCode).toBeUndefined();
  stdout = [];
  answers({ verdict: "unsure", broken: [], unread: ["Too few sites: couldn't read entry.sites."] });
  await checkFile("--json");
  expect(JSON.parse(stdout.join(""))).toEqual({ version: "v1", verdict: "unsure", broken: [], unread: ["Too few sites: couldn't read entry.sites."] });
  expect(process.exitCode).toBe(1);
});

test("checks a file with the saved sign-in when no project key is set", async () => {
  vi.stubEnv("LITTLEDB_API_KEY", undefined);
  await login();
  evaluators.push(row(complete));
  await fixture("entry.json", { entry: {} });
  answers({ verdict: "pass", broken: [], unread: [] });
  await checkFile();
  expect(packets.at(-1)?.headers.get("authorization")).toBe(`Bearer ${terminalKey}`);
});

test("refuses a file or an eval it can't check with", async () => {
  evaluators.push(row({ ...exact, name: complete.name }));
  await expect(checkFile()).rejects.toThrow("could not read");
  await fixture("entry.json", "{");
  await expect(checkFile()).rejects.toThrow("invalid JSON");
  await fixture("entry.json", "[]");
  await expect(checkFile()).rejects.toThrow("expected a JSON object");
  expect(packets).toEqual([]);
  await fixture("entry.json", "{}");
  await expect(checkFile()).rejects.toThrow("Only a data_rules check can check data.");
  await expect(main(["checks", "data", "Other", join(folder, "entry.json")])).rejects.toThrow("No eval is named “Other”.");
  await expect(main(["checks", "data", "Other"])).rejects.toThrow("checks data <eval> <file.json>");
  expect(writes()).toEqual([]);
});

test("reports a changed rubric and a project-wide name owned by another subject", async () => {
  await fixture("evals/useful.json", judge);
  await fixture("cases/samples.jsonl", rows(1));
  await apply();
  evaluators[0]!.config.rubric = "A different rubric on the server.";
  datasets[0]!.subject_slug = "different-agent";
  stdout = [];
  packets = [];
  await apply();
  expect(results()).toEqual([
    { file: "evals/useful.json", status: "differs" },
    { file: "cases/samples.jsonl", status: "differs", reason: "other subject" },
  ]);
  expect(writes()).toEqual([]);
});

test("reports a refusal safely and resumes a partially applied dataset without duplicates", async () => {
  await fixture("evals/useful.json", judge);
  await fixture("cases/samples.jsonl", rows(25));
  intercept = packet => {
    if (packet.method !== "POST" || !packet.url.pathname.endsWith("/items")) return;
    const value = packet.payload as { items: Item[] };
    datasets[0]!.items.push({
      ...value.items[0]!, id: publicId("itm", 999), expected: null, archived: false,
      verification: "unverified", inputHash: digest, expectedHash: digest,
    });
    return Response.json({ error: { code: "invalid", message: "Do not expose fixture input" } }, { status: 422 });
  };
  await expect(apply()).rejects.toThrow(/samples\.jsonl \(lines 1–25\).*HTTP 422, invalid/);
  intercept = () => undefined;
  stdout = [];
  packets = [];
  await apply();
  expect(results()).toEqual([{ file: "evals/useful.json", status: "same" }, { file: "cases/samples.jsonl", status: "created" }]);
  expect(datasets[0]?.items).toHaveLength(25);
  expect(writes()).toHaveLength(1);
  expect(writes()[0]?.payload).toMatchObject({ items: expect.not.arrayContaining([expect.objectContaining({ metadata: { [caseId]: "case-0" } })]) });
});

test.each([
  [`{"id":"row","input":"synthetic","params":{"role":"fixture"}}`, /:1: params:.*not support/],
  [`{"id":"row","input":"synthetic","metadata":{"littledb.caseId":"fixture"}}`, /:1: metadata.littledb.caseId: reserved/],
  [`{"id":"row","input":"synthetic","metadata":{"littledb.params":"fixture"}}`, /:1: metadata.littledb.params: reserved/],
  [`{"id":"row","input":"synthetic","wrong":"fixture"}`, /:1: wrong: unknown/],
  [`{"id":"row","input":"synthetic","split":"fixture"}`, /:1: split: invalid/],
  [`{"id":"row"}`, /:1: input: invalid/],
  [`{"id":"row","input":`, /:1: JSON: invalid/],
  [`{"id":"row","input":"synthetic"}\n{"id":"row","input":"synthetic"}`, /:2: id: duplicate/],
])("validates every case before network access (%#)", async (line, error) => {
  await fixture("evals/useful.json", judge);
  await fixture("cases/samples.jsonl", line);
  await expect(apply()).rejects.toThrow(error);
  expect(packets).toEqual([]);
});

test("refuses unknown evaluator fields before any request", async () => {
  await fixture("evals/useful.json", { ...judge, config: { rubric, unknown: true } });
  await expect(apply()).rejects.toThrow(/evals\/useful.json: config.unknown: unknown field/);
  expect(packets).toEqual([]);
});

test("an empty dry run exits cleanly without login, key or requests", async () => {
  vi.stubEnv("LITTLEDB_API_KEY", undefined);
  await apply(["--dry-run"]);
  expect(JSON.parse(stdout.join(""))).toMatchObject({ results: [], message: "No check files found." });
  expect(packets).toEqual([]);
});

test("a saved terminal sign-in applies checks and can leave the answers for a person", async () => {
  vi.stubEnv("LITTLEDB_API_KEY", undefined);
  await login();
  await fixture("cases/samples.jsonl", rows(1));
  await apply(["--dry-run"]);
  expect(results()[0]).toMatchObject({ status: "skipped", reason: "dry run: would create" });
  expect(writes()).toEqual([]);
  await apply(["--no-approval"]);
  expect(writes().length).toBeGreaterThan(0);
  expect(packets.some(p => p.url.pathname.includes("approvals"))).toBe(false);
  expect(packets.every(p => p.headers.get("authorization") === `Bearer ${terminalKey}`)).toBe(true);
});

test("leaves expected answers unverified and prints a bounded approval command without a saved sign-in", async () => {
  await fixture("cases/samples.jsonl", rows(2, true));
  await apply();
  expect(datasets[0]?.items.every(row => row.verification === "unverified")).toBe(true);
  expect(stderr.join("")).toContain("datasets attest-expected --project starter --batch");
  expect(stderr.join("")).not.toContain('"pass":true');
  expect(writes().map(row => row.url.pathname)).toEqual(["/v1/datasets", `/v1/datasets/${datasets[0]!.id}/items`]);
});

test("splits human import requests by action size and distinct targets", async () => {
  await login();
  await fixture("cases/large.jsonl", rows(162, true));
  for (let index = 0; index < 10; index++) await fixture(`cases/test-${index}.jsonl`, rows(1, true));
  let printedFirst = false;
  intercept = packet => {
    if (packet.url.pathname === "/v1/approvals" && packets.filter(p => p.url.pathname === "/v1/approvals").length === 1) {
      printedFirst = stderr.join("").includes("172 unverified expected answer(s) need 3 browser approval request(s)");
    }
    return undefined;
  };
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const openings = Array.from({ length: 3 }, () => {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  });
  let opened = 0;
  vi.mocked(openBrowser).mockImplementation(() => { openings[opened++]!.resolve(); });
  const applying = apply();
  for (const opening of openings) {
    await Promise.race([opening.promise, applying]);
    await vi.advanceTimersByTimeAsync(5_000);
  }
  await applying;
  const approvals = writes().filter(row => row.url.pathname === "/v1/approvals");
  expect(printedFirst).toBe(true);
  expect(approvals).toHaveLength(3);
  expect(vi.mocked(openBrowser)).toHaveBeenCalledTimes(3);
  const requests = approvals.map(row => (row.payload as { requests: ApprovalAction[] }).requests);
  expect(requests.every(actions => actions.length <= 10 && new Set(actions.map(action => action.path)).size === actions.length)).toBe(true);
  expect(requests.flat().every(action => action.bodyJson.length <= 16_384 && JSON.parse(action.bodyJson).kind === "import")).toBe(true);
  expect(datasets.flatMap(dataset => dataset.items).every(item => item.verification === "attested_import")).toBe(true);
  expect(writes().some(row => row.url.pathname.endsWith("/expected/attest"))).toBe(false);
  stdout = [];
  packets = [];
  await apply();
  expect(writes()).toEqual([]);
});

test("defaults to the workflow subject and honors an explicit subject", async () => {
  await fixture("workflow.ts", "export default {};");
  await fixture("evals/useful.json", judge);
  await apply();
  expect(writes()[0]?.payload).toMatchObject({ subject: "workflow:support" });
  stdout = [];
  packets = [];
  await apply(["--subject", "harness:other"]);
  expect(results()[0]).toMatchObject({ status: "differs", reason: "other subject" });
  expect(writes()).toEqual([]);
});

test("never requests attestations in a different project with the same slug", async () => {
  await login();
  approveTarget = "prj_other";
  await fixture("cases/samples.jsonl", rows(1, true));
  await expect(apply()).rejects.toThrow(/different project/);
  expect(writes().some(row => row.url.pathname === "/v1/approvals")).toBe(false);
});

test("compiles an unsaved guardrail only when explicitly requested and warns before the request", async () => {
  await fixture("guardrails/keep.md", "Keep the greeting.");
  await apply();
  expect(writes()).toEqual([]);
  await apply(["--guardrails", "--dry-run"]);
  expect(writes()).toEqual([]);
  stdout = [];
  intercept = packet => {
    if (packet.url.pathname === "/v1/guardrails/compile") expect(stderr.join("")).toContain("reviewer model credit");
    return undefined;
  };
  await apply(["--guardrails"]);
  expect(writes().map(row => row.url.pathname)).toEqual(["/v1/guardrails/compile"]);
  expect(results()[0]).toMatchObject({ status: "skipped", draft: { text: "Keep the greeting.", checks: {} } });
});

test("deploy keeps evals, cases, guardrails and practice out of the bundle, manifest and source", async () => {
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", terminalKey);
  vi.stubEnv("LITTLEDB_PROJECT", projectSlug);
  execFileSync("git", ["init", "-q", root]);
  await fixture("agent.ts", "export default { config: {} };");
  await fixture("evals/useful.json", judge);
  await fixture("cases/samples.jsonl", '{"id":"fixture","input":"HELD_OUT_INPUT","expected":"HELD_OUT_ANSWER"}');
  await fixture("guardrails/keep.md", "Keep the secret wording.");
  await fixture("practice/example.jsonl", "PRIVATE_PRACTICE");
  await main(["deploy", folder, "--branch", "dev"]);
  expect(stdout.join("")).toContain("littledb checks apply");
  const deployment = writes().find(row => row.url.pathname.endsWith("/deployments"));
  expect(deployment?.payload).toMatchObject({ manifest: { files: { "agent.ts": expect.any(String) },
    source: [expect.objectContaining({ path: "agent.ts" })] } });
  expect(JSON.stringify(deployment?.payload)).not.toMatch(/evals\/|cases\/|guardrails\/|practice\/|HELD_OUT|PRIVATE_PRACTICE/);
  expect(writes().filter(row => row.url.pathname.endsWith("/deployments/source"))).toHaveLength(1);
  expect(writes().some(row => row.url.pathname === "/v1/evaluators")).toBe(false);
  packets = [];
  await main(["deploy", folder, "--branch", "dev", "--checks"]);
  expect(writes().map(row => row.url.pathname)).toEqual([
    "/v1/agents/support/deployments/source", "/v1/agents/support/deployments", "/v1/evaluators",
    "/v1/datasets", `/v1/datasets/${datasets[0]!.id}/items`,
  ]);
});

test("refuses deploy if the agent imports a check file", async () => {
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", terminalKey);
  vi.stubEnv("LITTLEDB_PROJECT", projectSlug);
  await fixture("cases/secret.json", { content: "HELD_OUT_ANSWER" });
  await fixture("agent.ts", 'import secret from "./cases/secret.json"; export default { config: {}, secret };');
  await expect(main(["deploy", folder, "--branch", "dev"])).rejects.toThrow(/imports files from cases\//);
  expect(packets).toEqual([]);
});
