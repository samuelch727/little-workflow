import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";
import * as approvals from "./approvals.js";
import { openBrowser } from "./auth.js";
import { main } from "./main.js";
import { formatCliError } from "./network.js";

vi.mock("./auth.js", async (original) => ({
  ...await original<typeof import("./auth.js")>(), openBrowser: vi.fn(),
}));

const origin = "https://little.example";
const key = "ldbm_synthetic_signin";
const project = "sample";
const organization = "sample-org";
const proposal = "prp_" + "1".repeat(26);
const evaluator = "evl_" + "2".repeat(26);
const id = "apr_" + "ab".repeat(48);
const url = `${origin}/approve/${id}`;
const create = `${origin}/v1/approvals`;
const poll = `${create}/${id}`;
const proposalPath = `/v1/proposals/${proposal}/approve`;
const labelPath = `/v1/evaluators/${evaluator}/labels`;
const guardrail = "grd_" + "3".repeat(26);
const guardrailPath = `/v1/guardrails/${guardrail}`;
const managementKey = "mkey_" + "4".repeat(26);
const revocationPath = `/v1/org/management-keys/${managementKey}/revoke`;
const catalogEvent = { kind: "added", provider: "anthropic", model: "sample", modelId: "sample-1", catalogRevision: "r1",
  facts: { provider: "anthropic", id: "sample-1", model: "sample", toolCall: true }, price: { input: 1, output: 2 } };
const catalogEventId = "mce_" + "8".repeat(26);
const watchDetails = { model: "deepseek:sample", project: "Sample", release: "r1", bundle: null, target: "f".repeat(64), enrolled: true, ready: true,
  canStage: true, payer: { id: "conn_1", version: 1, label: "Team key", scope: "project", terms: "f".repeat(64), price: { input: 0.14, output: 0.28 }, maxUsd: 0.05 },
  events: [{ id: catalogEventId, model: "sample", kind: "added", traceId: null }] };
const modelWatchActions = [
  { args: ["model-watch", "request-details"], path: "/v1/model-watch/details", body: {},
    receipt: { change: "modelWatchDetails", details: watchDetails } },
  { args: ["model-watch", "request-import", JSON.stringify(catalogEvent)], path: "/v1/model-watch/events", body: catalogEvent,
    receipt: { change: "modelWatchRetain", event: catalogEventId } },
  { args: ["model-watch", "request-reassess", catalogEventId, "mce_" + "9".repeat(26)], path: "/v1/model-watch/reassess",
    body: { eventIds: [catalogEventId, "mce_" + "9".repeat(26)] }, receipt: { change: "modelWatchReassess", queued: false } },
];
const projectActions = [
  { args: ["guardrails", "request-edit", guardrail, '{"status":"watch"}'],
    method: "PATCH", path: guardrailPath, body: { status: "watch" }, kind: "guardrailEdit" },
  { args: ["guardrails", "request-remove", guardrail],
    method: "DELETE", path: guardrailPath, body: {}, kind: "guardrailRemove" },
  { args: ["settings", "request-outcomes", '{"fixture":{"type":"success","matureAfterHours":24,"missing":"zero"}}'],
    method: "PATCH", path: "/v1/settings", body: { outcomes: { fixture: { type: "success", matureAfterHours: 24, missing: "zero" } } },
    kind: "outcomeDefinitions" },
  { args: ["settings", "request-reviewer-format-3", "on"],
    method: "PATCH", path: "/v1/settings", body: { reviewerCodeFormat3: true }, kind: "reviewerFormat3" },
  { args: ["keys", "request-revoke", managementKey],
    method: "POST", path: revocationPath, body: {}, kind: "managementKeyRevoke" },
];
const rollout = "/v1/subjects/harness%3Asupport/reviewer-code-rollout";
const settings = origin + "/v1/subjects/harness%3Asupport/code-editing";
const deploymentBundleHash = "f".repeat(64);
const dataset = "dst_" + "3".repeat(26);
const datasetItem = "itm_" + "4".repeat(26);
const obligation = "obl_" + "5".repeat(26);
const dutyTarget = "obt_" + "6".repeat(26);
const memoryChange = "mchg_" + "7".repeat(26);
const memoryPath = `/v1/memory/changes/${memoryChange}/decide`;
const datasetAttestation = { kind: "reviewed", items: [{ id: datasetItem, inputHash: deploymentBundleHash, expectedHash: deploymentBundleHash }] };
const specAttestation = { evaluatorVersion: "v1", specId: "synthetic", specHash: "v1", inputSetHash: deploymentBundleHash };
const historicalLabel = { verdict: "pass", historicalHash: deploymentBundleHash, note: "Synthetic statement" };
const score = { name: "quality", value: 1 };
const humanJudgments = [
  { args: ["proposals", "allow", proposal, '{"note":"Review"}'], path: proposalPath.replace(/approve$/, "allow"), body: { note: "Review" } },
  { args: ["labels", "example", evaluator, "synthetic"], path: `/v1/evaluators/${evaluator}/examples`, body: { traceId: "synthetic" } },
  { args: ["obligations", "label", obligation, dutyTarget, JSON.stringify(historicalLabel)],
    path: `/v1/obligations/${obligation}/targets/${dutyTarget}/label`, body: historicalLabel },
  { args: ["datasets", "attest-expected", dataset, JSON.stringify(datasetAttestation)],
    path: `/v1/datasets/${dataset}/expected/attest`, body: datasetAttestation },
  { args: ["evaluators", "attest-spec", evaluator, JSON.stringify(specAttestation)],
    path: `/v1/evaluators/${evaluator}/spec/attest`, body: specAttestation },
  { args: ["holdout", "update", '{"action":"share","share":0.03}'], path: "/v1/holdout", method: "PUT", body: { action: "share", share: 0.03 } },
  { args: ["traces", "add-score", "synthetic", JSON.stringify(score)], path: "/v1/traces/synthetic/scores", body: score },
  { args: ["memory", "decide", memoryChange, "reject", "--env", "fixture-branch"],
    path: memoryPath + "?env=fixture-branch", body: { action: "reject" } },
];
const deployment = {
  eligible: true, canChange: false, canWiden: false, automatic: { available: true, deploymentBundleHash },
  options: { tools: [{ name: "lookup", callable: true }, { name: "save", callable: false }, { name: "list", callable: true }] },
};
const automatic = ["agents", "code-editing", "support", "--mode", "automatic"];
const rolloutVersion = "ver_" + "1".repeat(26);
const rolloutId = "rollout_" + "2".repeat(26);
const rolloutCommand = ["agents", "reviewer-code-rollout", "support"];
const format3Trial = ["trial-format3", rolloutVersion, "--share", "0.25"];
const rolloutRequests = [
  { args: ["shadow", rolloutVersion, "--deployment-bundle-hash", deploymentBundleHash],
    operation: { action: "shadow", versionId: rolloutVersion, deploymentBundleHash } },
  { args: ["trial", rolloutId, rolloutVersion, "--share", "0.25"],
    operation: { action: "trial", rolloutId, versionId: rolloutVersion, share: 0.25 } },
  { args: format3Trial, operation: { action: "trial-format3", versionId: rolloutVersion, share: 0.25 } },
  { args: ["stop", rolloutId], operation: { action: "stop", rolloutId } },
];
const approve = ["proposals", "approve", proposal];
const check = ["approvals", "status", id];
const fetchMock = vi.fn<typeof fetch>();
let home: string;
let output: string;
const save = (overrides = {}) => writeFile(join(home, ".config/littledb/config.json"),
  JSON.stringify({ url: origin, key, project: { slug: project }, organization: { slug: organization },
    scopes: ["read", "deploy"], agentsUrl: "https://other.example", ...overrides }));
