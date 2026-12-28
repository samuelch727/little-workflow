import { expect, test } from "vitest";
import { runGates } from "./gates.js";
import { runPolicy, type Request } from "./policy.js";
import { ApiError } from "./service-api.js";

const fixed = { key: "fixture", name: "Safe code", does: "Checks the bundle.", group: "code", kind: "pair",
  mode: "stops", set_by: "littledb", source: { type: "littledb" }, agent: null, own: [] };
const policy = { ...fixed, set_by: "people", source: { type: "policy" } };
const score = { ...policy, key: "quality:reply:v2", name: "Helpful reply", does: "Checks the quality of the reply.",
  group: "quality", kind: "drop", limit: 0.05, unit: "point", setting: "gates.margin",
  source: { type: "eval", id: "evl_demo" }, own: [{ agent: "workflow:check", limit: 0.01 }] };
const cost = { ...policy, key: "ratio", group: "cost", kind: "max", name: "Spend", limit: 1.2,
  unit: "x", setting: "gates.maxCostRatio" };
const gates = [
  fixed,
  { ...policy, key: "runs", name: "Live runs", group: "proof", kind: "min", unit: "count", limit: 10, setting: "trial.minRuns" },
  score,
  { ...score, key: "outcome:sales", source: { type: "outcome", id: "sales" }, name: "Sales", unit: "own",
    limit: 2, setting: "gates.outcomes", own: [] },
  cost,
  { ...cost, key: "rate", name: "Error rate", unit: "percent", setting: "gates.maxErrorRate", limit: 0.1 },
  { ...policy, key: "check", name: "Review", group: "rules", setting: "gates.requireReview" },
  { ...policy, key: "rule", name: "Be polite", group: "rules", source: { type: "guardrail", id: "grd_demo" } },
];
const bad = { key: score.key, verdict: "fail", detail: "A drop of six points.",
  measure: { kind: "drop", low: -0.07, high: -0.055, n: 24, live: 0.8, new: 0.74 } };
const stopped = { id: "first", agent: "harness:desk", title: "Shorter answers", version: 3,
  state: "stopped", at: score.key, by_hand: false, results: [bad] };
const page = { gates, agents: [{ ref: "workflow:check", name: "Check" }, { ref: "harness:desk", name: "Desk" }],
  changes: [stopped], nextCursor: null };
const policyVersion = "a".repeat(64);
const sibling = { score: "another", margin: 0.12 };
const own = { score: "reply:v2", margin: 0.03, future: true };
const stored = { custom: { keep: 1 }, gates: { future: "keep", limits: [own, sibling] } };
const settings = { settings: { policy: stored }, effectivePolicy: { gates: { margin: 0.06, limits: [own, sibling] } }, policyVersion };

function fixture(data: unknown = page, view: unknown = settings, error?: ApiError) {
  const lines: string[] = [];
  const requests: { path: string; method: string; body: unknown; flags: unknown }[] = [];
  const request: Request = async <T>(flags: unknown, method: string, path: string, body?: unknown) => {
    requests.push({ flags, path, method, body });
    if (method === "PATCH") {
      if (error) throw error;
      return { ok: true } as T;
    }
    if (data instanceof Error) throw data;
    return (path.startsWith("/gates") ? data : view) as T;
  };
  return {
    requests, lines, request,
    run: (...args: string[]) => runGates(args, request, line => lines.push(line)),
    patch: () => requests.find(r => r.method === "PATCH"),
  };
}

test("uses server names, units, five groups, recorded holds and the original JSON page", async () => {
  const f = fixture();
  await f.run();
  expect(f.lines.filter(l => !l.startsWith(" "))).toEqual(["Code", "Proof", "Quality", "Cost", "Rules"]);
  const output = f.lines.join("\n");
  for (const word of ["At least 10", "Helpful reply", "At most 5 points worse", "1 stopped or held",
    "At most 2 lower", "At most 1.2×", "At most 10%", "Safe code · Required · Set by LittleDB"]) {
    expect(output).toContain(word);
  }
  expect(output).not.toContain("People can change it");
  expect(output).not.toContain("0 stopped or held");
  await f.run("--json");
  expect(JSON.parse(f.lines.at(-1)!)).toEqual(page);
});

