import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";

const entry = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const exec = promisify(execFile);
const slug = "summarize.sample";
const path = `/v1/workflows/${slug}`;
const managementKey = "ldbm_synthetic_workflow_fixture";
const projectKey = "ldb_synthetic_workflow_fixture";
const content = {
  goal: "Summarize a synthetic note.",
  input: true,
  output: {
    type: "object",
    properties: { summary: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
    required: ["summary"],
    additionalProperties: false,
  },
  layout: { output: { "": ["tags", "summary"] } },
  models: { default: "synthetic/model" },
  tools: [],
  limits: { maxUsd: 0.1, maxSteps: 3 },
};
const version = { slug, versionId: "ver_draft", runAddress: `${path}/runs` };
const draft = { ...version, subjectId: "sub_fixture", content };
const live = { format: 1, slug, source: "hosted", versionId: "ver_live", input: content.input, output: content.output };
type Request = {
  method: string;
  path: string;
  body: unknown;
  key: string | undefined;
  project: string | string[] | undefined;
};
type Reply = { body?: unknown; status?: number; redirect?: string; text?: string };

let home: string;
let url: string;
let server: Server;
let requests: Request[];
let respond: (request: Request) => Reply;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "littledb-workflows-cli-"));
  requests = [];
  respond = () => ({ status: 500, body: { error: { message: "Unexpected request in workflow fixture" } } });
  server = createServer(async (req, res) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const request = {
      method: req.method!,
      path: req.url!,
      body: bytes.length ? JSON.parse(bytes.toString("utf8")) as unknown : undefined,
      key: req.headers.authorization,
      project: req.headers["x-littledb-project"],
    };
    requests.push(request);
    const reply = respond(request);
    res.statusCode = reply.status ?? 200;
    if (reply.redirect !== undefined) res.setHeader("location", reply.redirect);
    res.setHeader("content-type", reply.text === undefined ? "application/json" : "text/plain");
    res.end(reply.text ?? JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await rm(home, { recursive: true, force: true });
});

function cli(args: string[], env: NodeJS.ProcessEnv = { LITTLEDB_MANAGEMENT_KEY: managementKey, LITTLEDB_PROJECT: "sample-project" }) {
  return exec(process.execPath, [entry, ...args], {
    cwd: home,
    env: { HOME: home, LITTLEDB_URL: url, ...env },
    timeout: 10_000,
  });
}

function workflow(args: string[], env?: NodeJS.ProcessEnv) {
  return cli(["workflows", ...args], env);
}

async function jsonFile(name: string, value: unknown) {
  await writeFile(join(home, name), JSON.stringify(value), "utf8");
}

function expected(method: string, path: string, body?: unknown): Request {
  return { method, path, body, key: `Bearer ${managementKey}`, project: "sample-project" };
}