const started = (overrides = {}) => Response.json({
  url, id, expiresAt: new Date(Date.now() + 600_000).toISOString(), interval: 5, ...overrides,
}, { status: 201 });
const calls = () => fetchMock.mock.calls.map(([target, init]) => [init?.method, String(target)]);
const envelope = (index = 0) => JSON.parse(String(fetchMock.mock.calls[index]?.[1]?.body));
const digest = (body: string) => createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex");

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "cli-approvals-"));
  vi.stubEnv("HOME", home);
  for (const name of ["LITTLEDB_URL", "LITTLEDB_PROJECT", "npm_command"]) vi.stubEnv(name, undefined);
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", "ignored-session");
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_ignored");
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_ignored");
  await mkdir(join(home, ".config/littledb"), { recursive: true });
  await save();
  fetchMock.mockReset().mockRejectedValue(new Error("Unexpected request"));
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(openBrowser).mockReset();
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += String(chunk); return true; });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

const lockPath = "agent/settings.json#model";
const lock = (files: string[], rest = {}) => ({ id: guardrail, subject: "harness:support", status: "active",
  checks: { protect: { texts: [], paths: [], files } }, ...rest });
const unlock = async (guardrails: unknown[], args = ["--subject", "harness:support"]) => {
  fetchMock.mockReset().mockResolvedValueOnce(Response.json({ guardrails })).mockResolvedValueOnce(started());
  await main(["guardrails", "unlock", lockPath, ...args, "--no-wait"]);
  expect(calls()).toEqual([["GET", `${origin}/v1/guardrails?runs=false`], ["POST", create]]);
  return envelope(1).requests.map(({ method, path, bodyJson }: Record<"method" | "path" | "bodyJson", string>) => ({ method, path, body: JSON.parse(bodyJson) }));
};

test("unlock asks a person to remove the lock, or only its path when the rule holds more", async () => {
  expect(await unlock([lock([lockPath])])).toEqual([{ method: "DELETE", path: guardrailPath, body: {} }]);
  expect(await unlock([lock([lockPath, "agent/skills/"])])).toEqual([{ method: "PATCH", path: guardrailPath,
    body: { checks: { protect: { texts: [], paths: [], files: ["agent/skills/"] } } } }]);
  expect(await unlock([lock([lockPath], { checks: { protect: { texts: ["Hello"], files: [lockPath] }, limits: { maxCostUsd: 1 } } })]))
    .toEqual([{ method: "PATCH", path: guardrailPath, body: { checks: { limits: { maxCostUsd: 1 }, protect: { texts: ["Hello"] } } } }]);
  // A lock on the whole project goes only when no agent is named.
  expect(await unlock([lock([lockPath], { subject: null })], [])).toEqual([{ method: "DELETE", path: guardrailPath, body: {} }]);
});

test.each([
  ["nothing locked", [], "No lock on exactly"],
  ["only a folder above it", [lock(["agent/"])], "No lock on exactly"],
  ["a lock that is off", [lock([lockPath], { status: "off" })], "No lock on exactly"],
  ["a lock on the whole project", [lock([lockPath], { subject: null })], "every agent"],
])("unlock asks for nothing with %s", async (_name, guardrails, message) => {
  fetchMock.mockReset().mockResolvedValueOnce(Response.json({ guardrails }));
  await expect(main(["guardrails", "unlock", lockPath, "--subject", "harness:support"])).rejects.toThrow(message);
  expect(calls()).toEqual([["GET", `${origin}/v1/guardrails?runs=false`]]);
});