test("show explains the gate, overrides and verdicts, summarizing only missing results", async () => {
  const changes = [stopped,
    { ...stopped, at: null, results: [{ ...bad, verdict: "pass", measure: { ...bad.measure, live: 0.965, new: 0.965 } }] },
    { ...stopped, at: null, results: [{ key: score.key, verdict: "insufficient", detail: "Waiting for labels." }] },
    ...[1, 2, 3].map(id => ({ ...stopped, title: `Unmeasured ${id}`, at: null, results: [] }))];
  const f = fixture({ ...page, changes });
  await f.run("show", score.name);
  const text = f.lines.join("\n");
  for (const word of [score.does, "Check (workflow:check)", "1 point worse", "People can change it · 1 stopped or held",
    "Didn't pass · Live 80, new 74, could be 7 points worse", "Passed · Live 96.5, new 96.5, could be 7 points worse",
    "Not enough data yet · Waiting for labels."]) expect(text).toContain(word);
  expect(text).not.toContain("Unmeasured");
  expect(text).not.toContain(bad.detail);
  expect(f.lines.at(-1)).toBe("3 other changes had no result here.");
  await f.run("show", score.name, "--json");
  expect(JSON.parse(f.lines.at(-1)!)).toEqual({ gate: score, changes });
});

test("show keeps zero counts and summarizes a single absent result", async () => {
  const f = fixture();
  await f.run("show", cost.name);
  expect(f.lines.join(" ")).toContain("People can change it · 0 stopped or held");
  expect(f.lines.at(-1)).toBe("1 other change had no result here.");
});

test.each([
  ["Sales", { kind: "drop", live: 12.5, new: 12, low: -0.75, high: 0.2 }, "Live 12.5, new 12, could be 0.75 lower"],
  ["Spend", { kind: "max", value: 0.95 }, "0.95×"],
  ["Error rate", { kind: "max", value: 0 }, "0%"],
  ["Live runs", { kind: "min", value: 16 }, "16"],
] as const)("show uses the setting's units for %s", async (name, measure, expected) => {
  const gate = gates.find(g => g.name === name)!;
  const f = fixture({ ...page, changes: [{ ...stopped, results: [{ ...bad, key: gate.key, measure }] }] });
  await f.run("show", name);
  expect(f.lines.at(-1)).toBe(`  Shorter answers (harness:desk v3) · Didn't pass · ${expected}`);
});

test("resolves exact keys and refuses duplicate names or locked gates before policy reads", async () => {
  const f = fixture({ ...page, gates: [fixed, score, { ...score, key: "quality:another" }] });
  await expect(f.run("set", score.name, "3")).rejects.toThrow(/quality:reply:v2.*quality:another/);
  await expect(f.run("set", fixed.key, "off")).rejects.toThrow("LittleDB sets this one. Nobody can change it.");
  await f.run("show", score.key);
  expect(f.requests.map(r => r.path)).toEqual(["/gates", "/gates", "/gates"]);
});

test("edits the stored score alone, preserving unrelated fields, then removes only that entry", async () => {
  for (const setting of ["gates.margin", "gates.limits"]) {
    const f = fixture({ ...page, gates: [{ ...score, setting }] });
    await f.run("set", score.key, "5", "--project", "demo");
    expect(f.requests.every(r => (r.flags as { project: string }).project === "demo")).toBe(true);
    expect(f.patch()).toMatchObject({ path: "/settings" });
    expect(f.patch()?.body).toEqual({ policy: { ...stored, gates: { ...stored.gates,
      limits: [{ ...own, margin: 0.05 }, sibling] } }, expectedPolicyVersion: policyVersion });
  }
  const f = fixture();
  await f.run("set", score.name, "--use-shared");
  expect(f.patch()?.body).toEqual({ policy: { ...stored, gates: { ...stored.gates, limits: [sibling] } },
    expectedPolicyVersion: policyVersion });
  expect(f.lines.join(" ")).toContain("6 points worse");
});

test("clearing the final project limit leaves no optional field", async () => {
  const f = fixture(page, { ...settings, settings: { policy: { gates: { limits: [own] } } } });
  await f.run("set", score.key, "--use-shared");
  expect(f.patch()?.body).toEqual({ policy: {}, expectedPolicyVersion: policyVersion });
});

