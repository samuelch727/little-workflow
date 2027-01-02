import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";
import { createHmac, hkdfSync } from "node:crypto";
import { build } from "esbuild";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../../test/cli-bundle-timeout.js";
import { paramsRefreshRoute, sendAgentEvent, shareWorkflow, signUserToken, turnCallbackRoute } from "./index.js";

// Synthetic SHA-384 vectors using the same claims as plan #348 vectors 1 and 3.
const secret = "test-user-secret-not-a-real-one";
const chatVector = "lut4.eyJzdWIiOiJ1c2VyLTEiLCJhdWQiOiJzdXBwb3J0LW1haW4iLCJpYXQiOjE3OTUwMDAwMDAsImV4cCI6MTc5NTAwMDMwMH0.URrSk6QlPPDRr9wT3M9u5bgvaKNRlEkcINng6xoUFwxrhVCw41XO8QKtqnTTj6Pu";
const deleteVector = "lut4.eyJzdWIiOiJ1c2VyLTEiLCJhdWQiOiJzdXBwb3J0LW1haW4iLCJpYXQiOjE3OTUwMDAwMDAsImV4cCI6MTc5NTAwMDA2MCwianRpIjoianRpLTAwMDAwMDAxIiwidXNlIjoiZGVsZXRlIiwib3AiOiJvcC0wMDAwMDAwMSJ9.nAi7tHYcZKqUl73n6FhTFZr-zqjCc015hIqfauYOqWyJz_Yp9QDZZcKO_YbrLifG";
const nowSeconds = 1_795_000_000;
const options = { user: "user-1", connection: "support-main" };
const deletion = {
  ...options,
  expiresInSeconds: 60,
  jti: "jti-00000001",
  use: "delete" as const,
  op: "op-00000001",
};
const invalidClaims = /^Invalid lut4 token claims\.$/;

// Public fixture shared with python/littledb/tests/test_server.py.
const refreshFixture = JSON.parse(readFileSync(new URL("../../../wire/v1/params-refresh-vector.json", import.meta.url), "utf8")) as {
  secret: string; body: string; timestamp: string; signature: string;
};

function refreshSignature(body: string, timestamp = refreshFixture.timestamp) {
  const key = hkdfSync("sha384", refreshFixture.secret, "", "littledb/user-token/params-refresh/v1", 48);
  return "sha384=" + createHmac("sha384", Buffer.from(key)).update(`${timestamp}.${body}`).digest("hex");
}

function refreshRequest({ body = refreshFixture.body, timestamp = refreshFixture.timestamp, signature = refreshFixture.signature } = {}) {
  return new Request("https://developer.fixture.invalid/refresh", {
    method: "POST", body,
    headers: { "x-littledb-timestamp": timestamp, "x-littledb-signature": signature },
  });
}

