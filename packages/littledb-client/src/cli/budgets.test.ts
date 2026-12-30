import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";

const fetch = vi.fn<typeof globalThis.fetch>();
const month = {
  month: "2026-12", resetsAt: "2027-01-01T00:00:00.000Z", budgetUsd: 10, spentUsd: 1.1, reservedUsd: 0, automatic: "on", paused: false, reasons: [],
  tests: { budgetUsd: 20, spentUsd: 4.25, waiting: 1, agents: [{ subject: "harness:support", name: "Support", usd: 4.246, tests: 2 }, { subject: "harness:rates", name: "Rates", usd: 0.0042, tests: 1 }] },
};
let limits: Record<string, unknown> | undefined;

beforeEach(() => {
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("LITTLEDB_URL", "https://littledb.test");
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_test");
  vi.stubEnv("LITTLEDB_PROJECT", "fixture");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  limits = { ownSpendMonthUsd: 10, ownSpendDailyFloor: 3 };
  fetch.mockReset();
  fetch.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/usage/budget")) return Response.json(month);
    if (init?.method === "PATCH") return Response.json({});
    return Response.json({ settings: { limits }, defaults: { limits: { ownSpendPerActiveUser: null, ownSpendDailyFloor: 1 } } });
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const run = (...args: string[]) => main(["budgets", ...args]);
const output = () => vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
const written = () => fetch.mock.calls.filter(([, init]) => init?.method === "PATCH").map(([url, init]) => [String(url), JSON.parse(String(init!.body))]);

test("shows what the month's tests and reviews cost", async () => {
  await run();
  expect(output()).toBe([
    "This month, until 2027-01-01 (UTC)",
    "  Tests               $4.25 of $20.00, 1 waiting for room",
    "    Support           $4.25 for 2 tests",
    "    Rates             $0.0042 for 1 test",
    "  Reviews and judges  $1.10 of $10.00", "",
  ].join("\n"));
  vi.mocked(process.stdout.write).mockClear();
  await run("--json");
  expect(JSON.parse(output())).toEqual(month);
});

test("changes only the budgets that were named", async () => {
  await run("--tests", "50");
  await run("--reviews", "none", "--automatic", "paused");
  limits = undefined;
  await run("--tests", "0");
  expect(written()).toEqual([
    { ownSpendMonthUsd: 10, ownSpendDailyFloor: 3, ownSpendPerActiveUser: null, testsMonthUsd: 50 },
    { ownSpendMonthUsd: null, ownSpendDailyFloor: 3, ownSpendPerActiveUser: null, automatic: "paused" },
    { ownSpendDailyFloor: 1, ownSpendPerActiveUser: null, testsMonthUsd: 0 },
  ].map(value => ["https://littledb.test/v1/settings", { limits: value }]));
});

test("reads a server without a budget for tests, and doesn't try to set one there", async () => {
  const { tests: _tests, ...older } = month;
  fetch.mockImplementation(async () => Response.json({ ...older, budgetUsd: null, paused: true }));
  await run();
  expect(output()).toBe("This month, until 2027-01-01 (UTC)\n  Reviews and judges  $1.10, no limit\nAutomatic work waits for room in the budget.\n");
  await expect(run("--tests", "5")).rejects.toThrow("no budget for tests yet");
  expect(written()).toEqual([]);
});

test("shows LittleDB's own spend by day", async () => {
  const days = [{ date: "2025-01-01", totalUsd: 0.31, calls: 4, inputTokens: 900, outputTokens: 80, reviews: 0.3, reviewGate: 0, judges: 0.01, themes: 0, guardrails: 0, assistant: 0 }];
  fetch.mockImplementation(async () => Response.json({ days }));
  await run("--by-day", "--from", "2025-01-01", "--to", "2026-02-06");
  expect(output()).toBe("2025-01-01\t$0.31\t4 calls\n");
  vi.mocked(process.stdout.write).mockClear();
  await run("--by-day", "--json");
  expect(JSON.parse(output())).toEqual({ days });
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    "https://littledb.test/v1/usage/spend?byDay=true&from=2025-01-01&to=2026-02-06", "https://littledb.test/v1/usage/spend?byDay=true"]);
});

test.each([["--from", "2026-01-01"], ["--by-day", "--to", "2026-02-30"], ["--by-day", "--from", "2026-02-10", "--to", "2026-02-01"], ["--by-day", "--tests", "1"], ["extra"], ["--tests"], ["--tests", "-1"], ["--reviews", "x"], ["--automatic", "off"], ["--tests", "1", "--json"], ["--tests", "1", "--tests", "2"], ["--other"]])(
  "refuses %j before a request", async (...args) => {
    await expect(run(...args)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
