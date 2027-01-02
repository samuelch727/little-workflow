import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";

const origin = "https://little.example.test";
const key = "ldbm_synthetic_model_fit";
const agent = "desk";
const project = "example";
const settingsPath = `/v1/subjects/harness:${agent}/model-fit`;
const fitId = "fit_example";
const fitPath = `/v1/model-fits/${fitId}`;
const who = { customer: "sample", team: "support", person: "fixture-person" };
const fit = {
  id: fitId, who, state: "asks", better: 2, same: 1, worse: 0,
  from: { model: "example/agent-model", reasoning: "low" },
  to: { model: "example/agent-model", reasoning: { custom: "deep" } },
  chats: 3, finishedAt: 1800000000000, note: "Ready for a decision.",
  progress: { done: 3, of: 3 }, answerUsd: { now: 0.01, next: 0.008 }, monthUsd: { now: 7, next: 5.6 },
  additionId: null, answeredBy: null, watch: null, back: null,
};
const settings = { mode: "ask", yes: "developer", each: "customer", may: [fit.to.model], maxCostRatio: 1.25 };
const overview = {
  settings, each: ["customer", "person"], now: { ...fit.from, levels: ["low", "high"] },
  models: [{ id: fit.to.model, costRatio: 0.8 }, { id: "example/unpriced", costRatio: null }],
  fits: [fit],
};
const detail = {
  agent, fit, before: [{ ...fit, id: "fit_previous", state: "stays" }],
  pairs: [
    {
      of: "fixture-turn", verdict: "better", asked: "Synthetic question",
      now: { traceId: "trace_now", answer: "Synthetic current answer\nSecond line", usd: 0.01 },
      next: { traceId: "trace_next", answer: "Synthetic candidate answer\u001b[2J\u202e", usd: 0.008 },
    },
  ],
};
const fetch = vi.fn<typeof globalThis.fetch>();
const run = (...args: string[]) => main(["models", "fit", ...args]);
const reply = (data: unknown, status = 200) => fetch.mockResolvedValueOnce(Response.json(data, { status }));
function sent(index = 0, slug = project) {
  const [target, init] = fetch.mock.calls[index]!;
  const url = new URL(String(target));
  const headers = new Headers(init?.headers);
  expect(url.origin).toBe(origin);
  expect(url.search).toBe("");
  expect(headers.get("authorization")).toBe("Bearer " + key);
  expect(headers.get("x-littledb-project")).toBe(slug);
  expect(init?.redirect).toBe("manual");
  return [init?.method, url.pathname, init?.body === undefined ? undefined : JSON.parse(String(init.body))];
}