describe("paramsRefreshRoute", () => {
  it("verifies the shared fixture with an overlapping key and binds the reply to the request", async () => {
    expect(refreshSignature(refreshFixture.body) === refreshFixture.signature).toBe(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(nowSeconds * 1000);
    try {
      const context = { user: "user-fixture-雪", connection: "lc_fixture", chatId: "chat-fixture", reason: "tool" };
      const handler = vi.fn(() => ({ user: "ignored-user", connection: "ignored-connection", expiresInSeconds: 90 }));
      const response = await paramsRefreshRoute(["other-public-fixture", refreshFixture.secret], handler)(refreshRequest());
      expect(handler).toHaveBeenCalledExactlyOnceWith(context);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const expected = await signUserToken(refreshFixture.secret, { ...context, expiresInSeconds: 90 }, nowSeconds);
      expect((await response.json()).token === expected).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  it("answers signed out for null", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue((nowSeconds + 300) * 1000);
    try {
      const body = refreshFixture.body.replace('"tool"', '"turn-start"');
      const handler = vi.fn(() => null);
      const response = await paramsRefreshRoute(refreshFixture.secret, handler)(refreshRequest({ body, signature: refreshSignature(body) }));
      expect(handler).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "turn-start" }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ signedOut: true });
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps handler errors out of the response", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(nowSeconds * 1000);
    try {
      const response = await paramsRefreshRoute(refreshFixture.secret, () => {
        throw new Error("synthetic application detail");
      })(refreshRequest());
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("");
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ["bad signature", () => refreshRequest({ signature: "sha384=" + "0".repeat(96) }), 0],
    ["old timestamp", () => refreshRequest(), 301],
    ["future timestamp", () => refreshRequest(), -301],
    ["changed raw body", () => refreshRequest({ body: refreshFixture.body + "\n" }), 0],
    ["wrong method", () => new Request("https://developer.fixture.invalid/refresh"), 0],
    ["invalid payload", () => {
      const body = '{"reason":"turn-start"}';
      return refreshRequest({ body, signature: refreshSignature(body) });
    }, 0],
  ] as const)("rejects a %s with no detail", async (_name, request, age) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue((nowSeconds + age) * 1000);
    try {
      const handler = vi.fn(() => null);
      const response = await paramsRefreshRoute(refreshFixture.secret, handler)(request());
      expect(response.status).toBe(401);
      expect(await response.text()).toBe("");
      expect(handler).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });
});

describe("turnCallbackRoute", () => {
  const turn = {
    id: "turn-fixture", chatId: "main", status: "completed", reply: "Two orders are late.",
    version: { agent: "support", branch: "main", id: "dep_fixture", number: 3, production: true },
    startedBy: { kind: "trigger", id: "orders" }, user: "user-1",
  };
  function callbackRequest(payload: unknown, { age = 0, info = "turn-callback" } = {}) {
    const body = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000) - age);
    const key = Buffer.from(hkdfSync("sha384", secret, "", `littledb/user-token/${info}/v1`, 48));
    const signature = "sha384=" + createHmac("sha384", key).update(`${timestamp}.${body}`).digest("hex");
    return new Request("https://developer.fixture.invalid/acted", {
      method: "POST", body, headers: { "x-littledb-timestamp": timestamp, "x-littledb-signature": signature },
    });
  }

  it("hands a verified turn to the backend, also with an overlapping secret", async () => {
    const handler = vi.fn();
    const route = turnCallbackRoute(["other-public-fixture", secret], handler);
    expect((await route(callbackRequest(turn))).status).toBe(204);
    const { reply: _reply, user: _user, ...rest } = turn;
    const waiting = { ...rest, status: "waiting", startedBy: { kind: "schedule", id: "monday" } };
    expect((await route(callbackRequest(waiting))).status).toBe(204);
    expect(handler.mock.calls).toEqual([[turn], [waiting]]);
  });

  it("asks for another try when the backend fails", async () => {
    const response = await turnCallbackRoute(secret, async () => { throw new Error("synthetic application detail"); })(callbackRequest(turn));
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("");
  });

  it.each([
    ["an old timestamp", () => callbackRequest(turn, { age: 301 })],
    ["a request signed for the parameter refresh", () => callbackRequest(turn, { info: "params-refresh" })],
    ["a completed turn without its reply", () => callbackRequest({ ...turn, reply: undefined })],
    ["a turn without its starter", () => callbackRequest({ ...turn, startedBy: undefined })],
    ["a wrong method", () => new Request("https://developer.fixture.invalid/acted")],
  ] as const)("refuses %s", async (_name, request) => {
    const handler = vi.fn();
    const response = await turnCallbackRoute(secret, handler)(request());
    expect(response.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });
});

it("signs the exact event bytes and surfaces a retryable response without following redirects", async () => {
  const event = { id: "synthetic-event", event: "stock.updated", data: { count: 5 }, userToken: "synthetic-proof" };
  const response = await sendAgentEvent("https://agents.example/c/lc_fixture/", secret, event, {
    fetch: async (input, init) => {
      const request = new Request(input, init);
      const body = await request.text();
      const timestamp = request.headers.get("x-littledb-timestamp");
      const digest = createHmac("sha384", secret).update(`${timestamp}.${body}`).digest("hex");
      expect(request.url).toBe("https://agents.example/c/lc_fixture/webhooks/http");
      expect(request.redirect).toBe("manual");
      expect(JSON.parse(body)).toEqual(event);
      expect(request.headers.get("x-littledb-signature")).toBe(`sha384=${digest}`);
      return new Response(null, { status: 503, headers: { "Retry-After": "7" } });
    },
  });
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("7");
});

it("shares a workflow with a token that is good for that only", async () => {
  const requests: Request[] = [];
  const send = (connection: string, share: Partial<Parameters<typeof shareWorkflow>[2]> = {}) => shareWorkflow(connection, secret,
    { user: "user-1", groups: { team: "office" }, name: "Mei", workflow: "monday_briefing", people: { team: "office" }, ...share },
    { fetch: async (input, init) => { requests.push(new Request(input, init)); return Response.json({ shared: null }); } });
  expect((await send("https://agents.example/c/lc_fixture/")).status).toBe(200);
  await send("https://agents.example/c/lc_fixture", { people: "everyone", across: ["team"], agents: ["desk"] });
  expect(requests.map(({ url, method, redirect }) => [url, method, redirect])).toEqual(
    Array(2).fill(["https://agents.example/c/lc_fixture/workflows/monday_briefing/share", "POST", "manual"]));
  expect(await Promise.all(requests.map(request => request.json()))).toEqual([
    { people: { team: "office" }, agents: [] }, { people: "everyone", across: ["team"], agents: ["desk"] }]);
  const claims = JSON.parse(Buffer.from(requests[0]!.headers.get("x-little-user")!.split(".")[1]!, "base64url").toString()) as Record<string, number>;
  expect(claims).toMatchObject({ sub: "user-1", aud: "lc_fixture", use: "share", keys: { team: "office" }, name: "Mei" });
  expect(claims.exp! - claims.iat!).toBe(60);
  await expect(send("https://agents.example/other")).rejects.toThrow(invalidClaims);
  await expect(send("https://agents.example/c/lc_fixture", { keys: { team: "office" } } as never)).rejects.toThrow("Pass groups instead of keys.");
  await expect(signUserToken(secret, { ...options, use: "share", params: {} })).rejects.toThrow(invalidClaims);
});

it.each([
  ["sendAgentEvent", "/webhooks/http", (url: string, fetch: typeof globalThis.fetch) =>
    sendAgentEvent(url, secret, { id: "synthetic-event", event: "stock.updated", data: null }, { fetch })],
  ["shareWorkflow", "/workflows/monday_briefing/share", (url: string, fetch: typeof globalThis.fetch) =>
    shareWorkflow(url, secret, { user: "user-1", workflow: "monday_briefing", people: "everyone" }, { fetch })],
] as const)("uses Worker-compatible fetch and returns redirects from %s without following them", async (_name, path, send) => {
  const connection = "https://agents.example/c/lc_fixture";
  const location = "https://elsewhere.example/redirect";
  for (const response of [new Response(), Response.redirect(location, 307)]) {
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      if (init?.redirect === "error") throw new TypeError("Invalid redirect value.");
      return response;
    });

    const result = await send(connection, fetch);
    expect(result).toBe(response);
    expect(result.ok).toBe(response.status === 200);
    expect(result.headers.get("location")).toBe(response.status === 307 ? location : null);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(new URL(`${connection}${path}`), expect.objectContaining({ redirect: "manual" }));
  }
});