test("agent edits start from inherited lists and mask a last inherited override with an empty list", async () => {
  const view = { policyVersion, subject: { id: "sub_abc" }, policyOverride: { note: "kept" },
    projectPolicy: stored, policy: settings.effectivePolicy };
  const f = fixture(page, view);
  await f.run("set", score.name, "0", "--agent", "workflow:check");
  expect(f.requests.map(r => r.path)).toEqual(["/gates?agent=workflow%3Acheck", "/subjects/workflow:check", "/subjects/sub_abc"]);
  expect(f.patch()?.body).toEqual({ policy: { note: "kept", gates: { limits: [{ ...own, margin: 0 }, sibling] } },
    expectedPolicyVersion: policyVersion });
  const clear = fixture(page, { ...view, projectPolicy: { gates: { limits: [own] } } });
  await clear.run("set", score.name, "--agent", "desk", "--use-shared");
  expect(clear.requests[1]?.path).toBe("/subjects/harness:desk");
  expect(clear.patch()?.body).toEqual({ policy: { note: "kept", gates: { limits: [] } }, expectedPolicyVersion: policyVersion });
});

test("preview respects other holds, manual decisions, missing measurements and strict confidence bounds", async () => {
  const f = fixture({ ...page, changes: [stopped, { ...stopped, title: "Both", results: [bad, { key: cost.key, verdict: "fail" }] },
    { ...stopped, title: "Manual", by_hand: true }, { ...stopped, title: "Missing", results: [{ key: score.key, verdict: "fail" }] }] });
  await f.run("set", score.key, "8", "--dry-run");
  expect(f.lines.join("\n")).toMatch(/Shorter answers.*would have passed this gate.*\nBoth.*would have passed this gate\. Another one still holds it\.\nCannot compare 1 result without/);
  expect(f.lines.join(" ")).not.toContain("Manual");
  expect(f.patch()).toBeUndefined();
  const edge = fixture();
  await edge.run("set", score.key, "7", "--dry-run");
  expect(edge.lines.join(" ")).not.toContain("would have passed");
});

test.each([
  ["ratio", "1.25", { gates: { ...stored.gates, maxCostRatio: 1.25 } }],
  ["rate", "10%", { gates: { ...stored.gates, maxErrorRate: 0.1 } }],
  ["runs", "5", { trial: { minRuns: 5 } }],
  ["check", "off", { gates: { ...stored.gates, requireReview: false } }],
  ["Sales", "12", { gates: { ...stored.gates, outcomes: [{ name: "sales", margin: 12 }] } }],
] as const)("uses the setting for %s", async (name, input, update) => {
  const f = fixture();
  await f.run("set", name, input);
  expect(f.patch()?.body).toEqual({ policy: { ...stored, ...update }, expectedPolicyVersion: policyVersion });
});

test("adds existing evals and outcomes, leaving guardrail approvals with their existing command", async () => {
  const f = fixture();
  await f.run("add", "eval", score.name);
  await f.run("set", score.name, "show");
  await f.run("add", "outcome", "resolved=0.02");
  await f.run("set", "rule", "show");
  await f.run("add", "guardrail");
  expect(f.requests.filter(r => r.method === "PATCH").map(r => [r.path, r.body])).toEqual([
    ["/evaluators/evl_demo", { role: "gate" }], ["/evaluators/evl_demo", { role: "watch" }],
    ["/settings", { policy: { ...stored, gates: { ...stored.gates, outcomes: [{ name: "resolved", margin: 0.02 }] } },
      expectedPolicyVersion: policyVersion }],
  ]);
  expect(f.lines.join(" ")).toContain("guardrails request-edit grd_demo");
  expect(f.lines.join(" ")).toContain("guardrails draft");
});

test("rejects ambiguous or invalid changes, old servers and missing versions without a write", async () => {
  const f = fixture();
  for (const args of [["rate", "0.3"], ["rate", "101%"], ["ratio", "10%"], ["runs", "4"], [score.key, "51"],
    [score.key, "3", "--use-shared"], ["ratio", "--use-shared"], [score.key, "stop", "--agent", "desk"],
    ["ratio", "1", "--project=a", "--project=b"]]) {
    await expect(f.run("set", ...args)).rejects.toThrow();
  }
  expect(f.patch()).toBeUndefined();
  await expect(fixture(new ApiError(404, "Not found")).run()).rejects.toThrow("does not support gates");
  await expect(fixture(page, { ...settings, policyVersion: undefined }).run("set", "ratio", "1")).rejects.toThrow("policy version");
});

