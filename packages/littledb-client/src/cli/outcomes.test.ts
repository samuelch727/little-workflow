import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";

vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:os")>(),
  homedir: () => testHome,
}));

let testHome: string;
const origin = "https://outcomes.fixture.invalid";
const managementKey = "ldbm_synthetic_test";
const projectKey = "ldb_synthetic_test";
const project = "other-project";
const resolved = { type: "success", matureAfterHours: 72, missing: "zero" };
const retained = { type: "number", matureAfterHours: 0.5, missing: "unknown", better: "lower" };
const receipt = { id: "out_123", sessionKey: "session/a", revision: 0 };
const statsExample = {
  subject: "support",
  since: "2026-11-11T10:00:00.000Z",
  until: "2026-12-11T10:00:00.000Z",
  mixed_sessions: 3,
  versions: [
    { id: "ver_a", number: 12, sessions: 340, cost_usd: 41.2 },
    { id: "ver_b", number: 13, sessions: 95, cost_usd: 12.75 },
  ],
  outcomes: [
    {
      name: "resolved",
      definition: resolved,
      versions: [
        { id: "ver_a", matured: 300, counted: 300, unknown: 0, reported: 280, imputed: 20,
          mean: 0.71, cost_usd: 36, cost_per_session_usd: 0.12, successes: 213, cost_per_success_usd: 0.16901408450704225 },
        { id: "ver_b", matured: 60, counted: 60, unknown: 0, reported: 55, imputed: 5,
          mean: 0.8, cost_usd: 8.4, cost_per_session_usd: 0.14, successes: 48, cost_per_success_usd: 0.175 },
      ],
    },
    {
      name: "refund",
      definition: { type: "amount", matureAfterHours: 24, missing: "unknown", better: "lower", currency: "USD" },
      versions: [
        { id: "ver_a", matured: 320, counted: 290, unknown: 30, reported: 290, imputed: 0,
          mean: 4.5, cost_usd: 34.8, cost_per_session_usd: 0.12, total: 1305, currency: "USD", net_usd: 1270.2 },
        { id: "ver_b", matured: 70, counted: 0, unknown: 70, reported: 0, imputed: 0,
          mean: null, cost_usd: 0, cost_per_session_usd: null, total: 0, currency: "USD", net_usd: 0 },
      ],
    },
  ],
};

beforeEach(async () => {
  testHome = await mkdtemp(join(tmpdir(), "littledb-outcomes-"));
  for (const name of [
    "LITTLEDB_URL", "LITTLEDB_PROJECT", "LITTLEDB_API_KEY", "LITTLEDB_MANAGEMENT_KEY",
    "LITTLEDB_AGENTS_URL", "LITTLEDB_AGENTS_KEY", "npm_command",
  ]) vi.stubEnv(name, undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(testHome, { recursive: true, force: true });
});

async function loginFixture() {
  const directory = join(testHome, ".config", "littledb");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "config.json"), JSON.stringify({
    url: origin,
    agentsUrl: null,
    key: managementKey,
    project: { slug: "saved-project", name: "Saved Project" },
  }));
}