test("dispatches only exact approval subcommands and leaves proposal comments to their own handler", async () => {
  const dispatch = vi.spyOn(approvals, "runApprovalCommand");
  for (const args of [["proposals", "comments", proposal], ["proposals", "approve-all"], ["labels", "list"],
    ["approvals", "deny"], ["proposals approve"], ["labels"], ["approvals"]]) {
    await main([...args, "--help"]);
  }
  expect(dispatch).not.toHaveBeenCalled();
  for (const args of [approve, ["labels", "add"], check]) await main([...args, "--help"]);
  expect(dispatch.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([
    ["proposals", "approve"], ["labels", "add"], ["approvals", "status"],
  ]);
  expect(fetchMock).not.toHaveBeenCalled();
});

test("no-wait sends one compact proposal request with a reason, prints the link and ID and stops", async () => {
  fetchMock.mockResolvedValueOnce(started());
  const note = "Review α\n\"café\"";
  await main([...approve, "--note", note, "--reason", "Review together", "--no-wait"]);
  const bodyJson = JSON.stringify({ note });
  expect(calls()).toEqual([["POST", create]]);
  expect(envelope()).toEqual({ requests: [{ method: "POST", path: proposalPath, bodyJson,
    bodySha256: digest(bodyJson) }], reason: "Review together" });
  expect(output).toBe(`Approve this in your browser: ${url}\nApproval ID: ${id}\n`);
  expect(openBrowser).not.toHaveBeenCalled();
});

test.each(humanJudgments)("requests a human judgment at $path using the approval broker", async ({ args, path, body, method }) => {
  fetchMock.mockResolvedValueOnce(started());
  await main([...args, "--no-wait"]);
  const bodyJson = JSON.stringify(body);
  expect(calls()).toEqual([["POST", create]]);
  expect(envelope()).toEqual({ requests: [{ method: method ?? "POST", path, bodyJson, bodySha256: digest(bodyJson) }] });
  expect(openBrowser).not.toHaveBeenCalled();
});

test("batches distinct score targets, refuses excluded and malformed requests offline", async () => {
  fetchMock.mockResolvedValueOnce(started());
  const batch = [{ traceId: "first", ...score }, { traceId: "second", ...score }];
  await main(["traces", "add-score", "--batch", JSON.stringify(batch), "--no-wait"]);
  expect(envelope().requests.map(({ path }: { path: string }) => path)).toEqual(["/v1/traces/first/scores", "/v1/traces/second/scores"]);
  for (const args of [
    ["traces", "add-score", "--batch", JSON.stringify([batch[0], batch[0]])],
    ["traces", "add-score", "..", JSON.stringify(score)],
    ["traces", "add-score", "s", '{"name":"quality","value":1,"approval":{}}'],
    ["holdout", "update", '{"action":"refresh"}'],
    ["api", "--approve", "DELETE", "/v1/scores/scr_h_synthetic"],
    ["api", "--approve", "POST", "/v1/memory/changes/mch_synthetic/decide", '{"action":"reject"}'],
  ]) await expect(main(args)).rejects.toThrow();
  expect(calls()).toEqual([["POST", create]]);
});

test("the human-score command stops at the existing uncertain receipt", async () => {
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json({ status: "failed", uncertain: true,
    results: [{ index: 0, status: 503, json: { error: { code: "execution_uncertain" } } }],
  }));
  const { done } = await waiting(["traces", "add-score", "synthetic", JSON.stringify(score)]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toContain("Do not retry");
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
});

test("memory approvals require one explicit environment and carry only the requested decision", async () => {
  const decide = ["memory", "decide", memoryChange];
  const raw = ["api", "--approve", "POST"];
  for (const args of [
    [...decide, "approve"],
    [...decide, "not_for_layer", "--env", "production"],
    [...decide, "approve", "--env", "first&env=production"],
    [...decide, "approve", "--env", "production", "--note", "Synthetic text"],
    [...decide, "approve", "--env", "production", "--reason", "Synthetic text"],
    [...raw, memoryPath + "?env=production", '{"action":"approve","force":true}'],
    [...raw, memoryPath + "?env=production", '{"action":"approve","edits":[]}'],
    [...raw, memoryPath + "?env=production", '{"action":"approve"}', "--reason", "Synthetic text"],
    [...raw, memoryPath + "?env=production&env=other", '{"action":"approve"}'],
    ["api", "--approve", "DELETE", "/v1/scores/scr_h_synthetic"],
  ]) await expect(main(args)).rejects.toThrow();
  expect(calls()).toEqual([]);

  fetchMock.mockResolvedValueOnce(started());
  const path = memoryPath + "?env=production";
  const bodyJson = '{"action":"approve"}';
  await main([...raw, path, bodyJson, "--no-wait"]);
  expect(calls()).toEqual([["POST", create]]);
  expect(envelope()).toEqual({ requests: [{ method: "POST", path, bodyJson, bodySha256: digest(bodyJson) }] });
});

test("an uncertain memory result stops after the status read", async () => {
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json({ status: "failed", uncertain: true,
    results: [{ index: 0, status: 503, json: { error: { code: "execution_uncertain" } } }],
  }));
  const { done } = await waiting(["memory", "decide", memoryChange, "approve", "--env", "fixture-branch"]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toContain("Do not retry");
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
});

test("api --approve hashes literal compact UTF-8 bytes in caller key order and never posts to the action", async () => {
  fetchMock.mockResolvedValueOnce(started());
  const json = '{"version":"v1","verdict":"pass","note":"é 🧪","traceId":"t.1"}';
  await main(["api", "--approve", "POST", labelPath, json, "--no-wait"]);
  expect(calls()).toEqual([["POST", create]]);
  expect(envelope()).toEqual({ requests: [{ method: "POST", path: labelPath, bodyJson: json, bodySha256: digest(json) }] });
});

test.each(rolloutRequests)("rollout $operation.action queues only the exact approved request", async ({ args, operation }) => {
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(started());
  const bodyJson = JSON.stringify({ operation });
  await main([...rolloutCommand, ...args, "--no-wait"]);
  await main(["api", "--approve", "PUT", rollout, bodyJson, "--no-wait"]);
  expect(calls()).toEqual([["POST", create], ["POST", create]]);
  for (const index of [0, 1]) expect(envelope(index)).toEqual({ requests: [{ method: "PUT", path: rollout,
    bodyJson, bodySha256: digest(bodyJson) }] });
  expect(openBrowser).not.toHaveBeenCalled();
});

test("rollout rejects credentials, other operations and ambiguous targets before connecting", async () => {
  for (const args of [
    ["stop", rolloutId, "--password", "synthetic"], ["stop", rolloutId, "--share", "0.2"],
    ["stop", rolloutId, "--approval", "synthetic"], ["trial", rolloutId, rolloutVersion, "--share", "1"],
    ["trial-format3", rolloutVersion], ["trial-format3", "latest", "--share", "0.25"],
    ["trial-format3", rolloutId, rolloutVersion, "--share", "0.25"],
    ["trial-format3", rolloutVersion, "--share", "0.009"], ["trial-format3", rolloutVersion, "--share", "0.901"],
    [...format3Trial, "--deployment-bundle-hash", deploymentBundleHash],
    [...format3Trial, "--password", "synthetic"], ["shadow", rolloutVersion], ["stop", "latest"],
  ]) await expect(main([...rolloutCommand, ...args])).rejects.toThrow();
  const forged = { operation: { action: "stop", rolloutId }, scope: "synthetic" };
  await expect(main(["api", "--approve", "PUT", rollout, JSON.stringify(forged)])).rejects.toThrow();
  await expect(main(["api", "--approve", "POST", rollout + "/prepare", "{}"])).rejects.toThrow();
  await expect(main(["api", "--approve", "POST", proposalPath.replace(/approve$/, "approve-reviewer-code"), "{}"])).rejects.toThrow();
  expect(fetchMock).not.toHaveBeenCalled();
});

async function waiting(args: string[]) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout"] });
  const opened = new Promise<void>(resolve => { vi.mocked(openBrowser).mockImplementation(() => resolve()); });
  const done = main(args).then(() => "ok", error => formatCliError(error, { verbose: true }));
  await opened;
  expect(openBrowser).toHaveBeenCalledExactlyOnceWith(url);
  return { done };
}

test("rollout polling checks the receipt target and an uncertain write never resubmits", async () => {
  const result = { status: "failed", uncertain: true,
    results: [{ index: 0, status: 503, json: { error: { code: "execution_uncertain" } } }] };
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json(result));
  const first = await waiting([...rolloutCommand, ...rolloutRequests[1]!.args]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await first.done).toContain("Do not retry");
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
  expect(await main(check).catch(error => error)).toBeInstanceOf(Error);
  expect(calls()).toEqual([["POST", create], ["GET", poll], ["GET", poll]]);

  vi.mocked(openBrowser).mockClear();
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json({
    status: "approved", results: [{ index: 0, status: 200, json: { phase: "trial", id: "rollout_" + "3".repeat(26) } }],
  }));
  const second = await waiting([...rolloutCommand, ...rolloutRequests[1]!.args]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await second.done).toContain("Unexpected approval result");
  expect(calls().slice(3)).toEqual([["POST", create], ["GET", poll]]);
});

test.each(["trial", "shadow"])("format 3 polling checks its %s receipt", async phase => {
  const result = { status: "approved", results: [{ index: 0, status: 200, json: { phase, id: rolloutId } }] };
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json(result));
  const { done } = await waiting([...rolloutCommand, ...format3Trial]);
  await vi.advanceTimersByTimeAsync(5000);
  if (phase === "trial") {
    expect(await done).toBe("ok");
    expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual(result);
  } else expect(await done).toContain("Unexpected approval result");
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
});