describe("signUserToken", () => {
  // Compare equality without printing the tokens on failure.
  it("matches the fixed-clock default chat vector", async () => {
    expect(await signUserToken(secret, options, nowSeconds) === chatVector).toBe(true);
  });

  it("matches the same chat vector with the defaults specified explicitly", async () => {
    const explicit = { ...options, use: "chat" as const, expiresInSeconds: 300 };
    expect(await signUserToken(secret, explicit, nowSeconds) === chatVector).toBe(true);
  });

  it("matches the fixed-clock deletion vector", async () => {
    expect(await signUserToken(secret, deletion, nowSeconds) === deleteVector).toBe(true);
  });

  it("keeps explicit undefined params byte-compatible for chat and deletion", async () => {
    expect(await signUserToken(secret, { ...options, params: undefined }, nowSeconds) === chatVector).toBe(true);
    expect(await signUserToken(secret, { ...deletion, params: undefined }, nowSeconds) === deleteVector).toBe(true);
  });

  it("refuses params on a deletion token", async () => {
    await expect(signUserToken(secret, { ...deletion, params: {} }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  const cyclic: Record<string, unknown> = {};
  cyclic.nested = [cyclic];
  const invalidParams: [string, unknown][] = [
    ["null", null], ["a string", "{}"], ["an array", []], ["a date", new Date(0)],
    ["an object with a custom prototype", Object.create({ inherited: true })],
    ["a nested date", { value: new Date(0) }], ["a non-finite number", { value: [Infinity] }],
    ["NaN", { value: NaN }], ["a bigint", { value: 1n }], ["a function", { value: () => {} }],
    ["a symbol", { value: Symbol() }], ["a symbol key", { [Symbol()]: true }],
    ["a cycle", cyclic], ["undefined in an array", { value: [undefined] }], ["a sparse array", { value: Array(2) }],
    ["an array property", { value: Object.assign([true], { extra: 1 }) }],
    ["a hidden property", Object.defineProperty({}, "hidden", { value: true })],
    ["a custom JSON transform", { toJSON: () => ({ changed: true }) }],
  ];
  it.each(invalidParams)("refuses params containing %s with a fixed error", async (_name, params) => {
    await expect(signUserToken(secret, { ...options, params: params as Record<string, never> }, nowSeconds))
      .rejects.toThrow(invalidClaims);
  });

  it("rejects accessors without reading them", async () => {
    let accessed = false;
    const params = { get value() { accessed = true; return true; } };
    await expect(signUserToken(secret, { ...options, params }, nowSeconds)).rejects.toThrow(invalidClaims);
    expect(accessed).toBe(false);
  });

  it("applies the same 24,000-character limit to the complete token with sealed params", async () => {
    const withText = (length: number) => signUserToken(secret, {
      ...options, params: { text: "x".repeat(length) },
    }, nowSeconds);
    expect((await withText(13_332)).length).toBe(24_000);
    for (const size of [13_333, 25_000]) {
      await expect(withText(size)).rejects.toThrow(
        /^The signed user token would exceed the token size limit\. Pass fewer or smaller params\.$/,
      );
    }
  });

  it("keeps omitted roles byte-compatible and signs explicit lists within the existing token size limit", async () => {
    expect(await signUserToken(secret, { ...options, roles: undefined }, nowSeconds) === chatVector).toBe(true);
    const many = ["0", "a".repeat(63), ...Array.from({ length: 100 }, (_, i) => `1.team_${i}-staff`)];
    for (const roles of [[], many]) {
      const token = await signUserToken(secret, { ...options, roles }, nowSeconds);
      expect(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")).roles).toEqual(roles);
    }
    const oversized = Array.from({ length: 300 }, () => "a".repeat(63));
    await expect(signUserToken(secret, { ...options, roles: oversized }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  it("signs only the role names it checked", async () => {
    const inherited = Object.assign(Object.create({ roles: ["executive"] }), options);
    await expect(signUserToken(secret, inherited, nowSeconds)).rejects.toThrow(invalidClaims);
    const roles = Object.assign(["staff"], { toJSON: () => ["executive"] });
    const token = await signUserToken(secret, { ...options, roles }, nowSeconds);
    expect(JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")).roles).toEqual(["staff"]);
  });

  it.each<[string, unknown]>([
    ["null", null], ["a string", "staff"], ["an object", { staff: true }],
    ["a non-string", ["staff", 1]], ["a sparse array", Array(2)], ["an empty role", [""]],
    ["uppercase", ["Staff"]], ["a leading separator", [".staff"]], ["whitespace", [" staff"]],
    ["a newline", ["staff\n"]], ["a slash", ["staff", "team/staff"]], ["an overlong role", ["a".repeat(64)]],
  ])("rejects roles containing %s without disclosing the input", async (_description, roles) => {
    await expect(signUserToken(secret, { ...options, roles: roles as string[] }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  it("signs the groups and the name when supplied", async () => {
    const groups = { project_1: "project-value", org: "org-value", [`a${"b".repeat(31)}`]: "x".repeat(200) };
    const name = "N".repeat(200);
    const token = await signUserToken(secret, { ...options, groups, name }, nowSeconds);
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
    expect(claims).toMatchObject({ keys: groups, name });
    expect(token.length).toBeLessThanOrEqual(24_000);
    expect(await signUserToken(secret, { ...options, groups: undefined, name: undefined }, nowSeconds) === chatVector).toBe(true);
  });

  it("signs a one-character display name", async () => {
    const token = await signUserToken(secret, { ...options, name: "Q" }, nowSeconds);
    const claims = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));
    expect(claims.name).toBe("Q");
  });

  it.each<[string, unknown]>([
    ["an empty name", ""],
    ["a non-string name", 123],
    ["a name longer than 200 characters", "x".repeat(201)],
    ["an ASCII control character", "a\nb"],
    ["the DEL control character", "a\u007fb"],
    ["a non-ASCII control character", "a\u0080b"],
  ])("refuses %s", async (_description, name) => {
    await expect(signUserToken(secret, { ...options, name: name as string }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  it.each<[string, unknown]>([
    ...["user", "person", "agent", "scope", "model", "purpose"].map((name): [string, unknown] => [name, { [name]: "x" }]),
    ["empty key", { "": "x" }],
    ["long key", { ["a".repeat(33)]: "x" }],
    ["uppercase key", { Project: "x" }],
    ["key beginning with a digit", { "1project": "x" }],
    ["punctuated key", { "project.name": "x" }],
    ["empty value", { project: "" }],
    ["long value", { project: "x".repeat(201) }],
    ["non-string value", { project: 1 }],
    ["slash", { project: "a/b" }],
    ["control character", { project: "a\nb" }],
    ["non-ASCII control character", { project: "a\u0080b" }],
    ["array", ["x"]],
    ["null", null],
    ["21 names", Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`key${index}`, "x"]))],
  ])("refuses groups containing %s", async (_name, groups) => {
    await expect(signUserToken(secret, { ...options, groups: groups as Record<string, string> }, nowSeconds)).rejects.toThrow("groups takes up to 20 names");
  });

  it("refuses keys, so that old code can't put everyone into one memory", async () => {
    await expect(signUserToken(secret, { ...options, keys: { team: "office" } } as never, nowSeconds)).rejects.toThrow("Pass groups instead of keys.");
  });

  it("refuses values that would exceed the wire limit", async () => {
    const groups = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`key${index}`, "\ud800".repeat(200)]));
    await expect(signUserToken(secret, { ...options, groups }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  const invalidSecrets: [string, unknown][] = [
    ["empty", ""],
    ["missing", undefined],
    ["numeric", 42],
    ["boxed", new String("synthetic")],
  ];
  it.each(invalidSecrets)("refuses a %s secret with a fixed error", async (_name, value) => {
    await expect(signUserToken(value as string, options, nowSeconds)).rejects.toThrow(
      /^A non-empty lut4 secret is required\.$/,
    );
  });

  const malformedOptions: [string, unknown][] = [
    ["missing options", undefined],
    ["null options", null],
    ["array options", []],
  ];
  it.each(malformedOptions)("refuses %s with a fixed error", async (_name, value) => {
    await expect(signUserToken(secret, value as Parameters<typeof signUserToken>[1], nowSeconds))
      .rejects.toThrow(invalidClaims);
  });

  const invalidOptions: [string, Record<string, unknown>][] = [
    ["an empty subject", { user: "" }],
    ["a subject longer than 200 UTF-16 code units", { user: "😀".repeat(101) }],
    ["a non-string subject", { user: 42 }],
    ["an empty connection", { connection: "" }],
    ["a connection longer than 100 characters", { connection: "a".repeat(101) }],
    ["a connection with a disallowed character", { connection: "support.main" }],
    ["a connection with a trailing newline", { connection: "support-main\n" }],
    ["an audience list", { connection: ["support-main"] }],
    ["a zero lifetime", { expiresInSeconds: 0 }],
    ["a negative lifetime", { expiresInSeconds: -1 }],
    ["a lifetime over 3,600 seconds", { expiresInSeconds: 3_601 }],
    ["a fractional lifetime", { expiresInSeconds: 1.5 }],
    ["a string lifetime", { expiresInSeconds: "300" }],
    ["a bigint lifetime", { expiresInSeconds: 300n }],
    ["a short token identifier", { jti: "short" }],
    ["an overlong token identifier", { jti: "a".repeat(101) }],
    ["a token identifier with a disallowed character", { jti: "jti:00000001" }],
    ["an unsupported use", { use: "read" }],
    ["deletion without an operation ID", { use: "delete" }],
    ["a short deletion operation ID", { use: "delete", op: "short" }],
    ["an overlong deletion operation ID", { use: "delete", op: "a".repeat(101) }],
    ["a deletion operation ID with a disallowed character", { use: "delete", op: "op:00000001" }],
    ["an operation ID on a chat token", { op: "op-00000001" }],
    ["the reserved chat claim", { chat: "chat-1" }],
    ["the reserved sealed claim", { sealed: null }],
  ];
  it.each(invalidOptions)("refuses %s with a fixed error", async (_name, fields) => {
    await expect(signUserToken(secret, { ...options, ...fields }, nowSeconds)).rejects.toThrow(invalidClaims);
  });

  const invalidTimes: [string, unknown][] = [
    ["a negative clock", -1],
    ["a fractional clock", nowSeconds + 0.5],
    ["a non-finite clock", Infinity],
    ["a nonnumeric clock", "1795000000"],
    ["an unsafe clock", Number.MAX_SAFE_INTEGER + 1],
    ["an unsafe resulting expiry", Number.MAX_SAFE_INTEGER],
  ];
  it.each(invalidTimes)("refuses %s with a fixed error", async (_name, value) => {
    await expect(signUserToken(secret, options, value as number)).rejects.toThrow(invalidClaims);
  });
});

describe("built agents/server export", () => {
  const packageRoot = realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
  const specifier = "@little-stack/littledb/agents/server";
  const dist = join(packageRoot, "dist", "agents", "server");
  const implementation = join(dist, "index.js");
  const declaration = join(dist, "index.d.ts");
  const nodeApis = /\b(?:node:|Buffer\b|process\b|require\b)/;

  function bundleServerEntry(conditions: string[]) {
    return build({
      absWorkingDir: packageRoot,
      // A re-export works with either the signer or the stub's empty export list.
      stdin: { contents: 'export * from "@little-stack/littledb/agents/server";', resolveDir: packageRoot },
      platform: "neutral",
      conditions,
      bundle: true,
      format: "iife",
      globalName: "littleDbServer",
      write: false,
      metafile: true,
    });
  }

  const conditionCases: [string[], string][] = [
    [["workerd", "worker", "browser"], "index.js"],
    [["edge-light", "worker", "browser"], "index.js"],
    [["deno"], "index.js"],
    [["bun"], "index.js"],
    [["node"], "index.js"],
    [["worker"], "index.js"],
    [["browser"], "browser.js"],
    [["worker", "browser"], "browser.js"],
  ];
  it.each(conditionCases)("bundles %j from the built %s", async (conditions, artifact) => {
    const result = await bundleServerEntry(conditions);
    const imports = Object.values(result.metafile!.inputs)
      .flatMap((input) => input.imports)
      .filter((entry) => entry.original === specifier);
    expect(imports.map((entry) => resolve(packageRoot, entry.path))).toEqual([join(dist, artifact)]);
  }, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

  it("keeps the built browser client isolated from the server entry", async () => {
    const clientEntry = join(packageRoot, "dist", "agents", "client", "index.js");
    const result = await build({
      absWorkingDir: packageRoot,
      entryPoints: [clientEntry],
      platform: "browser",
      format: "esm",
      bundle: true,
      write: false,
      metafile: true,
    });

    const { inputs, outputs } = result.metafile!;
    const client = Object.values(outputs).find(({ entryPoint }) =>
      entryPoint && resolve(packageRoot, entryPoint) === clientEntry);
    expect(client?.exports, "expected dist/agents/client/index.js to export littleAgent").toContain("littleAgent");

    const serverArtifacts = [implementation, join(dist, "browser.js")];
    const serverImports = Object.keys(inputs)
      .map((input) => resolve(packageRoot, input))
      .filter((input) => serverArtifacts.includes(input));
    expect(serverImports, "built agents/client imports the signer or its browser stub").toEqual([]);
  }, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

  it("signs both vectors in the built workerd bundle with Web Crypto globals", async () => {
    const result = await bundleServerEntry(["workerd", "worker", "browser"]);
    const bundle = result.outputFiles![0]!.text;
    expect(bundle).not.toMatch(nodeApis);

    const context = createContext({ crypto: globalThis.crypto, TextEncoder, TextDecoder, atob, btoa });
    runInContext(bundle, context);
    const { signUserToken: signInBundle } = context.littleDbServer as { signUserToken: typeof signUserToken };
    expect(await signInBundle(secret, options, nowSeconds) === chatVector).toBe(true);
    expect(await signInBundle(secret, deletion, nowSeconds) === deleteVector).toBe(true);
    const withRoles = { ...options, roles: ["staff"] as const };
    expect(await signInBundle(secret, withRoles, nowSeconds) === await signUserToken(secret, withRoles, nowSeconds)).toBe(true);
  }, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

  const declarationCases: [string, ts.ModuleResolutionKind, ts.ModuleKind][] = [
    ["bundler", ts.ModuleResolutionKind.Bundler, ts.ModuleKind.ESNext],
    ["nodenext", ts.ModuleResolutionKind.NodeNext, ts.ModuleKind.NodeNext],
  ];
  it.each(declarationCases)("resolves the emitted declarations from a %s consumer", (_name, moduleResolution, module) => {
    // Resolve through node_modules from outside the package to avoid self-reference source remapping.
    const consumer = mkdtempSync(join(tmpdir(), "littledb-server-consumer-"));
    try {
      const scope = join(consumer, "node_modules", "@little-stack");
      mkdirSync(scope, { recursive: true });
      symlinkSync(packageRoot, join(scope, "littledb"), "junction");

      const { resolvedModule } = ts.resolveModuleName(
        specifier, join(consumer, "index.mts"), { moduleResolution, module }, ts.sys,
        undefined, undefined, ts.ModuleKind.ESNext,
      );
      expect(resolvedModule?.extension).toBe(ts.Extension.Dts);
      expect(resolvedModule?.resolvedFileName).toBe(declaration);
      expect(readFileSync(declaration, "utf8")).toContain("export type SignUserTokenOptions");
    } finally {
      rmSync(consumer, { recursive: true, force: true });
    }
  });

  it("imports the fresh built package in native Node ESM and signs both vectors", () => {
    const source = join(packageRoot, "src", "agents", "server", "index.ts");
    expect(statSync(implementation).mtimeMs).toBeGreaterThanOrEqual(statSync(source).mtimeMs);
    expect(readFileSync(implementation, "utf8")).toContain("globalThis.crypto.subtle");

    const script = `
      import assert from "node:assert/strict";
      import { readFileSync } from "node:fs";

      const fixture = JSON.parse(readFileSync(0, "utf8"));
      assert.equal(import.meta.resolve(fixture.specifier), fixture.expectedUrl);
      const { signUserToken } = await import(fixture.specifier);
      for (const { name, options, expected } of fixture.cases) {
        const actual = await signUserToken(fixture.secret, options, fixture.nowSeconds);
        assert.ok(actual === expected, name + " vector differs");
      }
    `;
    execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: packageRoot,
      env: {},
      input: JSON.stringify({
        specifier,
        expectedUrl: pathToFileURL(implementation).href,
        secret,
        nowSeconds,
        cases: [
          { name: "chat", options, expected: chatVector },
          { name: "deletion", options: deletion, expected: deleteVector },
        ],
      }),
    });
  });
});
