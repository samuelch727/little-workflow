import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./cli/main.js";
import { createLittleDB, littleDBFromEnv } from "./client.js";
import type { SpendQuery } from "./spend.js";

const fetch = vi.fn<typeof globalThis.fetch>();
const row = (org: string | null, user: string, usd: number) =>
  ({ key: `org=${org ?? ""}&user=${user}`, groups: { org, user }, people: 1, answers: 2, usd, ownKeyUsd: 0 });
const totals = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-30T01:20:00.000Z", by: ["org", "user"], names: ["org", "plan"], people: 2, answers: 6, usd: 6.5, ownKeyUsd: 0, shared: { usd: 1.2, ownKeyUsd: 0 } };
const pages = [
  { ...totals, rows: [row("acme", "amelia", 5.7), row("birch, inc", "amelia", 0.7995)], nextCursor: "1798593600000.1000" },
  { ...totals, rows: [row(null, "ann", 0.0005)], nextCursor: null },
];
const db = () => createLittleDB({ url: "https://littledb.test", apiKey: "synthetic", fetch });

beforeEach(() => {
  vi.stubGlobal("fetch", fetch);
  vi.stubEnv("LITTLEDB_URL", "https://littledb.test");
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_test");
  vi.stubEnv("LITTLEDB_PROJECT", "fixture");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  fetch.mockReset();
  fetch.mockImplementation(async url => Response.json(pages[new URL(String(url)).searchParams.has("cursor") ? 1 : 0]));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

const asked = (call = 0) => {
  const url = new URL(String(fetch.mock.calls[call]![0]));
  return [url.pathname, [...url.searchParams]];
};
const run = async (...args: string[]) => {
  vi.mocked(process.stdout.write).mockClear();
  await main(["spend", ...args]);
  return vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
};

test("db.spend() reads every page as one answer", async () => {
  const spend = await db().spend({ by: ["org", "user"], where: { plan: ["pro", null], org: "a&b=c" }, per: "month", from: "2026-12-01", to: new Date("2026-12-30T01:20:00Z") });
  expect(spend).toEqual({ ...totals, rows: pages.flatMap(page => page.rows) });
  const question = [["limit", "1000"], ["by", "org,user"], ["where", "plan:pro"], ["where", "plan:"], ["where", "org:a&b=c"], ["per", "month"], ["from", "2026-12-01"], ["to", "2026-12-30T01:20:00.000Z"]];
  expect([asked(0), asked(1)]).toEqual([["/v1/spend", question], ["/v1/spend", [...question, ["cursor", "1798593600000.1000"]]]]);
});

test("a row's key reads that row again", async () => {
  fetch.mockImplementation(async () => Response.json({ ...pages[1], shared: undefined }));
  await db().spend({ by: "user", key: "org=acme&user=amelia" });
  expect(asked()).toEqual(["/v1/spend", [["limit", "1000"], ["by", "user"], ["key", "org=acme&user=amelia"]]]);
});

test.each<[string, unknown]>([["an empty key", { key: "" }], ["a missing key", { key: undefined }], ["a missing value", { where: { org: undefined } }], ["no values", { where: { org: [] } }]])(
  "refuses %s, which would count every customer", async (_name, query) => {
    await expect(db().spend(query as SpendQuery)).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

test("never answers with a zero that LittleDB didn't send", async () => {
  await expect(littleDBFromEnv({}, {}).spend()).rejects.toMatchObject({ code: "no_key" });
  fetch.mockImplementation(async () => Response.json({}));
  await expect(db().spend()).rejects.toMatchObject({ code: "unexpected_response" });
  fetch.mockImplementation(async () => Response.json({ ...pages[0], nextCursor: "1.1" }));
  await expect(db().spend()).rejects.toMatchObject({ code: "unexpected_response" });
});

test("littledb spend shows a table", async () => {
  expect(await run("--by", "org,user", "--where", "plan=pro", "--where", "plan=", "--from", "2026-12-01")).toBe([
    "2026-12-01 00:00 to 2026-12-30 01:20 (UTC)",
    "org         user    people  answers    credits",
    "acme        amelia       1        2      $5.70",
    "birch, inc  amelia       1        2      $0.80",
    "(none)      ann          1        2  $0.000500",
    "total                    2        6      $6.50",
    "Tests and LittleDB's own work, in no row: $1.20", "",
  ].join("\n"));
  expect(asked()).toEqual(["/v1/spend", [["limit", "1000"], ["by", "org,user"], ["where", "plan:pro"], ["where", "plan:"], ["from", "2026-12-01"]]]);
});

test("the table has periods and the own key when there are any", async () => {
  const month = { ...row("acme", "amelia", 1), period: "2026-12", ownKeyUsd: 2 };
  fetch.mockImplementation(async () => Response.json({ ...totals, by: [], usd: 1, ownKeyUsd: 2, rows: [month], shared: { usd: 0, ownKeyUsd: 0 }, nextCursor: null }));
  expect(await run("--key", "org=acme&user=amelia", "--per", "month")).toBe([
    "2026-12-01 00:00 to 2026-12-30 01:20 (UTC)",
    "period   people  answers  credits  own key",
    "2026-12       1        2    $1.00    $2.00",
    "total         2        6    $1.00    $2.00",
    "Split it with --by org, plan, user, agent, model, purpose", "",
  ].join("\n"));
});

test("--csv and --json keep names and numbers exact", async () => {
  expect(await run("--by", "org,user", "--csv")).toBe([
    "org,user,key,people,answers,usd,own_key_usd",
    "acme,amelia,org=acme&user=amelia,1,2,5.7,0",
    '"birch, inc",amelia,"org=birch, inc&user=amelia",1,2,0.7995,0',
    ",ann,org=&user=ann,1,2,0.0005,0", "",
  ].join("\n"));
  expect(JSON.parse(await run("--by", "org,user", "--json"))).toEqual({ ...totals, rows: pages.flatMap(page => page.rows) });
});

test.each([["extra"], ["--by"], ["--by", "org", "--by", "user"], ["--where", "org"], ["--per", "week"], ["--csv", "--json"], ["--key", ""], ["--other"]])(
  "littledb spend refuses %j before a request", async (...args) => {
    await expect(run(...args)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