test("Automatic pins the selected sibling project, saved organization, signer and origin across all requests", async () => {
  vi.stubEnv("LITTLEDB_PROJECT", "ambient-project");
  const result = { status: "approved", results: [{ index: 0, status: 200, json: { phase: "automatic" } }] };
  fetchMock.mockImplementationOnce(async () => {
    await save({ url: "https://other.example", key: "ldbm_changed", project: { slug: "other" }, organization: { slug: "other-org" } });
    return Response.json(deployment);
  }).mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json({ status: "pending" }))
    .mockResolvedValueOnce(Response.json(result));
  const { done } = await waiting([...automatic, "--all-callable-tools", "--project", "sibling"]);
  const bodyJson = JSON.stringify({ operation: { action: "automatic", deploymentBundleHash, callableTools: ["lookup", "list"] } });
  expect(envelope(1)).toEqual({ requests: [{ method: "PUT", path: rollout, bodyJson, bodySha256: digest(bodyJson) }] });
  await vi.advanceTimersByTimeAsync(4999);
  expect(calls()).toEqual([["GET", settings], ["POST", create]]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(calls().slice(2)).toEqual([["GET", poll]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await done).toBe("ok");
  expect(calls().slice(2)).toEqual([["GET", poll], ["GET", poll]]);
  for (const [, init] of fetchMock.mock.calls) {
    expect(init).toMatchObject({ credentials: "omit", redirect: "error" });
    expect(init?.headers).toEqual({ authorization: `Bearer ${key}`, "x-littledb-project": "sibling", "x-littledb-org": organization,
      accept: "application/json", ...(init?.method === "POST" ? { "content-type": "application/json" } : {}) });
  }
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual(result);
  expect(output).not.toContain(key);
});

test("label batches preserve indexes and show only the selected receipts", async () => {
  const items = ["t1", "t2", "t3"].map(traceId => ({ evaluatorId: evaluator, traceId, verdict: "n/a" }));
  const result = { status: "approved", results: [0, 2].map(index =>
    ({ index, status: 201, json: { scoreId: `scr_h_fixture_${index}`, verdict: "n/a" } })) };
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json(result));
  const { done } = await waiting(["labels", "add", "--batch", JSON.stringify(items)]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toBe("ok");
  expect(envelope().requests.map((r: { bodyJson: string }) => JSON.parse(r.bodyJson)))
    .toEqual(items.map(({ traceId, verdict }) => ({ traceId, verdict })));
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual(result);
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
});

test.each([
  { result: { status: "expired", results: [] }, message: "Approval expired. Nothing was changed." },
  { result: { status: "denied", results: [] }, message: "Approval denied. Nothing was changed." },
  { result: { status: "failed", results: [{ index: 0, status: 403, json: { error: { code: "action_refused" } } }] },
    message: "Approval failed. Check any partial results before continuing." },
  { result: { status: "failed", uncertain: true, results: [{ index: 0, status: 503, json: { error: { code: "execution_uncertain" } } }] },
    message: "Execution is uncertain. Check the recorded changes or score settlement. Do not retry." },
])("stops on $result.status and never resubmits", async ({ result, message }) => {
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json(result));
  const { done } = await waiting(approve);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await done).toBe(`error: Error: ${message}`);
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual(result);
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
});

test("an expiry with uncertainty never claims that nothing changed", async () => {
  const result = { status: "expired", results: [], uncertain: true };
  fetchMock.mockResolvedValueOnce(Response.json(result));
  await expect(main(check)).rejects.toThrow(/^Execution is uncertain\. Check the recorded changes or score settlement\. Do not retry\.$/);
  expect(output).not.toContain("Nothing was changed");
  expect(calls()).toEqual([["GET", poll]]);
});

test("one final scoped GET picks up a late decision and keeps the five-second interval", async () => {
  const result = { status: "approved", results: [{ index: 0, status: 200, json: { proposal: { id: proposal, status: "approved" } } }] };
  fetchMock.mockImplementationOnce(async () => started({ expiresAt: new Date(Date.now() + 5000).toISOString() }))
    .mockResolvedValueOnce(Response.json({ status: "pending" })).mockResolvedValueOnce(Response.json(result));
  const { done } = await waiting([...approve, "--project", "sibling"]);
  await vi.advanceTimersByTimeAsync(5000);
  await save({ url: "https://changed.example", key: "ldbm_other", organization: { slug: "changed" } });
  vi.stubEnv("LITTLEDB_PROJECT", "changed");
  await vi.advanceTimersByTimeAsync(4999);
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
  await vi.advanceTimersByTimeAsync(1);
  expect(await done).toBe("ok");
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual(result);
  expect(calls()).toEqual([["POST", create], ["GET", poll], ["GET", poll]]);
  for (const [, init] of fetchMock.mock.calls) {
    expect(init).toMatchObject({ redirect: "error", credentials: "omit", headers: {
      authorization: `Bearer ${key}`, "x-littledb-project": "sibling", "x-littledb-org": organization,
    } });
  }
});

test.each([
  { name: "pending", last: async () => Response.json({ status: "pending" }), message: `approvals status ${id} --project sibling` },
  { name: "denied", last: async () => Response.json({ status: "denied", results: [] }), message: "Approval denied" },
  { name: "expired", last: async () => Response.json({ status: "expired", results: [] }), message: "Approval expired" },
  { name: "uncertain", last: async () => Response.json({ status: "failed", results: [], uncertain: true }), message: "Do not retry" },
  { name: "invalid", last: async () => Response.json({ status: "approved", results: [], secret: key }), message: "Unexpected approval result" },
  { name: "redirect", last: async () => Response.redirect("https://other.example/" + key, 307), message: "HTTP 307" },
  { name: "lost", last: async () => { throw new Error(key); }, message: "Do not resubmit" },
])("a $name final status ends the wait without additional calls or credential disclosure", async ({ last, message }) => {
  fetchMock.mockImplementationOnce(async () => started({ expiresAt: new Date(Date.now() + 5000).toISOString() }))
    .mockResolvedValueOnce(Response.json({ status: "pending" })).mockImplementationOnce(last);
  const { done } = await waiting([...approve, "--project", "sibling"]);
  await vi.advanceTimersByTimeAsync(30_000);
  const diagnostic = await done;
  expect(diagnostic).toContain(message);
  expect(output + diagnostic).not.toContain(key);
  expect(calls()).toEqual([["POST", create], ["GET", poll], ["GET", poll]]);
});

test("a lost poll never leaks a transport cause or retries", async () => {
  fetchMock.mockResolvedValueOnce(started()).mockRejectedValueOnce(new Error(key));
  const { done } = await waiting(approve);
  await vi.advanceTimersByTimeAsync(30_000);
  const message = await done;
  expect(message).toContain("Do not resubmit");
  expect(output + message).not.toContain(key);
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
});

test.each([
  { url: "not a URL" }, { url: "https://little.example.invalid/approve/" + id },
  { url: "https://little.example@other.example/approve/" + id },
  { url: "https://other.example@little.example/approve/" + id },
  { url: "https://little.example:8443/approve/" + id },
  { url: "http://little.example/approve/" + id },
  { url: "https://little.example/x/../approve/" + id },
  { url: origin + "/api/approvals/" + id + "/approve" },
  { url: origin + "/approve/" + id.replace("ab", "ff") },
  { url: url + "#" + key }, { url: url + "?token=" + key }, { url: url + "\n" },
  { id: "../" + key }, { interval: 0 }, { interval: "5" }, { interval: 1 },
  { expiresAt: "yesterday" }, { expiresAt: "2000-01-01T00:00:00.000Z" },
])("rejects unsafe creation response %# before displaying or opening a link", async override => {
  fetchMock.mockResolvedValueOnce(started(override));
  const error = await main(approve).catch(error => error);
  expect(error).toBeInstanceOf(Error);
  expect(formatCliError(error, { verbose: true })).not.toMatch(/https?:|ldbm_|other\.example/);
  expect(output).toBe("");
  expect(openBrowser).not.toHaveBeenCalled();
  expect(calls()).toEqual([["POST", create]]);
});

test.each(["http://plain.example", "https://bad.example/../", "https://bad&host.example", "https://bad..example", "https://user@little.example",
  "https://bad.example/api", "https://a.example\\", "not a url"])("rejects unsafe saved destination %#", async url => {
  await save({ url });
  await expect(main(approve)).rejects.toThrow();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(openBrowser).not.toHaveBeenCalled();
});

