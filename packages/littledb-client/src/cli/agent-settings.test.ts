import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";
import { commandHint } from "./messages.js";

const fetch = vi.fn<typeof globalThis.fetch>();
const row = (key: string, label: string, text: string, changedBy: string, more: object = {}) =>
  ({ key, label, does: `What ${key} is for.`, text, notes: [], changedBy, ...more });
const settings = [
  row("contextPolicy", "Long conversations", "Compressed at 90%", "littledb"),
  row("contextPolicy.summaries", "Summaries", "On", "littledb"),
  row("budgetUsdPerAnswer", "Cost per answer", "$0.08", "asks", { value: 0.08, higher: "lets a dearer fix go live.", lower: "stops a dearer fix.", notes: ["set for this agent"] }),
  row("maxTurnSeconds", "Time per answer", "5 minutes", "person"),
];

beforeEach(() => {
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("LITTLEDB_URL", "https://littledb.test");
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_test");
  vi.stubEnv("LITTLEDB_PROJECT", "fixture");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  fetch.mockReset();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const run = (...args: string[]) => main(["agents", "settings", ...args]);
const output = () => vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
const requests = () => fetch.mock.calls.map(([url, init]) => [init?.method, String(url), ...(init?.body ? [JSON.parse(String(init.body))] : [])]);
const subject = "https://littledb.test/v1/subjects/harness%3Asupport";

test("lists an agent's settings by who changes them", async () => {
  fetch.mockResolvedValue(Response.json({ settings }));
  await run("support");
  expect(requests()).toEqual([["GET", `${subject}/settings`]]);
  expect(output()).toBe([
    "LittleDB changes these after its tests",
    "  Long conversations  Compressed at 90%  (contextPolicy)",
    "  Summaries           On  (contextPolicy.summaries)",
    "LittleDB asks you before it raises these",
    "  Cost per answer     $0.08  (budgetUsdPerAnswer)",
    "Only you change these",
    "  Time per answer     5 minutes  (maxTurnSeconds)",
    `What one is for: ${commandHint("agents settings support <setting>")}`, "",
  ].join("\n"));
});

test("explains one setting, and shows it as JSON", async () => {
  fetch.mockImplementation(async () => Response.json({ settings }));
  await run("support", "budgetUsdPerAnswer");
  expect(output()).toBe([
    "Cost per answer: $0.08  (budgetUsdPerAnswer)", "What budgetUsdPerAnswer is for.", "Higher: lets a dearer fix go live.",
    "Lower: stops a dearer fix.", "Now: set for this agent", "LittleDB asks you before it raises it.", "",
  ].join("\n"));
  vi.mocked(process.stdout.write).mockClear();
  await run("support", "contextPolicy", "--json");
  expect(JSON.parse(output())).toEqual(settings.slice(0, 2));
  await expect(run("support", "missing")).rejects.toThrow("support has no setting missing.");
});

test("sets the budget for an answer, or brings back the first one", async () => {
  fetch.mockResolvedValueOnce(Response.json({ budgetUsdPerAnswer: 0.2 })).mockResolvedValueOnce(Response.json({ budgetUsdPerAnswer: 0.08 }))
    .mockResolvedValueOnce(Response.json({ budgetUsdPerAnswer: null }));
  await run("support", "--budget", "0.2");
  await run("support", "--budget", "start");
  await run("support", "--budget", "start");
  expect(requests()).toEqual([0.2, null, null].map(budgetUsdPerAnswer => ["PUT", `${subject}/context`, { budgetUsdPerAnswer }]));
  expect(output()).toBe("An answer of support may cost $0.2 on average.\nAn answer of support may cost $0.08 on average.\n" +
    "support has no budget yet. LittleDB sets one from what its answers cost.\n");
});

test("sets the steps through LittleDB, which clears the live version's own limit", async () => {
  fetch.mockResolvedValueOnce(Response.json({ settings: { limits: { maxSteps: 40 } } })).mockResolvedValueOnce(Response.json({ settings: { limits: {} } }))
    .mockResolvedValueOnce(Response.json({ settings: { limits: { maxSteps: 40 } } }));
  await run("support", "--max-steps", "40");
  await run("support", "--max-steps", "none");
  expect(requests()).toEqual([40, null].map(maxSteps => ["PATCH", "https://littledb.test/v1/agents/support/settings", { limits: { maxSteps } }]));
  expect(output()).toBe("An answer of support may take 40 steps.\nAn answer of support has no step limit.\n");
  await expect(run("support", "--max-steps", "50")).rejects.toThrow("did not confirm the step limit");
});

test.each([
  [], ["../support"], ["support", "a", "b"], ["support", "--budget"], ["support", "--budget", "0"], ["support", "--budget", "-1"], ["support", "--budget", "0x10"],
  ["support", "--budget", "none"], ["support", "--max-steps", "1.5"], ["support", "--max-steps", "0"], ["support", "--budget", "0.1", "--max-steps", "x"],
  ["support", "--budget", "1", "--budget", "2"], ["support", "maxSteps", "--max-steps", "4"], ["support", "--json", "--budget", "1"], ["support", "--other"],
])("refuses %j before a request", async (...args) => {
  await expect(run(...args as string[])).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});