type Call = { method: string; path: string; body: unknown; authorization: string | null; project: string | null };
function fakeFetch(reply: (call: Call) => Response = () => { throw new Error("Unexpected fetch"); }) {
  const calls: Call[] = [];
  const fetch = vi.fn((url: string, init: RequestInit) => {
    expect(url.startsWith(origin + "/v1/")).toBe(true);
    expect(init.redirect).toBe("error");
    const headers = new Headers(init.headers);
    const call = {
      method: init.method!,
      path: url.slice(origin.length),
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
      authorization: headers.get("authorization"),
      project: headers.get("x-littledb-project"),
    };
    calls.push(call);
    return Promise.resolve(reply(call));
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, calls };
}

function stdout() {
  const lines: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((line) => {
    lines.push(String(line));
    return true;
  });
  return () => lines.join("");
}

const define = [
  "outcomes", "define", "resolved", "--type", "success", "--mature-after", "3d", "--missing", "zero",
];

test.each(["saved management key", "project key"])("uses the scoped wire routes for all six forms with a %s", async (auth) => {
  const key = auth === "project key" ? projectKey : managementKey;
  if (auth === "project key") {
    vi.stubEnv("LITTLEDB_URL", origin);
    vi.stubEnv("LITTLEDB_API_KEY", key);
  } else {
    await loginFixture();
  }
  const output = stdout();
  let definitions: Record<string, unknown> = { retained, resolved: { ...resolved, matureAfterHours: 1 } };
  const page = { outcomes: [], nextCursor: null, extra: "preserved in JSON" };
  const view = () => ({ project: { slug: project }, settings: { outcomes: definitions, other: true } });
  const { calls } = fakeFetch(({ method, path, body }) => {
    if (path === "/v1/settings") {
      if (method === "GET") return Response.json(view());
      definitions = (body as { outcomes: Record<string, unknown> }).outcomes;
      return Response.json({ ok: true, settings: { outcomes: definitions } });
    }
    if (method === "POST") return Response.json(receipt, { status: 201 });
    if (method === "DELETE") return Response.json({ removed: 1 });
    return Response.json(page);
  });
  const run = (...args: string[]) => main([...args, "--project", project]);

  await run("outcomes", "--json");
  expect(JSON.parse(output())).toEqual(view());
  await run(...define);
  expect(definitions).toEqual({ retained, resolved });
  await run("outcomes", "remove", "resolved");
  expect(definitions).toEqual({ retained });
  await run("outcomes", "add", "session/a", "resolved", "--value", "0", "--label", "pending",
    "--amount", "5.5", "--currency", "USD", "--at", "2026-12-09T01:02:03+05:30", "--provisional",
    "--id", "out_123", "--revision", "0", "--json");
  await run("outcomes", "list", "--session", "session/a", "--name", "resolved", "--since", "2026-12-01T00:00:00Z",
    "--until", "2026-12-09T00:00:00+01:00", "--limit", "200", "--cursor", "next+page=", "--json");
  await run("outcomes", "withdraw", "session/a", "out/123?#", "--revision", "2");

  expect(output()).toContain(JSON.stringify(receipt, null, 2));
  expect(output()).toContain(JSON.stringify(page, null, 2));
  expect(calls).toEqual([
    { method: "GET", path: "/v1/settings", body: undefined },
    { method: "GET", path: "/v1/settings", body: undefined },
    { method: "PATCH", path: "/v1/settings", body: { outcomes: { retained, resolved } } },
    { method: "GET", path: "/v1/settings", body: undefined },
    { method: "PATCH", path: "/v1/settings", body: { outcomes: { retained } } },
    { method: "POST", path: "/v1/sessions/session%2Fa/outcomes", body: {
      name: "resolved", value: 0, label: "pending", amount: 5.5, currency: "USD",
      occurredAt: "2026-12-09T01:02:03+05:30", final: false, id: "out_123", revision: 0,
    } },
    { method: "GET", path: "/v1/outcomes?session=session%2Fa&name=resolved&since=2026-12-01T00%3A00%3A00Z&until=2026-12-09T00%3A00%3A00%2B01%3A00&limit=200&cursor=next%2Bpage%3D", body: undefined },
    { method: "DELETE", path: "/v1/sessions/session%2Fa/outcomes/out%2F123%3F%23?revision=2", body: undefined },
  ].map((call) => ({ ...call, authorization: `Bearer ${key}`, project })));
});

test.each([["72", 72], ["72h", 72], ["3d", 72], ["0.5h", 0.5]])(
  "converts --mature-after %s to %d hours",
  async (duration, hours) => {
    await loginFixture();
    stdout();
    const { calls } = fakeFetch(({ method }) => Response.json(method === "GET" ? { settings: null } : { ok: true }));
    const args = [...define];
    args[args.indexOf("3d")] = duration;
    await main(args);
    expect(calls[1]?.body).toEqual({ outcomes: { resolved: { ...resolved, matureAfterHours: hours } } });
  },
);

test.each(["0", "-1", "3w", ""])("rejects --mature-after %j before fetching", async (duration) => {
  const { fetch } = fakeFetch();
  const args = [...define];
  args[args.indexOf("3d")] = duration;
  await expect(main(args)).rejects.toThrow("--mature-after");
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  { args: ["define", "pnl", "--type", "amount", "--mature-after", "1d", "--missing", "unknown"], error: "--type amount needs --currency" },
  { args: [...define.slice(1), "--currency", "USD"], error: "--currency requires --type amount" },
  { args: ["add", "sess_123", "resolved"], error: "--value or --label" },
  { args: ["add", "sess_123", "resolved", "--label", "sale", "--amount", "12"], error: "--amount needs --currency" },
  { args: ["add", "sess_123", "resolved", "--value", "Infinity"], error: "--value needs a finite number" },
  { args: ["add", "sess_123", "resolved", "--label", "sale", "--revision", "-1"], error: "--revision needs a nonnegative safe integer" },
  { args: ["add", "sess_123", "resolved", "--label", "sale", "--at", "24h"], error: "--at needs an RFC 3339 timestamp" },
  { args: ["list", "--since", "2026-02-30T00:00:00Z"], error: "--since needs an RFC 3339 timestamp" },
  { args: ["list", "--limit", "201"], error: "--limit needs an integer from 1 to 200" },
  { args: ["list", "--cursor"], error: "--cursor needs a value" },
  { args: ["withdraw", "..", "out_123"], error: "Session needs an ID" },
])("rejects invalid arguments before fetching ($error)", async ({ args, error }) => {
  const { fetch } = fakeFetch();
  await expect(main(["outcomes", ...args])).rejects.toThrow(error);
  expect(fetch).not.toHaveBeenCalled();
});

test("shows the existing names when removing an unknown definition and sends no PATCH", async () => {
  await loginFixture();
  const { calls } = fakeFetch(() => Response.json({ settings: { outcomes: { retained, resolved } } }));
  await expect(main(["outcomes", "remove", "missing"])).rejects.toThrow("Existing definitions: resolved, retained");
  expect(calls.map(({ method }) => method)).toEqual(["GET"]);
});

test("defines a named amount and sends an empty record when removing the last definition", async () => {
  await loginFixture();
  stdout();
  const amount = { type: "amount", matureAfterHours: 24, missing: "unknown", currency: "USD", better: "lower" };
  let settings = {};
  const { calls } = fakeFetch(({ method, body }) => {
    if (method === "GET") return Response.json({ settings });
    settings = body as object;
    return Response.json({ ok: true, settings });
  });
  await main(["outcomes", "define", "__proto__", "--type", "amount", "--mature-after", "1d", "--missing", "unknown",
    "--currency", "USD", "--better", "lower"]);
  await main(["outcomes", "remove", "__proto__"]);
  expect(calls.filter(({ method }) => method === "PATCH").map(({ body }) => body)).toEqual([
    { outcomes: { ["__proto__"]: amount } },
    { outcomes: {} },
  ]);
});

test("does not replace definitions if the server did not return a valid settings record", async () => {
  await loginFixture();
  const { calls } = fakeFetch(() => Response.json({ settings: { outcomes: [] } }));
  await expect(main(define)).rejects.toThrow("invalid outcome definitions record");
  expect(calls.map(({ method }) => method)).toEqual(["GET"]);
});

test.each([
  { action: "define", args: define, status: 409 },
  { action: "remove", args: ["outcomes", "remove", "resolved"], status: 412 },
])("reports a $status definition conflict for $action without another read or write", async ({ args, status }) => {
  await loginFixture();
  const { calls } = fakeFetch(({ method }) => method === "GET"
    ? Response.json({ settings: { outcomes: { retained, resolved } } })
    : Response.json({ error: { message: "Definitions changed." } }, { status }));
  await expect(main(args)).rejects.toThrow(`LittleDB ${status}: Definitions changed.`);
  expect(calls.map(({ method }) => method)).toEqual(["GET", "PATCH"]);
});

test("prints each 400 issue path and redacts the request key", async () => {
  await loginFixture();
  const { fetch } = fakeFetch(() => Response.json({
    error: {
      message: "Invalid outcome",
      details: [
        { path: "outcomes.0.name", message: "Invalid outcome" },
        { path: "outcomes.0.currency", message: `Unsupported currency (${managementKey})` },
      ],
    },
  }, { status: 400 }));
  await expect(main(["outcomes", "add", "sess_123", "resolved", "--value", "1"])).rejects.toThrow(
    "LittleDB 400: Invalid outcome\n  outcomes.0.name: Invalid outcome\n  outcomes.0.currency: Unsupported currency ([redacted])",
  );
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("lists an unmatched outcome, converts ages and prints the continuation cursor using GET only", async () => {
  await loginFixture();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-09T07:00:00Z"));
  const output = stdout();
  const { calls } = fakeFetch(() => Response.json({
    outcomes: [{
      occurredAt: "2026-12-08T12:00:00Z", sessionKey: "sess_123", name: "pnl", value: 0,
      label: "closed", amount: 41, currency: "USD", final: false, matched: false,
    }],
    nextCursor: "page+one=",
  }));
  await main(["outcomes", "list", "--since", "7d", "--until", "12h"]);
  expect(calls.map(({ method, path }) => [method, path])).toEqual([
    ["GET", "/v1/outcomes?since=2026-12-02T07%3A00%3A00.000Z&until=2026-12-08T19%3A00%3A00.000Z"],
  ]);
  expect(output()).toContain("2026-12-08T12:00:00Z\tsess_123\tpnl\t0\t41 USD\tno\tunmatched");
  expect(output()).toContain("Continue with --cursor 'page+one=' and the same filters.");
});

test("shows a one-line hint when there are no definitions and advertises the outcome commands", async () => {
  await loginFixture();
  const output = stdout();
  const { fetch } = fakeFetch(() => Response.json({ settings: {} }));
  await main(["outcomes"]);
  expect(output()).toBe("No outcome definitions. Use littledb outcomes define to add one.\n");
  await main(["help"]);
  await main(["outcomes", "--help"]);
  for (const action of ["define", "remove", "add", "list", "stats", "withdraw"]) {
    expect(output()).toContain(`littledb outcomes ${action}`);
    await main(["outcomes", action, "--help"]);
  }
  expect(output()).toContain("--project <slug>");
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("reports stale add and withdrawal receipts without retrying either write", async () => {
  await loginFixture();
  const output = stdout();
  const { calls } = fakeFetch(({ method }) => Response.json(method === "POST"
    ? { ...receipt, stale: true, revision: 2 }
    : { removed: 0, stale: true, revision: 2 }));
  await main(["outcomes", "add", "session/a", "resolved", "--value", "1"]);
  await main(["outcomes", "withdraw", "session/a", "out_123"]);
  expect(output()).toBe("out_123 stale\nout_123 stale\n");
  expect(calls.map(({ method }) => method)).toEqual(["POST", "DELETE"]);
});

const statsUsage = "outcomes stats <agent> [--days <n>] [--json]";
const statsWindow = "support from 2026-11-11T10:00:00.000Z to 2026-12-11T10:00:00.000Z";
const statsSummary = [`Outcome statistics for ${statsWindow}`, "VERSION\tSESSIONS\tCOST", "v12\t340\t$41.20", "v13\t95\t$12.75"];
const outcomeColumns = "VERSION\tMATURED\tCOUNTED\tREPORTED\tIMPUTED\tUNKNOWN\tMEAN\tCOST\tPER SESSION";

test.each([
  { args: ["support"], query: "subject=support" },
  { args: ["support/a b+?#"], query: "subject=support%2Fa+b%2B%3F%23" },
  { args: ["sub_01aaaaaaaaaaaaaaaaaaaaaaaa", "--days", "90"], query: "subject=sub_01aaaaaaaaaaaaaaaaaaaaaaaa&days=90" },
  { args: ["support", "--days", "00099999999999999999999999999999999999999"],
    query: "subject=support&days=00099999999999999999999999999999999999999" },
])("stats sends one scoped GET with $query and prints the unchanged JSON", async ({ args, query }) => {
  await loginFixture();
  const output = stdout();
  const response = { ...statsExample, extra: { present: true } };
  const { calls } = fakeFetch(() => Response.json(response));
  await main(["outcomes", "stats", ...args, "--json", "--project", project]);
  expect(calls).toEqual([{
    method: "GET", path: `/v1/stats/outcomes?${query}`, body: undefined,
    authorization: `Bearer ${managementKey}`, project,
  }]);
  expect(JSON.parse(output())).toEqual(response);
});

test.each([["0"], ["-3"], ["1.5"], ["abc"], [""], []])(
  "stats rejects an invalid or missing --days value (%j) before fetching",
  async (...days) => {
    const { fetch } = fakeFetch();
    await expect(main(["outcomes", "stats", "support", "--days", ...days])).rejects.toThrow(
      "--days needs a positive whole number.",
    );
    expect(fetch).not.toHaveBeenCalled();
  },
);

test("stats prints the plan example in version and outcome order", async () => {
  await loginFixture();
  const output = stdout();
  const { fetch } = fakeFetch(() => Response.json(statsExample));
  await main(["outcomes", "stats", "support"]);
  expect(output()).toBe([
    ...statsSummary,
    "Sessions that used more than one version and are counted under none: 3.",
    "resolved (success, matures after 72h, missing: zero)",
    `${outcomeColumns}\tSUCCESSES\tPER SUCCESS`,
    "v12\t300\t300\t280\t20\t0\t71.0%\t$36.00\t$0.12\t213\t$0.17",
    "v13\t60\t60\t55\t5\t0\t80.0%\t$8.40\t$0.14\t48\t$0.17",
    "refund (amount, matures after 24h, missing: unknown, lower is better, USD)",
    `${outcomeColumns}\tTOTAL\tNET`,
    "v12\t320\t290\t290\t0\t30\t4.5\t$34.80\t$0.12\t$1305.00 USD\t$1270.20",
    "v13\t70\t0\t0\t0\t70\t—\t$0.00\t—\t$0.00 USD\t$0.00",
    "Outcome costs cover counted sessions, including sessions counted as zero. Cost per success includes the cost of failures.",
    "",
  ].join("\n"));
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("stats uses currency codes, escapes names and prints just the applicable columns", async () => {
  await loginFixture();
  const output = stdout();
  const row = {
    id: "ver_a", matured: 2, counted: 2, reported: 2, imputed: 0, unknown: 0,
    mean: 3.456789, cost_usd: 0.00001, cost_per_session_usd: 0.000005,
  };
  fakeFetch(() => Response.json({
    ...statsExample, mixed_sessions: 0, versions: statsExample.versions.slice(0, 1),
    outcomes: [
      { name: "refund\tEUR\n", definition: { ...statsExample.outcomes[1]!.definition, currency: "EUR" },
        versions: [{ ...row, total: 6.913578, currency: "EUR" }] },
      { name: "retained", definition: retained, versions: [row] },
    ],
  }));
  await main(["outcomes", "stats", "support"]);
  expect(output()).toContain([
    "refund\\tEUR\\n (amount, matures after 24h, missing: unknown, lower is better, EUR)",
    `${outcomeColumns}\tTOTAL`,
    "v12\t2\t2\t2\t0\t0\t3.4568\t$0.000010\t$0.000005\t6.913578 EUR",
    "retained (number, matures after 0.5h, missing: unknown, lower is better)",
    outcomeColumns,
    "v12\t2\t2\t2\t0\t0\t3.4568\t$0.000010\t$0.000005\n",
  ].join("\n"));
  expect(output()).not.toContain("Sessions that used more than one version");
});

test.each([
  { versions: [], outcomes: [], mixed_sessions: 3, lines: [`No versions ran for ${statsWindow}.`] },
  { versions: statsExample.versions, outcomes: [], mixed_sessions: 0,
    lines: [...statsSummary, "No outcome definitions. Use littledb outcomes define to add one."] },
])("stats prints the expected empty result", async ({ lines, ...empty }) => {
  await loginFixture();
  const output = stdout();
  fakeFetch(() => Response.json({ ...statsExample, ...empty }));
  await main(["outcomes", "stats", "support"]);
  expect(output()).toBe(lines.join("\n") + "\n");
});

test.each([{ versions: [], outcomes: null }, { outcomes: [] }])(
  "stats rejects a response without both lists and passes it through in JSON mode (%j)",
  async (incomplete) => {
    await loginFixture();
    const output = stdout();
    fakeFetch(() => Response.json(incomplete));
    await expect(main(["outcomes", "stats", "support"])).rejects.toThrow("LittleDB did not return outcome statistics.");
    expect(output()).toBe("");
    await main(["outcomes", "stats", "support", "--json"]);
    expect(JSON.parse(output())).toEqual(incomplete);
  },
);

test("stats refuses an unknown flag and a missing agent with usage before fetching", async () => {
  const { fetch } = fakeFetch();
  await expect(main(["outcomes", "stats", "support", "--limit", "3"])).rejects.toThrow(
    `Unknown outcomes flag --limit.\nUsage: littledb ${statsUsage} [--project <slug>]`,
  );
  await expect(main(["outcomes", "stats"])).rejects.toThrow(`Usage: littledb ${statsUsage} [--project <slug>]`);
  expect(fetch).not.toHaveBeenCalled();
});

test.each([["help"], ["outcomes", "--help"], ["outcomes", "stats", "--help"]])(
  "stats appears in help for %j",
  async (...args) => {
    const output = stdout();
    const { fetch } = fakeFetch();
    await main(args);
    expect(output()).toContain(statsUsage);
    expect(fetch).not.toHaveBeenCalled();
  },
);

test.each([
  [404, "Unknown subject."], [403, "This key requires read scope."],
])("stats surfaces the server's %d refusal without retrying", async (status, message) => {
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_API_KEY", projectKey);
  const { fetch } = fakeFetch(() => Response.json({ error: { message } }, { status }));
  await expect(main(["outcomes", "stats", "support"])).rejects.toThrow(`LittleDB ${status}: ${message}`);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("passes through project and session refusals without a fallback write", async () => {
  await loginFixture();
  vi.stubEnv("LITTLEDB_API_KEY", projectKey);
  vi.stubEnv("LITTLEDB_URL", origin);
  const { calls } = fakeFetch(({ method }) => Response.json({
    error: { message: method === "POST" ? "This key belongs to another project." : "Outcome not found." },
  }, { status: method === "POST" ? 403 : 404 }));
  await expect(main(["outcomes", "add", "sess_123", "resolved", "--value", "1", "--project", project])).rejects.toThrow("403");
  await expect(main(["outcomes", "withdraw", "different-session", "out_123"])).rejects.toThrow("404");
  expect(calls.map(({ method, path, project, authorization }) => [method, path, project, authorization])).toEqual([
    ["POST", "/v1/sessions/sess_123/outcomes", "other-project", `Bearer ${projectKey}`],
    ["DELETE", "/v1/sessions/different-session/outcomes/out_123", null, `Bearer ${projectKey}`],
  ]);
});

test("refuses an origin override for a saved key before it can reach a service", async () => {
  await loginFixture();
  const { fetch } = fakeFetch();
  await expect(main(["outcomes", "list", "--url", "https://another.fixture.invalid"])).rejects.toThrow("You are signed in to");
  expect(fetch).not.toHaveBeenCalled();
});