let output: string;
let stderr: string;
beforeEach(() => {
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", undefined);
  vi.stubEnv("LITTLEDB_API_KEY", undefined);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", key);
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_PROJECT", project);
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
  output = "";
  stderr = "";
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += chunk; return true; });
  vi.spyOn(process.stderr, "write").mockImplementation(chunk => { stderr += chunk; return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("shows settings, models and an audience table with future mode, state and note strings", async () => {
  const data = {
    ...overview,
    settings: { ...settings, mode: "future-mode", maxCostRatio: null },
    fits: [{ ...fit, state: "waiting-for-votes", note: "A new service note." }],
  };
  reply(data);
  await run(agent);
  expect(sent()).toEqual(["GET", settingsPath, undefined]);
  for (const label of [
    "Mode: future-mode", "Who answers in ask mode: developer", "Compare for each: customer", "Maximum cost ratio: any", "customer, person",
    "Current model: example/agent-model · reasoning low", "Reasoning levels: low, high", "example/agent-model · 0.8×", "example/unpriced · unpriced",
    "example/agent-model · reasoning low → example/agent-model · reasoning custom:deep",
    "Audience", "customer=sample", "person=fixture-person", "waiting-for-votes", "A new service note.", "3/3",
  ]) expect(output).toContain(label);
  reply(data);
  output = "";
  await run(agent, "--json", "--project", "other");
  expect(sent(1, "other")).toEqual(["GET", settingsPath, undefined]);
  expect(JSON.parse(output)).toEqual(data);
});

test("shows a missing current choice in overview", async () => {
  const data = { ...overview, now: null };
  reply(data);
  await run(agent);
  expect(output).toContain("Current model: —");
  reply(data);
  output = "";
  await run(agent, "--json");
  expect(JSON.parse(output)).toEqual(data);
});

test.each([
  { flags: ["--mode", "off"], body: { mode: "off" } },
  { flags: ["--mode", "auto"], body: { mode: "auto" } },
  { flags: ["--yes", "developer"], body: { yes: "developer" } },
  { flags: ["--yes=app"], body: { yes: "app" } },
  { flags: ["--each", "person"], body: { each: "person" } },
  { flags: ["--may", "example/Other/Large", "--may=example/small"], body: { may: ["example/Other/Large", "example/small"] } },
  { flags: ["--max-cost", "1.25"], body: { maxCostRatio: 1.25 } },
  { flags: ["--max-cost=any"], body: { maxCostRatio: null } },
  { flags: ["--mode=ask", "--yes=app", "--each=customer", "--max-cost=1"], body: { mode: "ask", yes: "app", each: "customer", maxCostRatio: 1 } },
])("sends only provided settings with $flags", async ({ flags, body }) => {
  const changed = { settings: { ...settings, ...body } };
  reply(changed);
  await run(agent, ...flags, "--json");
  expect(sent()).toEqual(["PUT", settingsPath, body]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(output)).toEqual(changed);
});

test("starts exactly one comparison with all selectors and no paired answers in the receipt", async () => {
  const started = {
    ...fit, state: "picking", better: 0, same: 0, worse: 0, from: { model: fit.from.model }, to: null,
    chats: null, finishedAt: null, note: null, progress: null, answerUsd: { now: null, next: null }, monthUsd: null,
  };
  reply({ fit: { ...started, pairs: detail.pairs }, pairs: detail.pairs }, 201);
  await run(agent, "--for", "customer=sample", "--for=team=support", "--person", who.person, "--json");
  expect(sent()).toEqual(["POST", settingsPath + "s", { who }]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(output)).toEqual({ fit: started });
  expect(stderr).toBe("");
});

test("starts a comparison using only a person", async () => {
  const person = { person: who.person };
  reply({ fit: { ...fit, who: person, state: "testing" } }, 201);
  await run(agent, "--person", who.person);
  expect(sent()).toEqual(["POST", settingsPath + "s", { who: person }]);
  expect(output).toContain(fitId);
  expect(output).toContain("person=fixture-person");
});

test("only show renders the prompt and paired answers, with terminal controls escaped or omitted", async () => {
  reply(detail);
  await run("show", fitId);
  expect(sent()).toEqual(["GET", fitPath, undefined]);
  for (const label of [
    "fit_previous", "Pair fixture-turn · better", "Synthetic question", "Current · trace_now",
    "Synthetic current answer\n    Second line", "Candidate · trace_next", "Synthetic candidate answer", "Monthly cost: $7.00 → $5.60",
  ]) expect(output).toContain(label);
  expect(output).not.toMatch(/[\u001b\u202e]/u);
  reply(detail);
  output = "";
  await run("show", fitId, "--json");
  expect(sent(1)).toEqual(["GET", fitPath, undefined]);
  expect(output).not.toMatch(/[\u001b\u202e]/u);
  expect(JSON.parse(output)).toEqual(detail);
  expect(stderr).toBe("");
});

test("shows missing agent, undecided pairs and a switch with nullable costs", async () => {
  const comparison = {
    ...detail, agent: null, before: [],
    fit: {
      ...fit, answeredBy: "littledb", answerUsd: { now: null, next: null }, monthUsd: { now: 7, next: null },
      watch: { before: { answers: 9, complaints: 1, errors: 0, usd: 0.2 }, after: { answers: 11, complaints: 2, errors: 1, usd: null } },
      back: { at: 1800000001000, why: "worse" },
    },
    pairs: [{ ...detail.pairs[0], of: "fixture-undecided", verdict: "none", asked: null,
      now: { traceId: null, answer: null, usd: null }, next: { traceId: null, answer: null, usd: null } }],
  };
  reply(comparison);
  await run("show", fitId);
  expect(output).toMatch(/^Model fit\n/);
  for (const label of ["Answered by", "littledb", "Cost per answer: — → —", "Monthly cost: $7.00 → —",
    "Pair fixture-undecided · none", "Went back: worse outcomes"]) expect(output).toContain(label);
  expect(output.split("\n").filter(line => line.startsWith("Since the switch"))).toEqual([
    "Since the switch: answers 9 → 11, complaints 1 → 2, errors 0 → 1, cost $0.20 → —",
  ]);
  expect(output).not.toContain("Asked");
  reply(comparison);
  output = "";
  await run("show", fitId, "--json");
  expect(JSON.parse(output)).toEqual(comparison);
});

test("shows a price reversion and who answered, when watch data is unavailable", async () => {
  reply({ ...detail, fit: { ...fit, answeredBy: "app", back: { at: 1800000001000, why: "price" } } });
  await run("show", fitId);
  expect(output).toContain("Answered by");
  expect(output).toMatch(/fit_example[^\n]*\bapp\b/);
  expect(output).toContain("Went back: price");
  expect(output).not.toContain("Since the switch");
});

test.each([
  { action: "yes", route: fitPath + "/answer", body: { yes: true }, state: "live" },
  { action: "no", route: fitPath + "/answer", body: { yes: false }, state: "stays" },
  { action: "stop", route: fitPath + "/stop", body: undefined, state: "stopped" },
])("sends $action once without loading paired answers", async ({ action, route, body, state }) => {
  const updated = { ...fit, state };
  reply({ fit: updated, pairs: detail.pairs });
  await run(action, fitId, "--json");
  expect(sent()).toEqual(["POST", route, body]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(output)).toEqual({ fit: updated });
});

test("sends no on a live fit and yes after no to change the decision", async () => {
  const declined = { ...fit, state: "stays", additionId: null, answeredBy: "developer" };
  const restored = { ...fit, state: "live", additionId: "fixture-model-override", answeredBy: "developer" };
  reply({ fit: declined });
  await run("no", fitId, "--json");
  expect(sent()).toEqual(["POST", fitPath + "/answer", { yes: false }]);
  expect(JSON.parse(output)).toEqual({ fit: declined });
  reply({ fit: restored });
  output = "";
  await run("yes", fitId, "--json");
  expect(sent(1)).toEqual(["POST", fitPath + "/answer", { yes: true }]);
  expect(JSON.parse(output)).toEqual({ fit: restored });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test.each([
  { flags: [], body: { error: { code: "not_found", message: "No route for GET /v1/subjects/harness:support/model-fit" } } },
  { flags: ["--mode", "off"], body: { error: { code: "not_found", message: "Not found" } } },
  { flags: ["--for", "customer=acme"], body: { error: { code: "not_found", message: "Not found" } } },
])("reports that older servers lack model fits ($flags)", async ({ flags, body }) => {
  reply(body, 404);
  await expect(run(agent, ...flags)).rejects.toThrow(/^This LittleDB does not support model fits yet\.$/);
  expect(output).toBe("");
});

test.each([[], ["--mode", "off"], ["--for", "customer=acme"]])("names an agent that does not exist (%j)", async (...flags) => {
  for (const message of ["Harness or workflow not found", "Harness or workflow not found."]) {
    reply({ error: { code: "not_found", message } }, 404);
    await expect(run(agent, ...flags)).rejects.toThrow(`No agent "${agent}" in this project.`);
  }
  expect(output).toBe("");
});

test("says why an answer or a stop changes nothing", async () => {
  for (const message of [
    "Nothing waits for your answer here.", "It has ended already.",
    "The agent runs another model by now, so this comparison no longer counts. Start it again.",
  ]) {
    reply({ error: { code: "conflict", message } }, 409);
    await expect(run("yes", fitId)).rejects.toThrow(`LittleDB API returned HTTP 409 (conflict). ${message}`);
  }
  reply({ error: { code: "not_found", message: "This comparison is gone." } }, 404);
  await expect(run("show", fitId)).rejects.toThrow(/^No such model fit in this project\.$/);
  expect(output).toBe("");
});

test("shows a safe conflict reason and hides audiences, credentials and chat text in errors", async () => {
  const customer = "private fixture";
  const scope = [agent, "--for", "customer=" + customer, "--person", who.person, "--verbose"];
  const conflict = (message: string) => reply({ error: { code: "conflict", message, details: { who, pairs: detail.pairs } } }, 409);
  conflict("A model fit is already running. Wait for it to finish.");
  await expect(run(...scope)).rejects.toThrow(/HTTP 409 \(conflict\)\. A model fit is already running\. Wait for it to finish\./);
  for (const fragment of [customer, "private%20fixture", "private+fixture", who.person, key, "fixture@example.test", "who: {}"]) {
    conflict("Comparison already running for " + fragment);
    await expect(run(...scope)).rejects.toThrow(/^LittleDB API returned HTTP 409 \(conflict\)\. LittleDB could not start this model fit\.$/);
  }
  reply({ error: { code: "conflict", message: detail.pairs[0]!.now.answer } }, 409);
  await expect(run("stop", fitId, "--verbose")).rejects.toThrow(/^LittleDB API returned HTTP 409\.$/);
  expect(output).toBe("");
  expect(stderr).toBe("");
});

test("rejects malformed details without disclosing captured chat text", async () => {
  reply({ ...detail, pairs: [{ ...detail.pairs[0], next: { traceId: "trace_next" } }] });
  await expect(run("show", fitId, "--verbose")).rejects.toThrow(/^LittleDB returned an invalid model fit response\.$/);
  expect(output).toBe("");
  expect(stderr).toBe("");
});

test.each([
  { from: null },
  { from: { model: fit.from.model, reasoning: 128 } },
  { answerUsd: null },
  { monthUsd: 7 },
  { monthUsd: { now: null, next: null } },
])("rejects an invalid fit shape (%j)", async fields => {
  reply({ ...detail, fit: { ...fit, ...fields } });
  await expect(run("show", fitId)).rejects.toThrow(/^LittleDB returned an invalid model fit response\.$/);
  expect(output).toBe("");
});

test.each([{ of: 1 }, { verdict: null }])("rejects an invalid pair shape (%j)", async fields => {
  reply({ ...detail, pairs: [{ ...detail.pairs[0], ...fields }] });
  await expect(run("show", fitId)).rejects.toThrow(/^LittleDB returned an invalid model fit response\.$/);
  expect(output).toBe("");
});

test("does not print undeclared chat fields in settings or echoed credentials in fit output", async () => {
  reply({ ...overview, fits: [{ ...fit, pairs: detail.pairs }], pairs: detail.pairs });
  await run(agent, "--json");
  expect(JSON.parse(output)).toEqual(overview);
  output = "";
  reply({ ...overview, fits: [{ ...fit, note: key }] });
  await expect(run(agent, "--json")).rejects.toThrow(/^LittleDB returned an invalid model fit response\.$/);
  expect(output).toBe("");
});

test("refuses a receipt for another audience or ID", async () => {
  reply({ fit }, 201);
  await expect(run(agent, "--for", "customer=other")).rejects.toThrow(/^LittleDB returned an invalid model fit response\.$/);
  reply({ fit: { ...fit, id: "fit_elsewhere" } });
  await expect(run("yes", fitId)).rejects.toThrow(/^LittleDB returned an invalid model fit response\.$/);
  expect(output).toBe("");
});

test.each([
  [agent, "--mode", "future-mode"],
  [agent, "--yes", "littledb"],
  [agent, "--yes=developer", "--yes=app"],
  [agent, "--each", "customer=private"],
  [agent, "--may", "missing-provider"],
  [agent, "--max-cost", "NaN"],
  [agent, "--max-cost=-1"],
  [agent, "--max-cost", "0.999"],
  [agent, "--max-cost=0"],
  [agent, "--max-cost", ""],
  [agent, "--for", "customer=private", "--mode", "off"],
  [agent, "--for", "customer=private", "--yes=app"],
  [agent, "--for", "customer=private", "--for", "customer=other"],
  [agent, "--for", "person=private", "--person", "other"],
  [agent, "--for", "customer="],
  [agent, "--person", "private/other"],
  [agent, "--json", "--json"],
  ["show", "../private"],
  ["yes", fitId, "--for", "customer=private"],
])("rejects invalid arguments before accessing the API (%j)", async (...args) => {
  await expect(run(...args)).rejects.toThrow(/^(?!.*private).+$/s);
  expect(fetch).not.toHaveBeenCalled();
});

test.each(["show", "yes", "no", "stop"])("documents and accepts the qualified agent name %s", async name => {
  await expect(run(name)).rejects.toThrow("models fit harness:" + name);
  expect(fetch).not.toHaveBeenCalled();
  reply(overview);
  await run("harness:" + name, "--json");
  expect(sent()).toEqual(["GET", `/v1/subjects/harness:${name}/model-fit`, undefined]);
});

test("advertises model fits in CLI, models and fit help", async () => {
  for (const args of [["--help"], ["models", "--help"], ["models", "fit", "--help"]]) {
    output = "";
    await main(args);
    for (const action of ["show", "yes", "no", "stop"]) expect(output).toContain(`models fit ${action} <id>`);
    expect(output).toContain("--mode off|ask|auto");
    expect(output).toContain("--yes developer|app");
    expect(output).toContain("--max-cost <number|any>");
    expect(output).toContain("--json");
  }
  expect(output).toContain("harness:<slug>");
  expect(output).toContain("Use no on a live fit to remove its model override. Use yes after no to restore it.");
  expect(output).toContain("Use --max-cost 1 or higher");
  expect(fetch).not.toHaveBeenCalled();
});