const labelItem = { evaluatorId: evaluator, traceId: "trace", verdict: "pass" };
const operation = { action: "automatic", deploymentBundleHash, callableTools: ["lookup"] };
test.each([
  ["api", "--approve", "POST", "/v1/resolve"],
  ["api", "--approve", "POST", proposalPath + "?other"],
  ["api", "--approve", "POST", "/v1/../" + proposalPath],
  ["api", "--approve", "POST", origin + proposalPath],
  ["api", "--approve", "PUT", proposalPath],
  ["api", "--approve", "POST", proposalPath, JSON.stringify({ password: key })],
  ["api", "--approve", "POST", proposalPath, "malformed"],
  ["api", "--approve", "POST", proposalPath, '{"__proto__":{"password":"private"}}'],
  ["api", "--approve", "POST", labelPath, JSON.stringify({ ...labelItem, password: key })],
  ["api", "--approve", "PUT", rollout, JSON.stringify({ operation, scope: key })],
  ["api", "--approve", "PUT", rollout, JSON.stringify({ operation: { ...operation, password: key } })],
  ["api", "--approve", "PUT", rollout.replace("%3A", "%3a"), JSON.stringify({ operation })],
  ["api", "--approve", "POST", rollout + "/prepare", JSON.stringify({ operation })],
  ["api", "--approve", "POST", "/api/approvals/" + id + "/approve"],
  ["api", "--approve", "GET", "/v1/approvals/" + id],
  ["api", "--approve", "POST", proposalPath, "{}", "--data", "{}"],
  ["api", "POST", proposalPath, "--no-wait"],
  ["approvals", "status", "../" + id], [...check, "--no-wait"],
  [...approve, "--note", key], [...approve, "--note", "a".repeat(4001)],
  [...approve, "--reason", "a".repeat(1001)], [...approve, "--project", "other-org/wrong"],
  [...approve, "--org", "other-org"], [...check, "--project", "sibling", "--project", project],
  [...approve, "--key", key], [...approve, "--reason", "a", "--reason", "b"],
  ["labels", "add", evaluator, "trace", "maybe"],
  ["labels", "add", evaluator, "trace/1", "fail"],
  ["labels", "add", "--batch", JSON.stringify([labelItem, labelItem])],
  ["labels", "add", "--batch", JSON.stringify(Array(11).fill(labelItem))],
  [...automatic, "--tool", "lookup", "--surface", "tool"], [...automatic, "--tool", "lookup", "--key", key],
  [...automatic, "--tool", "lookup", "--tool", "lookup"], [...automatic, "--password", key], [...automatic, "--tool", "lookup", "--all-callable-tools"],
])("refuses unsupported or unsafe inputs locally %#", async (...args) => {
  const error = await main(args).catch(error => error);
  expect(error).toBeInstanceOf(Error);
  expect(formatCliError(error, { verbose: true })).not.toContain(key);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(openBrowser).not.toHaveBeenCalled();
});