test("compiled help covers the hosted workflow commands without making requests", async () => {
  for (const args of [["--help"], ["workflows", "--help"]]) {
    const { stdout } = await cli(args, {});
    for (const action of ["create", "draft", "edit", "try", "publish"]) {
      expect(stdout).toContain(`workflows ${action} <slug>`);
    }
  }
  expect((await workflow(["try", "--help"], {})).stdout).toContain("--input <json|@file>");
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("creates a draft using the owner's JSON and reports the draft id and run address", async () => {
  respond = () => ({ status: 201, body: draft });
  await jsonFile("content.json", content);
  const { stdout, stderr } = await workflow(["create", slug, "--file", "content.json", "--name", "Summarize a note"]);
  expect(stdout).toContain(`Created draft for ${slug} (ver_draft)`);
  expect(stdout).toContain(version.runAddress);
  expect(stderr).toBe("");
  expect(requests).toEqual([expected("POST", "/v1/workflows", { slug, name: "Summarize a note", content })]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("reads a draft as returned or summarizes its shapes and kept plan", async () => {
  const withPlan = { ...draft, content: { ...content, plan: { lwir: { steps: [{ id: "x" }, { id: "y" }] } } } };
  respond = () => ({ body: withPlan });
  const { stdout } = await workflow(["draft", slug]);
  expect(stdout).toContain("ver_draft");
  expect(stdout).toContain("Goal: Summarize a synthetic note.");
  expect(stdout).toContain("Input: anything");
  expect(stdout).toContain('Output: object with "tags" (optional): list (items: text), "summary" (required): text');
  expect(stdout).toContain("Plan: 2 steps");
  expect(JSON.parse((await workflow(["draft", slug, "--json"])).stdout)).toEqual(withPlan);
  expect(requests).toEqual([expected("GET", `${path}/draft`), expected("GET", `${path}/draft`)]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("shapes summarizes an agent's heads and changes and preserves the workflow response in JSON", async () => {
  const now = Date.parse("2026-01-02T03:04:05Z");
  const hash = `sha256:${"a".repeat(64)}`;
  const olderHash = `sha256:${"b".repeat(64)}`;
  const response = {
    heads: [{ key: "reply", side: "output", hash, seenAt: now, managed: true, schema: { "$defs": {}, type: "object" } }],
    revisions: [{ key: "reply", side: "output", hash: olderHash, firstSeenAt: now - 1000, firstSource: "resolve" }],
    changes: [{
      id: "fixture_change", key: "reply", side: "output", kind: "breaking", before: olderHash, after: hash,
      differences: [{ path: "/properties/name", change: "removed" }, { path: "", change: "type_changed" }],
      at: now, production: true,
      impact: { affectedTests: [{ datasetId: "fixture_data", itemId: "fixture_item" }], affectedEvals: [] },
    }],
    cursor: "fixture_cursor",
    extra: { kept: true },
  };
  respond = () => ({ body: response });
  const human = await cli(["shapes", "support"]);
  expect(human.stdout).toBe([
    "Current shapes",
    '  "reply" output sha256:aaaaaaaaaaaa since 2026-01-02T03:04:05.000Z',
    "Changes",
    '  2026-01-02T03:04:05.000Z breaking "reply" output',
    '    "/properties/name": removed',
    "    (root): type changed",
    "    Affected tests: 1, affected evals: 0",
    "",
  ].join("\n"));
  expect(human.stderr).toBe("");
  const json = await cli(["shapes", `workflow:${slug}`, "--json"]);
  expect(JSON.parse(json.stdout)).toEqual(response);
  expect(json.stderr).toBe("");
  expect(requests).toEqual([
    expected("GET", "/v1/subjects/support/output-shapes"),
    expected("GET", `/v1/subjects/workflow%3A${slug}/output-shapes`),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("shapes uses a project key's own scope and handles empty or missing history", async () => {
  const env = { LITTLEDB_API_KEY: projectKey };
  respond = () => ({ body: { heads: [], revisions: [], changes: [] } });
  expect((await cli(["shapes", "support"], env)).stdout).toBe("No current shapes.\nNo shape changes.\n");
  respond = () => ({ status: 404, body: { error: { message: "Harness or workflow not found" } } });
  await expect(cli(["shapes", "unknown", "--json"], env)).rejects.toMatchObject({
    stdout: "", stderr: expect.stringContaining("LittleDB 404: Harness or workflow not found"),
  });
  await expect(cli(["shapes", "support", "--project", "other-project"], env))
    .rejects.toThrow("A project API key selects its own project.");
  expect(requests).toEqual(["support", "unknown"].map(ref => ({
    ...expected("GET", `/v1/subjects/${ref}/output-shapes`), key: `Bearer ${projectKey}`, project: undefined,
  })));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("shapes help and invalid arguments stay offline", async () => {
  for (const args of [["--help"], ["shapes", "--help"]]) {
    expect((await cli(args, {})).stdout).toContain("shapes <agent|workflow:slug>");
  }
  await expect(cli(["shapes"], {})).rejects.toThrow("shapes <agent|workflow:slug>");
  await expect(cli(["shapes", "support", "--json=false"], {})).rejects.toThrow("--json takes no value.");
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("compares both shapes with the live release and edits only the selected draft", async () => {
  const edited = {
    ...content,
    input: { description: "A synthetic note." },
    output: { ...content.output, required: ["summary", "tags"] },
  };
  respond = ({ path: requestPath, method }) => requestPath === `${path}/pull`
    ? { body: { ...live, input: {} } }
    : { body: method === "GET" ? draft : { ...draft, versionId: "ver_edited", content: edited } };
  await jsonFile("content.json", edited);
  const { stdout, stderr } = await workflow(["edit", slug, "--file=content.json"]);
  expect(stderr).toContain("Live input comparison: compatible");
  expect(stderr).toContain("/input/description: description changed");
  expect(stderr).toContain("Live output comparison: breaking");
  expect(stderr).toContain("/output/properties/tags: required changed");
  expect(stdout).toContain("ver_edited");
  expect(requests).toEqual([
    expected("GET", `${path}/draft`),
    expected("GET", `${path}/pull`),
    expected("PUT", `${path}/draft`, { versionId: "ver_draft", content: edited }),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("allows an explicitly versioned edit of an unpublished workflow", async () => {
  respond = ({ method }) => method === "GET"
    ? { status: 404, body: { error: { code: "not_found", message: "Released workflow version not found" } } }
    : { body: draft };
  await jsonFile("content.json", content);
  const { stderr } = await workflow(["edit", slug, "--file", "content.json", "--version", "ver_requested"]);
  expect(stderr).toBe("");
  expect(requests).toEqual([
    expected("GET", `${path}/pull`),
    expected("PUT", `${path}/draft`, { versionId: "ver_requested", content }),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("stops an edit when the live lookup fails for another reason", async () => {
  respond = () => ({ status: 403, body: { error: { code: "forbidden", message: 'This needs the "read" permission.' } } });
  await jsonFile("content.json", content);
  await expect(workflow(["edit", slug, "--file", "content.json", "--version", "ver_requested"]))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('This needs the "read" permission.') });
  expect(requests).toEqual([expected("GET", `${path}/pull`)]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("tries a draft with inline JSON or a file and prints the runtime reply", async () => {
  const run = { runId: "run_fixture", status: "completed", output: { summary: "A short note." } };
  respond = ({ method }) => ({ body: method === "GET" ? draft : run });
  await jsonFile("input.json", { note: "Synthetic sample" });
  expect(JSON.parse((await workflow(["try", slug, "--input", "false"])).stdout)).toEqual(run);
  expect(JSON.parse((await workflow(["try", slug, "--input", "@input.json", "--version", "ver_requested"])).stdout)).toEqual(run);
  expect(requests).toEqual([
    expected("GET", `${path}/draft`),
    expected("POST", `${path}/try`, { versionId: "ver_draft", input: false }),
    expected("POST", `${path}/try`, { versionId: "ver_requested", input: { note: "Synthetic sample" } }),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("waits after a 202, using the pinned draft and an encoded run ID", async () => {
  const runId = "run_fixture/part?query#fragment";
  const versionId = "ver_draft&other=1";
  const readPath = `${path}/try/run_fixture%2Fpart%3Fquery%23fragment?versionId=ver_draft%26other%3D1`;
  const result = { runId, versionId, status: "completed", output: { summary: "A short note." } };
  let reads = 0;
  respond = ({ method, path: current }) => {
    if (current === `${path}/draft`) return { body: { ...draft, versionId } };
    if (method === "POST") {
      return { status: 202, body: { runId, planningRunId: "run_plan_fixture" }, redirect: `${url}/unexpected` };
    }
    return { body: ++reads === 1 ? { runId, versionId, status: "waiting" } : result };
  };
  const { stdout, stderr } = await workflow(["try", slug, "--input", "false"]);
  expect(JSON.parse(stdout)).toEqual(result);
  expect(stderr.trim()).toBe(`Run ${runId} started; waiting for it to finish.`);
  expect(requests).toEqual([
    expected("GET", `${path}/draft`),
    expected("POST", `${path}/try`, { versionId, input: false }),
    expected("GET", readPath),
    expected("GET", readPath),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each(["failed", "cancelled"])("prints a %s run as final JSON and exits nonzero", async (status) => {
  const runId = "run_fixture";
  const versionId = "ver_requested";
  const result = { runId, versionId, status, ...(status === "failed" ? {
    error: { code: "synthetic_error", message: "Synthetic workflow failure." },
  } : {}) };
  respond = ({ method }) => method === "POST"
    ? { status: status === "failed" ? 202 : 200, body: { runId, status: "running" } }
    : { body: result };
  const error = await workflow(["try", slug, "--input", "null", "--version", versionId]).catch((error: unknown) => error);
  expect(error).toMatchObject({
    code: 1,
    stdout: `${JSON.stringify(result, null, 2)}\n`,
    stderr: expect.stringContaining(`Workflow run ${status}.`),
  });
  expect(requests).toEqual([
    expected("POST", `${path}/try`, { versionId, input: null }),
    expected("GET", `${path}/try/${runId}?versionId=${versionId}`),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([undefined, "", "..", "\uD800"])("rejects an invalid or absent run ID (%j)", async (runId) => {
  respond = () => ({ status: 202, body: { runId, status: "running" } });
  await expect(workflow(["try", slug, "--input", "null", "--version", "ver_requested"])).rejects.toMatchObject({
    code: 1,
    stdout: "",
    stderr: expect.stringContaining("LittleDB returned a missing or invalid workflow run ID."),
  });
  expect(requests).toEqual([expected("POST", `${path}/try`, { versionId: "ver_requested", input: null })]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("refuses a redirect from the run-read endpoint", async () => {
  respond = ({ method }) => method === "POST"
    ? { status: 202, body: { runId: "run_fixture" } }
    : { status: 307, redirect: `${url}/unexpected` };
  await expect(workflow(["try", slug, "--input", "null", "--version", "ver_requested"]))
    .rejects.toMatchObject({ code: 1, stdout: "" });
  expect(requests).toEqual([
    expected("POST", `${path}/try`, { versionId: "ver_requested", input: null }),
    expected("GET", `${path}/try/run_fixture?versionId=ver_requested`),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("Ctrl-C stops waiting without sending a cancellation request", async () => {
  const execution = workflow(["try", slug, "--input", "null", "--version", "ver_requested"]);
  const response = { runId: "run_fixture", status: "waiting" };
  respond = ({ method }) => {
    if (method === "GET") execution.child.kill("SIGINT");
    return { status: method === "POST" ? 202 : 200, body: response };
  };
  await expect(execution).rejects.toMatchObject({
    signal: "SIGINT",
    stdout: "",
    stderr: expect.stringContaining("Run run_fixture started; waiting for it to finish."),
  });
  expect(requests).toEqual([
    expected("POST", `${path}/try`, { versionId: "ver_requested", input: null }),
    expected("GET", `${path}/try/run_fixture?versionId=ver_requested`),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("reports that the workflow runtime is unavailable on 503", async () => {
  respond = () => ({ status: 503, text: "Synthetic upstream service unavailable" });
  await expect(workflow(["try", slug, "--input", "null", "--version", "ver_draft"]))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("The workflow runtime isn't on this LittleDB yet.") });
  expect(requests).toEqual([expected("POST", `${path}/try`, { versionId: "ver_draft", input: null })]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("publishes only when requested and uses the current draft unless the version is explicit", async () => {
  respond = ({ method }) => ({ body: method === "GET" ? draft : version });
  const { stdout } = await workflow(["publish", slug]);
  expect(stdout).toContain(`Published ${slug} (ver_draft).`);
  expect(stdout).toContain(version.runAddress);
  await workflow(["publish", slug, "--version", "ver_explicit"]);
  expect(requests).toEqual([
    expected("GET", `${path}/draft`),
    expected("POST", `${path}/publish`, { versionId: "ver_draft" }),
    expected("POST", `${path}/publish`, { versionId: "ver_explicit" }),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("reports concurrent draft changes without retrying the edit", async () => {
  respond = ({ path: requestPath, method }) => {
    if (requestPath === `${path}/pull`) return { body: live };
    if (method === "GET") return { body: draft };
    return { status: 409, body: { error: { code: "conflict", message: "The workflow draft changed. Read it again before retrying." } } };
  };
  await jsonFile("content.json", content);
  const error = await workflow(["edit", slug, "--file", "content.json"]).catch((error: unknown) => error);
  expect(error).toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining(`workflows draft ${slug} to review the current draft.`),
  });
  expect(error).toMatchObject({ stderr: expect.stringContaining("Live output comparison: same") });
  expect(requests).toEqual([
    expected("GET", `${path}/draft`),
    expected("GET", `${path}/pull`),
    expected("PUT", `${path}/draft`, { versionId: "ver_draft", content }),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("reports server field errors and keeps publish eligibility on the server", async () => {
  respond = ({ path: requestPath }) => requestPath === "/v1/workflows"
    ? { status: 400, body: { error: { code: "invalid", message: "Invalid workflow content.", details: [
      { path: "/models/default", message: "Expected non-empty text." },
    ] } } }
    : { status: 409, body: { error: { code: "conflict", message: "The workflow has no kept plan." } } };
  const invalid = { ...content, models: { default: "" } };
  await jsonFile("invalid.json", invalid);
  await expect(workflow(["create", slug, "--file", "invalid.json"]))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("/models/default: Expected non-empty text.") });
  await expect(workflow(["publish", slug, "--version", "ver_draft"]))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("The workflow has no kept plan.") });
  expect(requests).toEqual([
    expected("POST", "/v1/workflows", { slug, name: slug, content: invalid }),
    expected("POST", `${path}/publish`, { versionId: "ver_draft" }),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

// Seven sequential CLI launches need extra startup time on shared CI runners.
test("rejects a client-authored plan and missing or malformed options before making requests", async () => {
  await jsonFile("plan.json", { ...content, plan: null });
  for (const action of ["create", "edit"]) {
    await expect(workflow([action, slug, "--file", "plan.json"]))
      .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Remove /plan") });
  }
  for (const [args, message] of [
    [["try", slug, "--input", "oops"], "--input needs valid JSON."],
    [["try", slug, "--input"], "--input needs a value."],
    [["publish", slug, "--version"], "--version needs a value."],
    [["publish", ".."], "Invalid workflow slug."],
    [["draft", slug, "--file", "plan.json"], "Unknown flag --file."],
  ] as const) {
    await expect(workflow([...args])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(message) });
  }
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("uses the project key's own project and preserves the write-scope denial", async () => {
  respond = () => ({ status: 403, body: { error: { code: "forbidden", message: 'This needs the "write" permission.' } } });
  const env = { LITTLEDB_API_KEY: projectKey };
  await expect(workflow(["draft", slug, "--project", "other"], env))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("A project API key selects its own project.") });
  await expect(workflow(["draft", slug], env))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('This needs the "write" permission.') });
  expect(requests).toEqual([{
    ...expected("GET", `${path}/draft`), key: `Bearer ${projectKey}`, project: undefined,
  }]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("keeps the saved management key origin-bound and refuses redirects", async () => {
  const config = join(home, ".config", "littledb");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.json"), JSON.stringify({
    url: "http://127.0.0.1:1", key: managementKey, project: { slug: "sample-project" },
  }));
  await expect(workflow(["draft", slug], {}))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("You are signed in to http://127.0.0.1:1") });
  expect(requests).toEqual([]);

  respond = () => ({ status: 307, redirect: `${url}/unexpected` });
  await expect(workflow(["publish", slug, "--version", "ver_draft"])).rejects.toMatchObject({ code: 1 });
  expect(requests).toEqual([expected("POST", `${path}/publish`, { versionId: "ver_draft" })]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each(["approve", "reject"] as const)("submits an exact %s and distinguishes a replay", async action => {
  const runId = "run_fixture";
  const approvalId = "apr_" + "a".repeat(64);
  const decisionPath = `${path}/runs/${runId}/${action}`;
  respond = () => ({ body: { runId, approval: { id: approvalId, status: action === "approve" ? "approved" : "rejected" }, replayed: requests.length > 1 } });
  const args = [action, slug, runId, "--approval-id", approvalId, "--note", "Fixture reviewed"];
  const env = { LITTLEDB_MANAGEMENT_KEY: managementKey, LITTLEDB_API_KEY: projectKey };
  expect((await workflow(args, env)).stdout).toContain(action === "approve" ? ": approved." : ": rejected.");
  expect((await workflow(args, env)).stdout).toContain(action === "approve" ? ": already approved." : ": already rejected.");
  expect(requests).toEqual(Array.from({ length: 2 }, () => ({
    method: "POST", path: decisionPath, body: { approvalId, note: "Fixture reviewed" }, key: `Bearer ${projectKey}`, project: undefined,
  })));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("requires a pinned approval for scripts and keeps management keys off decision routes", async () => {
  const approvalId = "apr_" + "a".repeat(64);
  await expect(workflow(["reject", slug, "run_fixture"], { LITTLEDB_API_KEY: projectKey })).rejects.toMatchObject({
    stderr: expect.stringContaining("Pass --approval-id"),
  });
  await expect(workflow(["approve", slug, "run_fixture", "--approval-id", approvalId])).rejects.toMatchObject({
    stderr: expect.stringContaining("require a project API key"),
  });
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("reports stale approval conflicts without selecting another approval", async () => {
  const approvalId = "apr_" + "b".repeat(64);
  respond = () => ({ status: 409, body: { error: { code: "approval_stale", message: "This approval is no longer pending." } } });
  await expect(workflow(["approve", slug, "run_fixture", "--approval-id", approvalId], { LITTLEDB_API_KEY: projectKey }))
    .rejects.toMatchObject({ stderr: expect.stringContaining("409: This approval is no longer pending.") });
  expect(requests).toHaveLength(1);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("prints a pinned follow-up command and exits successfully at a Try approval without a terminal", async () => {
  const approval = { id: "apr_" + "a".repeat(64), status: "pending", stepPath: "review",
    message: "Synthetic review", show: { draft: "Synthetic approval content" } };
  const runId = "run_test_approval";
  const view = { runId, versionId: draft.versionId, status: "waiting", approval };
  respond = ({ method }) => method === "POST" ? { status: 202, body: { runId } } : { body: view };
  const { stdout, stderr } = await workflow(["try", slug, "--input", "false", "--version", draft.versionId]);
  expect(stderr.split("\n")).toContain(
    `littledb workflows approve ${slug} ${runId} --version ${draft.versionId} --approval-id ${approval.id}`,
  );
  expect(JSON.parse(stdout)).toEqual({ ...view, approval: { id: approval.id, status: "pending", stepPath: "review" } });
  expect(stderr + stdout).not.toContain("Synthetic approval content");
  expect(requests).toEqual([
    expected("POST", `${path}/try`, { versionId: draft.versionId, input: false }),
    expected("GET", `${path}/try/${runId}?versionId=${draft.versionId}`),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each(["approve", "reject"] as const)("uses the exact draft on a versioned Try %s", async action => {
  const runId = "run_test_approval";
  const approvalId = "apr_" + "a".repeat(64);
  respond = () => ({ body: { runId, replayed: false, approval: { id: approvalId, status: action === "approve" ? "approved" : "rejected" } } });
  const result = await workflow([action, slug, runId, "--version", draft.versionId, "--approval-id", approvalId, "--note", "Reviewed"]);
  expect(result.stdout).toContain(action === "approve" ? ": approved." : ": rejected.");
  expect(requests).toEqual([
    expected("POST", `${path}/try/${runId}/${action}?versionId=${draft.versionId}`, { approvalId, note: "Reviewed" }),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("reports a timed wait once across repeated polls", async () => {
  const runId = "run_timed";
  const until = "2030-01-02T00:00:00.000Z";
  const complete = { runId, versionId: draft.versionId, status: "completed", output: {} };
  let reads = 0;
  respond = ({ method }) => method === "POST" ? { status: 202, body: { runId } }
    : { body: ++reads <= 2 ? { ...complete, status: "waiting", wait: { kind: "time", until } } : complete };
  const result = await workflow(["try", slug, "--input", "false", "--version", draft.versionId]);
  expect(result.stderr.split("\n").filter(line => line.includes("Waiting until"))).toEqual([`Waiting until ${until}`]);
  expect(JSON.parse(result.stdout)).toEqual(complete);
  expect(reads).toBe(3);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