test.each([403, 409])("preserves the server's %i refusal without retry", async status => {
  const error = new ApiError(status, status === 403 ? "Owner required" : "Policy changed");
  const f = fixture(page, settings, error);
  await expect(f.run("set", score.key, "5")).rejects.toBe(error);
  expect(f.requests.map(r => r.method)).toEqual(["GET", "GET", "PATCH"]);
});

test("policy show describes score limits and policy set preserves the array", async () => {
  const f = fixture();
  await runPolicy(["show"], f.request, line => f.lines.push(line));
  expect(f.lines).toContain('gates.limits (project) "reply:v2" = 3 points');
  await runPolicy(["set", "--goal", "Improve."], f.request, () => {});
  expect(f.patch()?.body).toEqual({ policy: { ...stored, goal: { text: "Improve." } }, expectedPolicyVersion: policyVersion });
});

test("policy set names the answers that the new rules lost, and saves them anyway", async () => {
  const kept = '- 2026-12-27, Mia (#3): "Is delivery free above 50?" Yes.';
  const lost = '- 2026-12-28, Mia (#12): "Are damaged final-sale items refunded?" Yes, in full.';
  const f = fixture(page, { ...settings, settings: { policy: { instructions: `# Rules\n- Be polite.\n${kept}\n${lost}\n` } } });
  const run = async (...args: string[]) => {
    f.lines.length = 0;
    await runPolicy(["set", ...args], f.request, line => f.lines.push(line));
    return f.lines;
  };
  expect(await run("--instructions", `# New rules\n* ${kept.slice(2).replace("above ", "above\n  ")}`)).toEqual([
    "Project policy saved.", "These answers are no longer in the business rules. To keep them, save the rules again with these lines:", lost,
  ]);
  expect(await run("--clear-instructions")).toEqual([expect.any(String), expect.any(String), kept, lost]);
  expect(await run(`--instructions=${lost}\r\n${kept}`)).toEqual(["Project policy saved."]);
  expect(await run("--goal", "Improve.")).toEqual(["Project policy saved."]);
  expect(f.requests.filter(r => r.method === "PATCH")).toHaveLength(4);
});

test("a new score appends without changing the shared margin or other overrides", async () => {
  const f = fixture(page, { ...settings, settings: { policy: { gates: { margin: 0.04, limits: [sibling] } } } });
  await f.run("set", score.name, "2.5");
  expect(f.patch()?.body).toEqual({ expectedPolicyVersion: policyVersion,
    policy: { gates: { margin: 0.04, limits: [sibling, { score: "reply:v2", margin: 0.025 }] } } });
});

test("preserves a stricter feedback requirement and refuses unknown settings", async () => {
  const feedback = { ...policy, setting: "feedback.gate", name: "Ratings" };
  const f = fixture({ ...page, gates: [feedback] }, { ...settings, effectivePolicy: { feedback: { gate: "require" } } });
  await f.run("set", "Ratings", "on");
  expect(f.patch()?.body).toEqual({ expectedPolicyVersion: policyVersion, policy: { ...stored, feedback: { gate: "require" } } });
  const unknown = fixture({ ...page, gates: [{ ...feedback, setting: "other.unrelated" }] });
  await expect(unknown.run("set", "Ratings", "on")).rejects.toThrow("no supported policy setting");
  expect(unknown.patch()).toBeUndefined();
});

test("project previews respect overrides and show when a passing result would stop or wait", async () => {
  const passed = { ...stopped, at: null, state: "live", results: [{ ...bad, verdict: "pass" }] };
  const f = fixture({ ...page, changes: [passed, { ...passed, title: "Testing", state: "testing" },
    { ...passed, title: "Has own limit", agent: "workflow:check" }] });
  await f.run("set", score.name, "6", "--dry-run");
  expect(f.lines.join("\n")).toMatch(/Shorter answers.*would have stopped here.*\nTesting.*would have waited for more data/);
  expect(f.lines.join(" ")).not.toContain("Has own limit");
  expect(f.patch()).toBeUndefined();
});