test("a raw request and standalone status use the same selected project within the saved organization", async () => {
  vi.stubEnv("LITTLEDB_PROJECT", "sibling");
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json({ status: "pending" }));
  await main(["api", "--approve", "POST", proposalPath, "--no-wait"]);
  await main([...check, "--project", "sibling"]);
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
  for (const [, init] of fetchMock.mock.calls) {
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${key}`, "x-littledb-org": organization, "x-littledb-project": "sibling" });
  }
  expect(openBrowser).not.toHaveBeenCalled();
});

test("refuses origin changes, unsigned project selection and restricted credentials without fallback", async () => {
  vi.stubEnv("LITTLEDB_URL", "https://another.example");
  await expect(main(approve)).rejects.toThrow("different LittleDB origin");
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_PROJECT", "sibling");
  for (const org of [undefined, { slug: "other/org" }, { slug: "bad\nheader" }]) {
    await save({ organization: org });
    await expect(main(check)).rejects.toThrow("saved organization");
  }
  for (const scopes of [["read"], ["deploy"], []]) {
    await save({ scopes });
    await expect(main(approve)).rejects.toThrow("read and deploy");
  }
  await save({ key: "ldb_synthetic_project" });
  await expect(main(approve)).rejects.toThrow("login");
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([403, 404])("the server's HTTP %i for an inaccessible project never leads to a different target or key", async status => {
  fetchMock.mockResolvedValueOnce(new Response(key, { status })).mockResolvedValueOnce(new Response(key, { status }));
  for (const args of [approve, check]) {
    const error = await main([...args, "--project", "other"]).catch(error => error);
    const diagnostic = formatCliError(error, { verbose: true });
    expect(diagnostic).toContain(`HTTP ${status}`);
    expect(diagnostic).not.toContain(key);
    expect(diagnostic).not.toContain("Check the requesting terminal sign-in");
  }
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
  for (const [, init] of fetchMock.mock.calls) {
    expect(init?.headers).toMatchObject({ authorization: `Bearer ${key}`, "x-littledb-org": organization, "x-littledb-project": "other" });
  }
  expect(output).toBe("");
  expect(openBrowser).not.toHaveBeenCalled();
});

test.each([
  [403, "forbidden", 'This version is format 2 code. Start it with "shadow" instead.'],
  [403, "forbidden", 'This version is format 3 code. Start it with "trial-format3" instead.'],
  [403, "forbidden", "The live version changed since this code was reviewed. Run the review again."],
  [403, "forbidden", "The agent was deployed again since this code was reviewed. Run the review again."],
  [403, "forbidden", "A trial is already running. Finish or stop it before starting another rollout."],
  [409, "conflict", "A trial is already running. Finish or stop it before starting another rollout."],
  [403, "forbidden", "This agent has a holdout running. Turn it off before starting a rollout."],
  [409, "conflict", "This agent has a holdout running. Turn it off before starting a rollout."],
  [403, "forbidden", "Reviewer code requires an eligible managed installation."],
  [403, "forbidden", "Reviewer code rollout is unavailable under the current project controls."],
  [403, "forbidden", "The current improvement policy caps code editing below Automatic."],
  [409, "conflict", "There is no current baseline release for this rollout."],
  [403, "forbidden", "A recording this code was checked against was deleted. Run the review again."],
  [403, "forbidden", "The person who approved this code is no longer an owner. Ask a current owner to review it."],
  [403, "forbidden", "The approved reviewer code could not be verified for this rollout."],
  [409, "conflict", "This exact shadow needs fresh passing evidence before a trial."],
  [404, "not_found", "Version not found"],
  [403, "forbidden", "This needs an admin."],
  [403, "forbidden", "Reviewer code format 3 is disabled for this cell."],
  [403, "forbidden", "A signed-in organization owner must approve this revocation."],
  [403, "forbidden", "Revoke terminal sign-ins directly in the browser."],
  [409, "conflict", "This proposal needs a direct decision."],
  [409, "conflict", "Use the direct decision for this proposal."],
  [409, "conflict", "Use the direct decision for this stored attestation."],
  [409, "conflict", "This reply cannot be added as an example."],
  [409, "conflict", "Too many recent approval requests."],
  [409, "conflict", "The approval changed or was already used."],
  [400, "bad_request", "Review this large change directly."],
  [400, "bad_request", "Only judges have examples."],
  [400, "bad_request", "Review a smaller set of dataset items."],
  [400, "bad_request", "Only a deterministic check with an explicit spec can be attested."],
  [400, "bad_request", "This approval is for loosening an existing guardrail."],
  [400, "bad_request", "Review this stored setting in the project."],
  [400, "bad_request", "This operation is not available for browser approval."],
  [400, "bad_request", "The action body is not allowed."],
  [400, "bad_request", "Request one action or up to ten distinct targets of the same batchable kind."],
  [400, "bad_request", "Duplicate approval target."],
] as const)("HTTP %i %s displays the fixed LittleDB message %s", async (status, code, message) => {
  const noisy = message.slice(0, 4) + "\n\x1b\x9b\u202e\u2066\u2028" + message.slice(4);
  fetchMock.mockResolvedValueOnce(Response.json({ error: { code, message: noisy } }, { status }));
  const error = await main([...rolloutCommand, ...format3Trial]).catch(error => error);
  expect(formatCliError(error, { verbose: true })).toBe(`error: Error: LittleDB approval request returned HTTP ${status}. ${message}`);
  expect(calls()).toEqual([["POST", create]]);
  expect(output).toBe("");
  expect(openBrowser).not.toHaveBeenCalled();
});

test("approval sign-in hints apply only to HTTP 401 and the known sign-in refusal", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: "Use the requesting terminal sign-in." } }, { status: 403 }));
  fetchMock.mockResolvedValueOnce(new Response(key, { status: 401 }));
  for (const args of [approve, check]) {
    const error = await main(args).catch(error => error);
    expect(formatCliError(error, { verbose: true })).toContain("Check the requesting terminal sign-in");
    expect(formatCliError(error, { verbose: true })).not.toContain(key);
  }
  fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "invalid_api_key",
    message: "Management key is invalid, expired or revoked." } }, { status: 401 }));
  const error = await main(check).catch(error => error);
  expect(formatCliError(error, { verbose: true })).toContain("Management key is invalid, expired or revoked. Check the requesting terminal sign-in");
});

const unknownApprovalRefusal = "LittleDB refused it for a reason this CLI version can't show. Update the CLI, or check the item in LittleDB.";

test.each([
  [400, "bad_request"],
  [401, "invalid_api_key"],
  [401, "unauthenticated"],
  [403, "forbidden"],
  [404, "not_found"],
  [409, "conflict"],
] as const)("HTTP %i %s uses fixed guidance for an unknown LittleDB refusal", async (status, code) => {
  const message = `Synthetic private note \u202e\u0007${key}`;
  fetchMock.mockResolvedValueOnce(Response.json({ error: { code, message, details: { private: key } } }, { status }));
  const error = await main(approve).catch(error => error);
  const hint = status === 401 ? " Check the requesting terminal sign-in and selected project. Ordinary keys cannot request approvals." : "";
  expect(formatCliError(error, { verbose: true })).toBe(`error: Error: LittleDB approval request returned HTTP ${status}. ${unknownApprovalRefusal}${hint}`);
  expect(calls()).toEqual([["POST", create]]);
  expect(output).toBe("");
  expect(openBrowser).not.toHaveBeenCalled();
});

test("approval diagnostics display a known message without reflecting its details", async () => {
  const message = "The action body is not allowed.";
  fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message,
    details: [{ path: "synthetic-provider-secret", message: key }],
  } }, { status: 400 }));
  const error = await main(approve).catch(error => error);
  expect(formatCliError(error, { verbose: true })).toBe(`error: Error: LittleDB approval request returned HTTP 400. ${message}`);
});

test("approval diagnostics distinguish unknown messages from malformed, mismatched, or oversized errors", async () => {
  const message = "The approved reviewer code could not be verified for this rollout.";
  const protectedValue = "synthetic-provider-secret " + key;
  const json = { error: { code: "forbidden", message } };
  for (const unknown of ["The selected agent cannot start until it has a new review.", key, protectedValue, `${message} ${protectedValue}`]) {
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: unknown } }, { status: 403 }));
    const error = await main(approve).catch(error => error);
    expect(formatCliError(error, { verbose: true })).toBe(`error: Error: LittleDB approval request returned HTTP 403. ${unknownApprovalRefusal}`);
  }
  const statusOnly = [
    Response.json({ error: { code: "bad_request", message: "The action body is not allowed." } }, { status: 403 }),
    Response.json(json, { status: 400 }),
    Response.json({ error: { code: "provider", message } }, { status: 403 }),
    Response.json(json, { status: 404 }),
    Response.json(json, { status: 503 }),
    Response.json({ error: { code: "bad_request", message: "The action body is not allowed." } }, { status: 502 }),
    Response.json({ error: { ...json.error, unexpected: protectedValue } }, { status: 403 }),
    Response.json({ ...json, details: protectedValue }, { status: 403 }),
    Response.json({ error: { code: "forbidden", message: { private: protectedValue } } }, { status: 403 }),
    Response.json({ error: { message } }, { status: 403 }),
    new Response(JSON.stringify(json), { status: 403, headers: { "content-type": "text/plain" } }),
    new Response(`{"error":${protectedValue}`, { status: 403, headers: { "content-type": "application/json" } }),
    Response.json({ error: { ...json.error, message: message + "\n".repeat(300) } }, { status: 403 }),
    Response.json({ error: { code: "bad_request", message: "The action body is not allowed.", details: protectedValue.repeat(100) } }, { status: 400 }),
    new Response(" ".repeat(2048) + JSON.stringify(json), { status: 403, headers: { "content-type": "application/json" } }),
  ];
  for (const sample of statusOnly) {
    fetchMock.mockResolvedValueOnce(sample);
    const error = await main(approve).catch(error => error);
    expect(formatCliError(error, { verbose: true })).toBe(`error: Error: LittleDB approval request returned HTTP ${sample.status}.`);
  }
  expect(openBrowser).not.toHaveBeenCalled();
});

test("Automatic refuses unavailable, stale or noncallable options after the scoped GET", async () => {
  for (const state of [deployment, { ...deployment, automatic: { available: false, deploymentBundleHash } },
    { ...deployment, automatic: { available: true } }, { ...deployment, eligible: false }]) {
    fetchMock.mockResolvedValueOnce(Response.json(state));
    await expect(main([...automatic, "--tool", state === deployment ? "save" : "lookup"])).rejects.toThrow();
  }
  fetchMock.mockResolvedValueOnce(Response.json(deployment));
  await expect(main(["api", "--approve", "PUT", rollout, JSON.stringify({ operation: {
    ...operation, deploymentBundleHash: "0".repeat(64),
  } })])).rejects.toThrow("deployment changed");
  expect(calls()).toEqual(Array(5).fill(["GET", settings]));
});

test("raw Automatic checks the current deployment before creating a request", async () => {
  fetchMock.mockResolvedValueOnce(Response.json(deployment)).mockResolvedValueOnce(started());
  await main(["api", "--approve", "PUT", rollout, "--data", JSON.stringify({ operation }), "--no-wait"]);
  expect(calls()).toEqual([["GET", settings], ["POST", create]]);
  expect(envelope(1).requests[0].bodyJson).toBe(JSON.stringify({ operation }));
});

test("status reads once, never opens a browser, and redacts credentials embedded in score IDs", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ status: "pending" }))
    .mockResolvedValueOnce(Response.json({ status: "approved", results: [
      { index: 1, status: 201, json: { scoreId: "scr_h_fixture_" + key, verdict: "pass" } },
    ] }));
  await main(check);
  expect(output).toBe('{"status":"pending"}\n');
  await main(check);
  expect(output).toContain("[redacted]");
  expect(output).not.toContain(key);
  expect(openBrowser).not.toHaveBeenCalled();
  expect(calls()).toEqual([["GET", poll], ["GET", poll]]);
});

test.each([
  Response.redirect("https://other.example/" + key, 307),
  new Response(key, { status: 403 }), new Response(key, { status: 200 }),
  Response.json({ status: "approved", results: [{ index: 0, status: 201, json: { phase: "automatic", secret: key } }] }),
  Response.json({ status: "failed", results: [{ index: 0, status: 503, json: { error: { code: key } } }] }),
  Response.json({ status: "approved", results: [{ index: 0, status: 201, json: { scoreId: "scr_h_\u001b" + key, verdict: "pass" } }] }),
])("status does not disclose redirects, errors, or unsafe receipt data %#", async response => {
  fetchMock.mockResolvedValueOnce(response);
  const error = await main(check).catch(error => error);
  expect(error).toBeInstanceOf(Error);
  expect(formatCliError(error, { verbose: true })).not.toContain(key);
  expect(output).toBe("");
  expect(calls()).toEqual([["GET", poll]]);
});

test("ordinary API calls retain their data and 403 hints only offer approval for supported actions", async () => {
  const json = '{ "ok": true }';
  fetchMock.mockResolvedValueOnce(new Response(json))
    .mockResolvedValueOnce(new Response(null, { status: 403 })).mockResolvedValueOnce(new Response(null, { status: 403 }));
  await main(["api", "POST", "/v1/resolve", "--data", json]);
  expect(output).toBe(json + "\n");
  expect(fetchMock.mock.calls[0]![1]?.body).toBe(json);
  await expect(main(["api", "POST", proposalPath])).rejects.toThrow("api --approve");
  await expect(main(["api", "POST", "/v1/resolve"])).rejects.toThrow("lacks permission");
  expect(calls()).toEqual([["POST", origin + "/v1/resolve"], ["POST", origin + proposalPath], ["POST", origin + "/v1/resolve"]]);
});

test.each(projectActions)("$kind only requests review and accepts its own minimal receipt", async ({ args, method, path, body, kind }) => {
  const result = { status: "approved", results: [{ index: 0, status: 200, json: { change: kind } }] };
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json(result));
  const { done } = await waiting(args);
  const bodyJson = JSON.stringify(body);
  expect(envelope()).toEqual({ requests: [{ method, path, bodyJson, bodySha256: digest(bodyJson) }] });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toBe("ok");
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual(result);
});

test.each(modelWatchActions)("$path asks the owner once and prints what they approved", async ({ args, path, body, receipt }) => {
  const result = { status: "approved", results: [{ index: 0, status: 200, json: receipt }] };
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json(result));
  const { done } = await waiting(args);
  const bodyJson = JSON.stringify(body);
  expect(envelope()).toEqual({ requests: [{ method: "POST", path, bodyJson, bodySha256: digest(bodyJson) }] });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toBe("ok");
  expect(calls()).toEqual([["POST", create], ["GET", poll]]);
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual(result);
});

test("model watch requests refuse other input offline, and another action's receipt", async () => {
  for (const args of [
    ["request-details", "extra"], ["request-details", "--note", "Synthetic"], ["request-import"], ["request-import", "{"], ["request-import", "[]"],
    ["request-import", JSON.stringify({ ...catalogEvent, at: 1 })], ["request-import", JSON.stringify(catalogEvent), "extra"],
    ["request-reassess"], ["request-reassess", "*"], ["request-reassess", catalogEventId, catalogEventId],
  ]) await expect(main(["model-watch", ...args])).rejects.toThrow(/Usage:|Provide/);
  await expect(main(["api", "--approve", "POST", "/v1/model-watch/details", '{"all":true}'])).rejects.toThrow("cannot be requested");
  expect(fetchMock).not.toHaveBeenCalled();
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json({
    status: "approved", results: [{ index: 0, status: 200, json: { change: "modelWatchReassess", queued: true } }],
  }));
  const { done } = await waiting(["model-watch", "request-details"]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toContain("Unexpected approval result");
});

test("model watch details drop control characters and the sign-in from names", async () => {
  const details = { ...watchDetails, payer: { ...watchDetails.payer, label: `Team\u001b[2J\u202e ${key}` } };
  fetchMock.mockResolvedValueOnce(Response.json({ status: "approved",
    results: [{ index: 0, status: 200, json: { change: "modelWatchDetails", details } }] }));
  await main(check);
  expect(JSON.parse(output).results[0].json.details.payer.label).toBe("Team[2J [redacted]");
});

test("a different project settings receipt and mixed settings input fail closed", async () => {
  await expect(main(["api", "--approve", "PATCH", "/v1/settings", '{"outcomes":null,"reviewerCodeFormat3":true}']))
    .rejects.toThrow("cannot be requested");
  expect(fetchMock).not.toHaveBeenCalled();
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json({
    status: "approved", results: [{ index: 0, status: 200, json: { change: "reviewerFormat3" } }],
  }));
  const { done } = await waiting(["settings", "request-outcomes", "null"]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toContain("Unexpected approval result");
});

test("management key approval rejects confirmation and free text at the CLI boundary", async () => {
  await expect(main(["api", "--approve", "POST", revocationPath, JSON.stringify({ confirm: managementKey })]))
    .rejects.toThrow("cannot be requested");
  await expect(main(["api", "--approve", "POST", revocationPath, "--reason", "Synthetic"]))
    .rejects.toThrow("takes only the key ID");
  await expect(main(["keys", "request-revoke", "ldbm_synthetic"]))
    .rejects.toThrow("cannot be requested");
  expect(fetchMock).not.toHaveBeenCalled();
});

test("compiled CLI entry points request review or read status using a synthetic fetch", async () => {
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const preload = join(home, "fixture.mjs");
  await writeFile(preload, `
    globalThis.fetch = async (url, { method, body, headers, redirect, credentials }) => {
      if (headers.authorization !== "Bearer ${key}" || headers["x-littledb-project"] !== "${project}" ||
          redirect !== "error" || credentials !== "omit") throw Error("Wrong sign-in");
      if (method === "GET" && url === "${poll}") return Response.json({ status: "pending" });
      if (method === "GET" && url === "${settings}") return Response.json(${JSON.stringify(deployment)});
      if (method !== "POST" || url !== "${create}") throw Error("Unexpected route");
      const [request] = JSON.parse(body).requests;
      if (request.path !== process.env.EXPECTED) throw Error("Wrong target");
      return Response.json({ url: "${url}", id: "${id}", expiresAt: new Date(Date.now()+600000).toISOString(), interval: 5 }, { status: 201 });
    };
  `);
  const run = (args: string[], expected: string) => promisify(execFile)(process.execPath, ["--import", preload, cli, ...args], {
    env: { HOME: home, EXPECTED: expected }, timeout: 10_000,
  });
  for (const { args, path } of [
    { args: approve, path: proposalPath },
    { args: ["labels", "add", evaluator, "t1", "fail", "--note", "Review", "--version", "v1"], path: labelPath },
    { args: ["api", "--approve", "POST", proposalPath], path: proposalPath },
    { args: [...automatic, "--tool", "lookup"], path: rollout },
    ...projectActions,
    ...rolloutRequests.map(({ args }) => ({ args: [...rolloutCommand, ...args], path: rollout })),
    ...humanJudgments,
  ]) {
    const result = await run([...args, "--no-wait"], path);
    expect(result.stderr).toBe("");
    expect(result.stdout).toBe(`Approve this in your browser: ${url}\nApproval ID: ${id}\n`);
  }
  expect((await run(check, "")).stdout).toBe('{"status":"pending"}\n');
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("Automatic without tool flags preserves a configured list and never defaults to all", async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...deployment, configured: { callableTools: ["list"] } }))
    .mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json(deployment));
  await main([...automatic, "--no-wait"]);
  expect(JSON.parse(envelope(1).requests[0].bodyJson).operation.callableTools).toEqual(["list"]);
  await expect(main([...automatic, "--no-wait"])).rejects.toThrow(/--tool.*password.*browser/);
  expect(calls()).toEqual([["GET", settings], ["POST", create], ["GET", settings]]);
});

test("Automatic is a mode without an approval request for an agent whose code changes in its folder", async () => {
  const folder = { eligible: true, folder: true, configured: { mode: "propose" }, effective: { mode: "propose" }, canChange: true, canWiden: true };
  const set = { configured: { mode: "automatic" }, effective: { mode: "automatic" } };
  fetchMock.mockResolvedValueOnce(Response.json(folder)).mockResolvedValueOnce(Response.json(set));
  await main(automatic);
  expect(calls()).toEqual([["GET", settings], ["PUT", settings]]);
  expect(envelope(1)).toEqual({ mode: "automatic" });
  expect(JSON.parse(output)).toEqual(set);
  fetchMock.mockImplementation(async () => Response.json(folder));
  await expect(main([...automatic, "--tool", "lookup"])).rejects.toThrow("takes only a mode");
  await expect(main(["api", "--approve", "PUT", rollout, JSON.stringify({ operation })])).rejects.toThrow("--mode automatic");
});

test("a successful proposal approval can return a proposal that is still evaluating", async () => {
  const result = { status: "approved", results: [{ index: 0, status: 200, json: { proposal: { id: proposal, status: "evaluating" } } }] };
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json(result));
  const { done } = await waiting(approve);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toBe("ok");
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toEqual(result);
});

const oldModel = { id: "fixture/old", paidBy: "key", sweep: false, contextTokens: 64000 };
const mainModel = { id: "fixture/main", paidBy: "key", sweep: true };
const noConnection = 'No fixture connection for "fixture/new". Add a project or organization connection first.';
/** `models` with the saved terminal sign-in, which LittleDB refuses to change the list for. */
const modelList = (status = 403) => {
  for (const name of ["LITTLEDB_SESSION_TOKEN", "LITTLEDB_MANAGEMENT_KEY", "LITTLEDB_API_KEY"]) vi.stubEnv(name, undefined);
  fetchMock.mockReset()
    .mockResolvedValueOnce(Response.json({ settings: { agentModels: { default: mainModel.id, newModelCheck: false } },
      agentModels: { choices: [oldModel, mainModel] } }))
    .mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: "Synthetic refusal" } }, { status }));
};
const asked = [["GET", `${origin}/v1/settings`], ["PATCH", `${origin}/v1/settings`], ["POST", create]];

test.each([
  { name: "add", args: ["add", "fixture/new", "--credits", "--default"],
    agentModels: { default: "fixture/new", models: [oldModel, mainModel, { id: "fixture/new", paidBy: "credits", sweep: true }] },
    says: "fixture/new is on the list, paid with LittleDB credits, and is the default." },
  { name: "rm", args: ["rm", mainModel.id], agentModels: { models: [oldModel] },
    says: "Removed fixture/main. Agents running it keep it until they switch." },
  { name: "limit", args: ["limit", oldModel.id, "--context", "auto"],
    agentModels: { default: mainModel.id, models: [{ ...oldModel, contextTokens: null }, mainModel] },
    says: "Updated model limits for fixture/old." },
])("models $name asks a person when the terminal sign-in may not change the list", async ({ args, agentModels, says }) => {
  modelList();
  fetchMock.mockResolvedValueOnce(started())
    .mockResolvedValueOnce(Response.json({ status: "approved", results: [{ index: 0, status: 200, json: { change: "agentModels" } }] }));
  const { done } = await waiting(["models", ...args, "--reason", "Synthetic reason"]);
  const bodyJson = JSON.stringify({ agentModels });
  expect(envelope(2)).toEqual({ reason: "Synthetic reason",
    requests: [{ method: "PATCH", path: "/v1/settings", bodyJson, bodySha256: digest(bodyJson) }] });
  expect(output).toContain(url);
  expect(output).not.toContain(says);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toBe("ok");
  expect(calls()).toEqual([...asked, ["GET", poll]]);
  // The sentence of the command is the result, not the receipt.
  expect(output.trim().split("\n").at(-1)).toBe(says);
  expect(output).not.toContain('"change"');
});

test("models add never says that a list was saved before a person approved it", async () => {
  modelList();
  fetchMock.mockResolvedValueOnce(started());
  await main(["models", "add", "--no-wait", "fixture/new"]);
  expect(calls()).toEqual(asked);
  expect(output).toContain(id);
  expect(output).not.toContain("on the list");
  expect(openBrowser).not.toHaveBeenCalled();

  modelList();
  output = "";
  fetchMock.mockResolvedValueOnce(started()).mockResolvedValueOnce(Response.json({ status: "denied", results: [] }));
  const { done } = await waiting(["models", "add", "fixture/new"]);
  await vi.advanceTimersByTimeAsync(5000);
  expect(await done).toContain("denied");
  expect(output).not.toContain("on the list");
});

test("models add asks nobody when LittleDB already has that list", async () => {
  modelList();
  fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message: approvals.unchangedModels } }, { status: 400 }));
  await main(["models", "add", mainModel.id]);
  expect(calls()).toEqual(asked);
  expect(output).toBe("fixture/main is on the list, paid with your own key.\n");
  expect(openBrowser).not.toHaveBeenCalled();
});

test.each([
  [["add", "fixture/new"], noConnection],
  [["add", "fixture/new"], 'No price for "fixture/new". Add it under Model prices first.'],
  [["add", "fixture/new", "--credits"], `LittleDB doesn't serve "fixture/new" on credits; use your own key.`],
  [["rm", oldModel.id], "Update these settings before removing their models: project contextPolicy.summaryModel, "
    + Array.from({ length: 8 }, (_, index) => `agent harness:desk-${index} model (live version v${index + 1})`).join(", ") + "."],
])("models %j says what LittleDB needs first", async (args, message) => {
  modelList();
  fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message } }, { status: 400 }));
  await expect(main(["models", ...args])).rejects.toThrow(message);
  expect(openBrowser).not.toHaveBeenCalled();
});

test("models add shows no refusal about a model that this command didn't name", async () => {
  for (const message of [noConnection.replace("fixture/new", "fixture/other"), `${noConnection} ${key}`,
    "Update these settings before removing their models: synthetic private note."]) {
    modelList();
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message } }, { status: 400 }));
    await expect(main(["models", "add", "fixture/new"])).rejects.toThrow(unknownApprovalRefusal);
  }
});

test("only the saved terminal sign-in asks a person about the model list", async () => {
  const direct = asked.slice(0, 2);
  modelList();
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_other");
  await expect(main(["models", "add", "fixture/new"])).rejects.toThrow("LittleDB 403: Synthetic refusal");
  expect(calls()).toEqual(direct);
  // Another refusal is no missing right.
  modelList(400);
  await expect(main(["models", "add", "fixture/new"])).rejects.toThrow("LittleDB 400: Synthetic refusal");
  expect(calls()).toEqual(direct);
  await expect(main(["models", "add", "fixture/new", "--reason"])).rejects.toThrow("--reason needs a value.");
  expect(calls()).toEqual(direct);
});
