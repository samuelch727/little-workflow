import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";

const origin = "https://little.example.test";
const key = "ldbm_synthetic_scoped_models";
const agent = "desk";
const who = { customer: "northwind", team: "sales", person: "u1" };
const scope = ["--agent", agent, "--for", "customer=northwind", "--for=team=sales", "--person", "u1"];
const before = {
  id: "add_model", kind: "model", name: "model", agent, who, state: "live",
  version: 1, liveVersion: 1, model: "example/large", reasoning: "high",
};
const fetch = vi.fn<typeof globalThis.fetch>();
const run = (...args: string[]) => main(["models", ...args]);
const cursor = "a1_0_1798603200123.125_" + "a".repeat(64);
const list = (additions: object[], nextCursor: string | null = null) => Response.json({ additions, nextCursor });
function sent(index: number) {
  const [target, init] = fetch.mock.calls[index]!;
  const url = new URL(String(target));
  expect(url.origin).toBe(origin);
  expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + key);
  expect(new Headers(init?.headers).get("x-littledb-project")).toBe("example");
  expect(init?.redirect).toBe("manual");
  return { url, method: init?.method, body: init?.body === undefined ? undefined : JSON.parse(String(init.body)) };
}
let output: string;
beforeEach(() => {
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", undefined);
  vi.stubEnv("LITTLEDB_API_KEY", undefined);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", key);
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_PROJECT", "example");
  fetch.mockReset();
  vi.stubGlobal("fetch", fetch);
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += chunk; return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test("creates a choice for the exact audience with the complete model id", async () => {
  const addition = { ...before, model: "example/Custom/XL", reasoning: "max" };
  fetch.mockResolvedValueOnce(list([])).mockResolvedValueOnce(Response.json({ addition }, { status: 201 }));
  await run("use", addition.model, ...scope, "--reasoning", "max", "--json");
  const read = sent(0);
  expect(read.url.pathname).toBe("/v1/additions");
  expect(read.url.searchParams.getAll("group")).toEqual(["customer:northwind", "team:sales"]);
  expect(Object.fromEntries(read.url.searchParams)).toMatchObject({ kind: "model", agent, person: "u1", exact: "true" });
  expect(read.method).toBe("GET");
  const write = sent(1);
  expect(write.url.pathname).toBe("/v1/additions");
  expect(write.method).toBe("POST");
  expect(write.body).toEqual({ kind: "model", agent, who, model: addition.model, reasoning: "max" });
  expect(JSON.parse(output)).toMatchObject({ action: "created", addition });
});

test.each([
  [["--reasoning", "none"], { reasoning: "none" }],
  [["example/small"], { model: "example/small" }],
] as const)("replaces the entire choice with %j and reports the previous choice", async (choice, body) => {
  const { model: _model, reasoning: _reasoning, ...row } = before;
  const addition = { ...row, version: 2, liveVersion: 2, ...body };
  fetch.mockResolvedValueOnce(list([], cursor)).mockResolvedValueOnce(list([before]))
    .mockResolvedValueOnce(Response.json({ addition }));
  await run("use", ...choice, ...scope);
  expect(sent(1).url.searchParams.get("cursor")).toBe(cursor);
  expect(sent(2)).toMatchObject({ url: { pathname: "/v1/additions/" + before.id }, method: "PATCH", body });
  expect(sent(2).body).toEqual(body);
  expect(output).toContain("Replaced example/large · reasoning high");
});

test("an exact create conflict re-reads the row and patches its choice", async () => {
  const { reasoning: _reasoning, ...row } = before;
  const changed = { ...row, model: "example/small", version: 2, liveVersion: 2 };
  fetch.mockResolvedValueOnce(list([]))
    .mockResolvedValueOnce(Response.json({ error: { code: "conflict", message: "An override exists already." } }, { status: 409 }))
    .mockResolvedValueOnce(list([before]))
    .mockResolvedValueOnce(Response.json({ addition: changed }));
  await run("use", changed.model, ...scope, "--json");
  expect(fetch.mock.calls.map((_, i) => sent(i).method)).toEqual(["GET", "POST", "GET", "PATCH"]);
  expect(JSON.parse(output)).toMatchObject({ action: "replaced", addition: changed, previous: { model: before.model, reasoning: before.reasoning } });
});

test("uses a person-only selector for a reasoning-only choice", async () => {
  const { model: _model, ...row } = before;
  const addition = { ...row, who: { person: "u1" }, reasoning: "default" };
  fetch.mockResolvedValueOnce(list([])).mockResolvedValueOnce(Response.json({ addition }, { status: 201 }));
  await run("use", "--agent", agent, "--person", "u1", "--reasoning", "default", "--json");
  expect(Object.fromEntries(sent(0).url.searchParams)).toEqual({ kind: "model", agent, person: "u1", exact: "true" });
  expect(sent(1).body).toEqual({ kind: "model", agent, who: { person: "u1" }, reasoning: "default" });
  expect(JSON.parse(output)).toMatchObject({ action: "created", addition });
});

test("default deletes the exact live override and is safe to repeat", async () => {
  fetch.mockResolvedValueOnce(list([before]))
    .mockResolvedValueOnce(Response.json({ addition: { ...before, state: "removed", liveVersion: null } }))
    .mockResolvedValueOnce(list([]));
  await run("use", "default", ...scope);
  expect(sent(1)).toMatchObject({ url: { pathname: "/v1/additions/" + before.id }, method: "DELETE", body: {} });
  expect(output).toContain("the agent's own model");
  output = "";
  await run("use", "default", ...scope, "--json");
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(JSON.parse(output)).toMatchObject({ action: "unchanged", who });
});

test("who lists one page, shows problems, and ends with the default", async () => {
  const addition = { ...before, problem: "The model is unavailable." };
  fetch.mockResolvedValueOnce(list([addition], cursor)).mockResolvedValueOnce(list([], null));
  await run("who", "--agent", agent);
  expect(output).toContain("customer=northwind, team=sales, person=u1");
  expect(output).toContain("example/large · reasoning high");
  expect(output).toContain("\n  The model is unavailable.\n");
  expect(output.trimEnd().split("\n").at(-1)).toBe("Everyone else uses the agent's own model.");
  expect(output).toContain("--cursor " + cursor);
  output = "";
  await run("who", "--agent", agent, "--cursor", cursor, "--json");
  expect(Object.fromEntries(sent(1).url.searchParams)).toEqual({ agent, kind: "model", cursor });
  expect(JSON.parse(output)).toEqual({ additions: [], nextCursor: null });
});

test("refuses mismatched and duplicate exact rows before writing", async () => {
  const broader = { ...before, who: { customer: "northwind" } };
  const otherAgent = { ...before, agent: "elsewhere" };
  for (const rows of [[broader], [otherAgent], [before, { ...before, id: "add_second" }]]) {
    fetch.mockResolvedValueOnce(list(rows));
    await expect(run("use", "default", ...scope)).rejects.toThrow("invalid addition response");
  }
  expect(fetch.mock.calls.map((_, i) => sent(i).method)).toEqual(["GET", "GET", "GET"]);
  expect(output).toBe("");
});

test("refuses unsafe response fields and keeps audience values out of errors", async () => {
  fetch.mockResolvedValueOnce(list([{ ...before, extra: key }]));
  await expect(run("who", "--agent", agent, "--json")).rejects.toThrow("invalid addition response");
  const customer = "secret value";
  for (const echoed of [customer, encodeURIComponent(customer), "secret+value"]) {
    fetch.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message: "Unknown audience " + echoed } }, { status: 400 }));
    await expect(run("use", "example/model", "--agent", agent, "--for", "customer=" + customer))
      .rejects.toThrow(/^LittleDB API returned HTTP 400\.$/);
  }
  fetch.mockResolvedValueOnce(list([])).mockResolvedValueOnce(Response.json({
    error: { code: "bad_request", message: "This model supports only low reasoning.", details: { who } },
  }, { status: 400 }));
  await expect(run("use", "example/model", ...scope, "--reasoning", "xhigh")).rejects.toThrow("This model supports only low reasoning.");
  expect(output).toBe("");
});

test.each([
  ["use", "example/model", ...scope, "--now"],
  ["use", "example/model", ...scope, "--branch", "dev"],
  ["use", "example/model", ...scope, "--message", "try it"],
  ["use", "example/model", ...scope, "-m", "try it"],
  ["use", "default", ...scope, "--reasoning", "medium"],
  ["use", ...scope],
  ["use", ...scope, "--reasoning", "bogus"],
  ["use", "--agent", agent, "--reasoning", "high"],
  ["use", "example/model", ...scope, "--for", "person=u2"],
  ["use", "example/model", "--agent", agent, "--for"],
  ["who", "--agent", agent, "--agent", "other"],
  ["who", "--agent", agent, "--cursor", "invalid token"],
  ["who", "--agent", agent, "--for", "customer=northwind"],
])("rejects invalid scoped arguments before access (%s %s)", async (...args) => {
  await expect(run(...args)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

test("top-level and models help include scoped use and who", async () => {
  for (const args of [["--help"], ["models", "--help"]]) {
    output = "";
    await main(args);
    expect(output).toContain("models use");
    expect(output).toContain("--for <group>=<value>");
    expect(output).toContain("models who --agent");
  }
  expect(fetch).not.toHaveBeenCalled();
});