test("the selected agent uses its own rule and only sees relevant gates", async () => {
  const f = fixture({ ...page, gates: [score, { ...cost, agent: "harness:desk" }] });
  await f.run("--agent", "workflow:check");
  expect(f.lines.join(" ")).toContain("At most 1 point worse");
  expect(f.lines.join(" ")).not.toContain("Spend");
});

test("a guardrail hint preserves the selected project and never submits an approval", async () => {
  const f = fixture();
  await f.run("set", "rule", "stop", "--project", "demo");
  expect(f.lines.at(-1)).toContain(`guardrails request-edit grd_demo '{"status":"active"}' --project demo`);
  expect(f.requests.map(r => r.method)).toEqual(["GET"]);
});

test("the time an answer takes can go without a limit, for a project or for one agent", async () => {
  const speed = { ...cost, key: "latency", name: "Latency", limit: undefined, mode: "shown", setting: "gates.maxLatencyRatio",
    own: [{ agent: "workflow:check", limit: 2, mode: "stops" }] };
  const slow = { ...stopped, at: null, results: [{ key: speed.key, verdict: "pass", detail: "", measure: { kind: "max", value: 2.66 } }] };
  const none = { ...page, gates: [speed], changes: [slow, { ...slow, title: "Has own limit", agent: "workflow:check" }] };
  const f = fixture(none);
  await f.run();
  expect(f.lines).toEqual(["Cost", "  Latency · No limit"]);
  await f.run("show", speed.key);
  expect(f.lines).toContain("  Check (workflow:check) · At most 2× the live version");
  await f.run("set", speed.key, "1.5");
  expect(f.lines).toContain("Latency · Project · At most 1.5× the live version");
  expect(f.lines.join("\n")).toMatch(/Shorter answers.*would have stopped here/);
  expect(f.lines.join("\n")).not.toMatch(/Has own limit.*would/);
  expect(f.patch()?.body).toEqual({ policy: { ...stored, gates: { ...stored.gates, maxLatencyRatio: 1.5 } }, expectedPolicyVersion: policyVersion });

  const limited = { ...speed, limit: 1.5, mode: "stops", own: [{ agent: "harness:desk", mode: "shown" }] };
  const held = { ...slow, agent: "workflow:check", at: speed.key, results: [{ ...slow.results[0], verdict: "fail" }] };
  const g = fixture({ ...none, gates: [limited], changes: [held] });
  await g.run("--agent", "desk");
  expect(g.lines).toEqual(["Cost", "  Latency · No limit · 1 stopped or held"]);
  await g.run("show", speed.key);
  expect(g.lines).toContain("  Desk (harness:desk) · No limit");
  await g.run("set", speed.key, "none");
  expect(g.lines).toContain("Latency · Project · No limit");
  expect(g.lines.join("\n")).toMatch(/Shorter answers.*would have passed this gate/);
  expect(g.patch()?.body).toEqual({ policy: { ...stored, gates: { ...stored.gates, maxLatencyRatio: null } }, expectedPolicyVersion: policyVersion });
  await expect(g.run("set", speed.key, "never")).rejects.toThrow("or none");
  await expect(fixture().run("set", "runs", "none")).rejects.toThrow("non-negative limit");
});

test("without a cost ratio of the project's own, each agent's budget decides", async () => {
  const budget = { ...fixed, key: "budget", group: "cost", name: "Cost budget", set_by: "people", mode: "stops" };
  const f = fixture({ ...page, gates: [budget, { ...cost, limit: undefined, mode: "shown", own: [{ agent: "workflow:check", limit: 2, mode: "stops" }] }], changes: [] });
  await f.run();
  expect(f.lines).toEqual(["Cost", "  Cost budget · Each agent's own", "  Spend · The agent's budget"]);
  await f.run("set", "ratio", "1.5");
  expect(f.lines).toContain("Spend · Project · At most 1.5× the live version");
  const g = fixture();
  await g.run("set", "ratio", "none");
  expect(g.lines).toContain("Spend · Project · The agent's budget");
  expect(g.patch()?.body).toEqual({ policy: { ...stored, gates: { ...stored.gates, maxCostRatio: null } }, expectedPolicyVersion: policyVersion });
});
