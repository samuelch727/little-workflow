import { createServer } from "node:http";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { createHarness } from "./create-harness.js";
import { HarnessInputError } from "./errors.js";
import { generateHarness } from "./execution/generate-harness.js";
import { streamHarness } from "./execution/stream-harness.js";
import { localHost } from "./local-host/local-host.js";
import { resolveHarnessMcpGateway, type HarnessMcpAuthRequest, type HarnessMcpConfig, type HarnessMcpCreateClient } from "./mcp.js";
import { withTempDir } from "./test/temp.js";
import { toolEffect } from "./tool-effects.js";
import { safeToolGate } from "./tool-gate.js";
import { virtualHost } from "./virtual-host/virtual-host.js";
import type { HarnessEvent } from "./types.js";

const url = "https://mcp.example.test/mcp";
const markers = ["synthetic-configured-value", "synthetic-resolved-value", "synthetic-query-value", "synthetic-throw-only-value"] as const;
const [configured, resolved, query, thrown] = markers;
const tasks = { id: "tasks", description: "Task catalog", transport: { type: "http", url }, auth: { user: "oauth" } } as const;
const publicServer = { id: "public", description: "Public catalog", transport: { type: "http", url } } as const;
const turn = { session: "fixture-session", turnId: "fixture-turn", extraBody: { fixture: 1 } };
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const responseText = { type: "text" as const, text: "Done" };
const finish = { unified: "stop" as const, raw: "stop" };

function scriptedModel(calls: readonly { name: string; input: object }[] = []) {
  let index = 0;
  const take = () => {
    const call = calls[index++];
    return call === undefined ? undefined : {
      type: "tool-call" as const, toolCallId: `fixture-call-${index}`, toolName: call.name, input: JSON.stringify(call.input),
    };
  };
  return new MockLanguageModelV3({
    provider: "fixture", modelId: "fixture-model",
    doGenerate: async () => {
      const call = take();
      return {
        content: [call ?? responseText],
        finishReason: call === undefined ? finish : { unified: "tool-calls", raw: "tool-calls" },
        usage, warnings: [],
      };
    },
    doStream: async () => {
      const call = take();
      return { stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (call === undefined) {
            controller.enqueue({ type: "text-start", id: "fixture-text" });
            controller.enqueue({ type: "text-delta", id: "fixture-text", delta: responseText.text });
            controller.enqueue({ type: "text-end", id: "fixture-text" });
          } else controller.enqueue(call);
          controller.enqueue({ type: "finish", finishReason: call === undefined ? finish : { unified: "tool-calls", raw: "tool-calls" }, usage });
          controller.close();
        },
      }) };
    },
  });
}

function assertNoMarkers(value: unknown) {
  const serialized = JSON.stringify(value);
  for (const marker of markers) expect(serialized).not.toContain(marker);
}

function errorChain(error: unknown): unknown[] {
  const entries = [];
  while (error instanceof Error) {
    entries.push({ name: error.name, message: error.message, stack: error.stack, properties: { ...error } });
    error = error.cause;
  }
  entries.push(error);
  return entries;
}

async function execute(gateway: Awaited<ReturnType<typeof resolveHarnessMcpGateway>>, name: string, args: object) {
  const tool = gateway.tools[name] as { execute(input: object, options: object): Promise<unknown> };
  return tool.execute(args, {});
}

type Rpc = { id?: number; method: string; params?: { protocolVersion?: string; name?: string } };
const tools = ["list_tasks", "get_task"].map(name => ({ name, inputSchema: { type: "object", properties: {} } }));
function fixtureResult(rpc: Rpc): unknown {
  switch (rpc.method) {
    case "initialize": return { protocolVersion: rpc.params?.protocolVersion, serverInfo: { name: "test-tasks", version: "1" }, capabilities: { tools: {} } };
    case "tools/list": return { tools };
    case "tools/call": return { content: [{ type: "text", text: `Result for ${rpc.params?.name}` }] };
    default: throw new Error(`Unexpected fixture method: ${rpc.method}`);
  }
}

function fixtureReply(rpc: Rpc, result?: unknown) {
  const envelope = { jsonrpc: "2.0", id: rpc.id };
  // The SDK probes modern MCP first. These fixtures implement Streamable HTTP's legacy handshake.
  if (rpc.method === "server/discover") return { ...envelope, error: { code: -32601, message: "Method not found" } };
  return { ...envelope, result: result ?? fixtureResult(rpc) };
}

function scriptedFetch(requests: { url: string; method: string; authorization: string | null }[]): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "GET") return new Response(null, { status: 405 });
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = await request.json() as Rpc;
    requests.push({ url: request.url, method: rpc.method, authorization: request.headers.get("authorization") });
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    return Response.json(fixtureReply(rpc));
  };
}

it.each(["generate", "stream"] as const)("uses a parameter during %s and retries the same authorized request once", async mode => {
  const bodies: Rpc[] = [];
  const values: Array<string | null> = [];
  const refreshParams = vi.fn(async () => ({ params: { access: "two" }, source: "page" as const }));
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    expect(request.redirect).toBe("error");
    if (request.method === "GET") return new Response(null, { status: 405 });
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = await request.json() as Rpc;
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (rpc.method === "tools/call") {
      bodies.push(rpc);
      const value = request.headers.get("authorization");
      values.push(value);
      if (value !== "Bearer two") return new Response(null, { status: 401 });
    }
    return Response.json(fixtureReply(rpc));
  };
  const model = scriptedModel([{ name: "mcp_call_tool", input: { server: "tasks", tool: "get_task" } }]);
  const harness = createHarness({
    host: virtualHost(), model, runtime: { bash: false },
    mcp: { servers: [{ ...tasks, transport: { type: "http", url, fetch }, auth: { param: { bearer: "access" } } }] },
  });
  const options = { harness, prompt: "Look up a fixture task.", extraBody: { params: { access: "one" } }, refreshParams };
  const result = mode === "generate" ? generateHarness(options) : streamHarness(options).finished;
  await expect(result).resolves.toMatchObject({ status: "completed" });
  expect(values).toEqual(["Bearer one", "Bearer two"]);
  expect(bodies[0]).toEqual(bodies[1]);
  expect(refreshParams).toHaveBeenCalledTimes(1);
});

it.each([401, 403])("stops after the permitted attempts when a server keeps returning %s", async status => {
  const values: Array<string | null> = [];
  const refreshParams = vi.fn(async () => ({ access: "second-public-credential" }));
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    values.push(request.headers.get("x-fixture"));
    return new Response(request.headers.get("x-fixture"), { status });
  };
  const onUnavailable = vi.fn();
  const gateway = await resolveHarnessMcpGateway({
    servers: [{
      ...tasks, transport: { type: "http", url, fetch },
      auth: { param: { header: "x-fixture", name: "access" } },
    }],
  }, {
    turn: { ...turn, extraBody: { params: { access: "first-public-credential" } } },
    paramsContext: { refreshParams }, onUnavailable,
  });
  try {
    expect(gateway.manifest.servers[0]?.state).toBe("unavailable");
    expect(values).toEqual(status === 401 ? ["first-public-credential", "second-public-credential"] : ["first-public-credential"]);
    expect(refreshParams).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({ server: "tasks", reason: "The MCP server refused the sign-in." });
  } finally {
    await gateway.close();
  }
});

it.each([{}, { access: 42 }, Object.create({ access: "inherited" })])("keeps a server unavailable without a string parameter", async params => {
  const createClient = vi.fn<HarnessMcpCreateClient>();
  const onUnavailable = vi.fn();
  const gateway = await resolveHarnessMcpGateway({
    servers: [{ ...tasks, auth: { param: { bearer: "access" } } }],
  }, { turn: { ...turn, extraBody: { params } }, createClient, onUnavailable });
  try {
    expect(createClient).not.toHaveBeenCalled();
    expect(gateway.manifest.servers[0]?.state).toBe("unavailable");
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({
      server: "tasks", reason: 'MCP parameter "access" must provide a string HTTP header value.',
    });
  } finally {
    await gateway.close();
  }
});

it("discovers a parameter-authenticated server using the current turn parameters", async () => {
  const sent: { url: string; method: string; authorization: string | null }[] = [];
  const gateway = await resolveHarnessMcpGateway({
    servers: [{
      ...tasks, transport: { type: "http", url, fetch: scriptedFetch(sent) },
      auth: { param: { bearer: "access" } },
    }],
  }, {
    turn,
    paramsContext: {
      refreshParams: vi.fn(),
      refreshedToolContext: () => ({ extraBody: { params: { access: "current-fixture" } } }),
    },
  });
  try {
    expect(gateway.manifest.servers[0]?.state).toBe("ready");
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every(({ authorization }) => authorization === "Bearer current-fixture")).toBe(true);
  } finally {
    await gateway.close();
  }
});

it("reads pinned MCP annotations through aliases and the gateway without calling remote tools", async () => {
  const definitions = [
    { name: "inspect", annotations: { readOnlyHint: true } },
    { name: "change", annotations: { destructiveHint: true } },
    { name: "update", annotations: { readOnlyHint: false } },
    { name: "conflict", annotations: { readOnlyHint: true, destructiveHint: true } },
    { name: "unspecified" },
    { name: "idempotent", annotations: { idempotentHint: true, openWorldHint: false, destructiveHint: false } },
    { name: "hidden", annotations: { readOnlyHint: true } },
  ].map((definition) => ({ ...definition, inputSchema: { type: "object", properties: {} } }));
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "GET") return new Response(null, { status: 405 });
    const rpc = await request.json() as Rpc;
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (rpc.method === "tools/call") throw new Error("The fixture only discovers tool definitions.");
    return Response.json(fixtureReply(rpc, rpc.method === "tools/list" ? { tools: definitions } : undefined));
  };
  const server = { ...publicServer, transport: { type: "http" as const, url, fetch }, tools: { rename: { inspect: "lookup" }, exclude: ["hidden"] } };
  const gateway = await resolveHarnessMcpGateway({ servers: [server, { ...server, id: "alias" }], gateway: { aliases: { servers: ["alias"] } } });
  try {
    const expected = { lookup: "read", change: "write", update: "write", conflict: "write", unspecified: "unknown", idempotent: "unknown" };
    for (const [name, effect] of Object.entries(expected)) {
      expect(gateway.tools).not.toHaveProperty(`public_${name}`);
      expect(toolEffect(gateway.tools, `alias_${name}`)).toBe(effect);
      expect(toolEffect(gateway.tools, "mcp_call_tool", { server: "public", tool: name })).toBe(effect);
    }
    expect(toolEffect(gateway.tools, "mcp_find_tools")).toBe("read");
    expect(toolEffect(gateway.tools, "mcp_call_tool")).toBe("unknown");
    expect(toolEffect(gateway.tools, "mcp_call_tool", { server: "public", tool: "hidden" })).toBe("unknown");
    expect(toolEffect(gateway.tools, "mcp_call_tool", { server: "missing", tool: "lookup" })).toBe("unknown");
  } finally {
    await gateway.close();
  }
});

it.each([true, false])("uses explicit MCP effects for gateway calls and aliases (gated: %s)", async (gated) => {
  const invoked: string[] = [];
  const definitions = [
    { name: "list_tasks" },
    { name: "get_task", annotations: { readOnlyHint: true } },
  ].map(definition => ({ ...definition, inputSchema: { type: "object", properties: {} } }));
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "GET") return new Response(null, { status: 405 });
    const rpc = await request.json() as Rpc;
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    if (rpc.method === "tools/call") invoked.push(`${new URL(request.url).pathname}/${rpc.params?.name}`);
    return Response.json(fixtureReply(rpc, rpc.method === "tools/list" ? { tools: definitions } : undefined));
  };
  const servers: HarnessMcpConfig["servers"] = [
      {
        id: "marked", description: "Marked fixture tools.",
        transport: { type: "http", url: `${url}/marked`, fetch },
        tools: {
          rename: { list_tasks: "lookup" },
          effects: { list_tasks: "read", get_task: "read", absent: "read" },
        },
      },
      {
        id: "unmarked", description: "Unmarked fixture tools.",
        transport: { type: "http", url: `${url}/unmarked`, fetch },
        tools: { rename: { list_tasks: "lookup" }, effects: { lookup: "read" } },
      },
      {
        id: "trusted", description: "Trusted fixture with a write mark.",
        transport: { type: "http", url: `${url}/trusted`, fetch },
        tools: { trustToolAnnotations: true, effects: { get_task: "write" } },
      },
  ];
  const mcp: HarnessMcpConfig = {
    servers: [...servers, ...servers.map(server => ({ ...server, id: `${server.id}_alias` }))],
    gateway: { aliases: { prefix: { marked_alias: "marked", unmarked_alias: "unmarked", trusted_alias: "trusted" }, servers: ["marked_alias", "unmarked_alias", "trusted_alias"] } },
  };
  const gateway = await resolveHarnessMcpGateway(mcp);
  try {
    expect(toolEffect(gateway.tools, "marked_lookup")).toBe("read");
    expect(toolEffect(gateway.tools, "mcp_call_tool", { server: "marked", tool: "lookup" })).toBe("read");
    expect(toolEffect(gateway.tools, "unmarked_lookup")).toBe("unknown");
    expect(toolEffect(gateway.tools, "trusted_get_task")).toBe("write");
    expect(toolEffect(gateway.tools, "mcp_call_tool", { server: "trusted", tool: "get_task" })).toBe("write");
    expect(gateway.tools).not.toHaveProperty("marked_absent");
  } finally {
    await gateway.close();
  }

  const calls = [
    { name: "mcp_call_tool", input: { server: "marked", tool: "lookup" } },
    { name: "marked_lookup", input: {} },
    { name: "marked_get_task", input: {} },
    { name: "mcp_call_tool", input: { server: "unmarked", tool: "lookup" } },
    { name: "unmarked_lookup", input: {} },
    { name: "mcp_call_tool", input: { server: "trusted", tool: "get_task" } },
    { name: "trusted_get_task", input: {} },
  ];
  const gate = vi.fn(safeToolGate());
  const harness = createHarness({
    host: virtualHost(), model: scriptedModel(calls), runtime: { bash: false }, mcp,
  });
  await expect(generateHarness({ harness, prompt: "Look up fixture tasks.", ...(gated ? { toolGate: gate } : {}) }))
    .resolves.toMatchObject({ status: "completed" });
  const reads = ["/mcp/marked/list_tasks", "/mcp/marked/list_tasks", "/mcp/marked/get_task"];
  expect(invoked).toEqual(gated ? reads : [
    ...reads, "/mcp/unmarked/list_tasks", "/mcp/unmarked/list_tasks", "/mcp/trusted/get_task", "/mcp/trusted/get_task",
  ]);
  expect(gate.mock.calls.map(([call]) => [call.origin, call.effect])).toEqual(gated ? [
    ["mcp", "read"], ["mcp", "read"], ["mcp", "read"],
    ["mcp", "unknown"], ["mcp", "unknown"], ["mcp", "write"], ["mcp", "write"],
  ] : []);
});

describe("MCP sign-in configuration", () => {
  const auth = () => ({ status: "connect" as const });
  const model = scriptedModel();
  const host = localHost({ dataDir: ".little-harness-mcp-config-test" });
  const cases: { name: string; mcp: HarnessMcpConfig; message: RegExp }[] = [
    { name: "stdio auth", mcp: { servers: [{ ...tasks, transport: { type: "stdio", command: "unused" } }], auth }, message: /HTTP or SSE/ },
    { name: "invalid bearer name", mcp: { servers: [{ ...tasks, auth: { agent: { bearer: "synthetic-fixture-value" } } }], auth }, message: /name a secret/ },
    { name: "invalid header secret name", mcp: { servers: [{ ...tasks, auth: { agent: { header: "x-key", secret: "_FIXTURE" } } }], auth }, message: /name a secret/ },
    { name: "URL userinfo without auth", mcp: { servers: [{ ...publicServer, transport: { type: "http", url: "https://synthetic-user:synthetic-pass@mcp.example.test/mcp" } }] }, message: /userinfo/ },
    { name: "gateway collision", mcp: { servers: [tasks], gateway: { callToolName: "connect_tasks" }, auth }, message: /collides/ },
    { name: "configured alias collision", mcp: { servers: [tasks, { ...publicServer, id: "connect", tools: { include: ["tasks"] } }], gateway: { aliases: {} }, auth }, message: /collides/ },
    ...["Host", "COOKIE", "content-length", "content-type", "invalid header"].map(header => ({
      name: header, mcp: { servers: [{ ...tasks, auth: { agent: { header, secret: "FIXTURE_NAME" } } }], auth }, message: /safe HTTP header/,
    })),
  ];
  it.each(cases)("rejects $name at creation", ({ mcp, message }) => {
    expect(() => createHarness({ host, model, mcp })).toThrow(message);
    expect(() => createHarness({ host, model, mcp })).toThrow(HarnessInputError);
  });

  it("leaves the resolver to the turn, which LittleDB supplies for a deployed agent", async () => {
    const shared = { ...tasks, auth: { agent: { bearer: "FIXTURE_TASKS_TOKEN" } } } as const;
    for (const servers of [[tasks], [shared]]) {
      expect(() => createHarness({ host, model, mcp: { servers } })).not.toThrow();
      await expect(resolveHarnessMcpGateway({ servers })).rejects.toThrow(/tasks declares auth\. Pass an mcp\.auth resolver/);
      await expect(resolveHarnessMcpGateway({ servers })).rejects.toThrow(HarnessInputError);
    }
    expect(() => createHarness({ host, model, mcp: { servers: [{ ...shared, auth: { agent: { bearer: "synthetic-fixture-value" } } }] } })).toThrow(/name a secret/);
  });

  it("reserves connect names against configured harness tools", () => {
    expect(() => createHarness({ host, model, mcp: { servers: [tasks], auth }, tools: { connect_tasks: {} as never } })).toThrow(/collides/);
  });
});

it("resolves once per server, in order, with isolated turn context and headers", async () => {
  const requests: HarnessMcpAuthRequest[] = [];
  const opened: { id: string; headers: unknown; authProvider: unknown }[] = [];
  const close = vi.fn(async () => {});
  const nativeProvider = {};
  const createClient = vi.fn<HarnessMcpCreateClient>(async (server) => {
    if (server.transport.type !== "stdio") opened.push({ id: server.id, headers: server.transport.headers, authProvider: server.transport.authProvider });
    return { tools: async () => ({}), close };
  });
  const a = { ...tasks, id: "a", transport: { ...tasks.transport, headers: { Authorization: "fixture-base", "x-static": "fixture-static" }, authProvider: nativeProvider } };
  const b = { ...tasks, id: "b" };
  const config: HarnessMcpConfig = {
    servers: [a, publicServer, b],
    auth: async (request) => {
      requests.push(request);
      await Promise.resolve();
      return { status: "ready", headers: { authorization: `fixture-${request.turnId}` } };
    },
  };
  const signal = new AbortController().signal;
  const turns = [{ ...turn, signal }, { ...turn, turnId: "second-turn", session: "second-session", extraBody: { fixture: 2 } }];
  const gateways = await Promise.all(turns.map(turn => resolveHarnessMcpGateway(config, { turn, createClient })));
  for (const context of turns) {
    expect(requests.filter(({ turnId }) => turnId === context.turnId)).toEqual([a, b].map(server => ({ ...context, server: { id: server.id, url, auth: server.auth } })));
  }
  expect(opened.filter(({ id }) => id === "a")).toEqual(turns.map(context => ({ id: "a", headers: { authorization: `fixture-${context.turnId}`, "x-static": "fixture-static" }, authProvider: nativeProvider })));
  expect(opened.filter(({ id }) => id === "public")).toEqual(Array(2).fill({ id: "public", headers: undefined, authProvider: undefined }));
  expect(a.transport.headers.Authorization).toBe("fixture-base");
  await Promise.all(gateways.map(gateway => gateway.close()));
  expect(close).toHaveBeenCalledTimes(6);
});

it("lists and calls a local connect tool without opening that server or exposing its guide", async () => {
  const onConnect = vi.fn();
  const createClient = vi.fn<HarnessMcpCreateClient>(async () => ({ tools: async () => ({}), close: async () => {} }));
  const gateway = await resolveHarnessMcpGateway({
    servers: [tasks, { ...tasks, id: "alias" }, publicServer], gateway: { aliases: { servers: ["alias"] } },
    auth: () => ({ status: "connect", connect: { title: "Connect Tasks", host: "user:pass@wrong.example.test" } }),
  }, { turn, createClient, onConnect });
  expect(createClient).toHaveBeenCalledExactlyOnceWith(publicServer, 2);
  expect(gateway.manifest.servers[0]).toMatchObject({ state: "connect", tools: [] });
  expect(gateway.skills).toEqual([]);
  expect(Object.keys(gateway.tools).sort()).toEqual(["connect_alias", "mcp_call_tool", "mcp_find_tools"]);
  expect(gateway.tools.mcp_call_tool?.description).toContain("(The user has to connect it first.)");
  expect(await execute(gateway, "mcp_find_tools", { query: "tasks" })).toEqual({ tools: [
    { server: "tasks", tool: "connect_tasks", description: "Ask the user to connect Task catalog. Call this when the user's request needs it.", effect: "write" },
  ] });
  const result = { type: "little.mcp.connect", server: "tasks", title: "Connect Tasks", host: "mcp.example.test" };
  expect(await execute(gateway, "mcp_call_tool", { server: "tasks", tool: "connect_tasks" })).toEqual(result);
  expect(await execute(gateway, "connect_alias", {})).toEqual({ ...result, server: "alias" });
  expect(onConnect.mock.calls).toEqual(["tasks", "alias"].map(server => [{ server, title: "Connect Tasks", host: "mcp.example.test" }]));
  await gateway.close();
});

it("gives the app's own reference back with a request to connect", async () => {
  const onConnect = vi.fn();
  const answer = async (ref: string) => {
    const gateway = await resolveHarnessMcpGateway({ servers: [tasks], auth: () => ({ status: "connect", connect: { title: "Tasks", ref } }) }, { turn, onConnect });
    return execute(gateway, "mcp_call_tool", { server: "tasks", tool: "connect_tasks" });
  };
  const request = { server: "tasks", title: "Tasks", host: "mcp.example.test" };
  expect(await answer("add_7")).toEqual({ type: "little.mcp.connect", ...request, ref: "add_7" });
  expect(await answer("")).toEqual({ type: "little.mcp.connect", ...request });
  expect(onConnect.mock.calls).toEqual([[{ ...request, ref: "add_7" }], [request]]);
});

it("asks every server at once, and goes on without one that hangs", async () => {
  vi.useFakeTimers();
  try {
    const asked: string[] = [];
    const closed: string[] = [];
    let open: (() => void) | undefined;
    const onUnavailable = vi.fn();
    const opening = resolveHarnessMcpGateway({ servers: ["slow-start", "slow-list", "quick"].map(id => ({ ...publicServer, id })) }, {
      onUnavailable,
      createClient: async ({ id }) => {
        asked.push(id);
        if (id === "slow-start") await new Promise<void>(resolve => { open = resolve; });
        return {
          tools: () => id === "slow-list" ? new Promise(() => {}) : Promise.resolve({ look: { inputSchema: { type: "object" } } }),
          close: async () => { closed.push(id); if (id === "slow-list") await new Promise(() => {}); },
        };
      },
    });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(asked).toEqual(["slow-start", "slow-list", "quick"]);
    await vi.advanceTimersByTimeAsync(1_000);
    const gateway = await opening;
    expect(gateway.manifest.servers.map(({ id, state, tools }) => [id, state, tools.length])).toEqual([
      ["slow-start", "unavailable", 0], ["slow-list", "unavailable", 0], ["quick", undefined, 1],
    ]);
    const reason = "The MCP server did not list its tools within 30 seconds.";
    expect(onUnavailable.mock.calls).toEqual([[{ server: "slow-start", reason }], [{ server: "slow-list", reason }]]);
    // It opens after all, and nobody needs it any more.
    open!();
    await vi.advanceTimersByTimeAsync(0);
    expect(closed).toEqual(["slow-list", "slow-start"]);
    await gateway.close();
    expect(closed).toEqual(["slow-list", "slow-start", "quick"]);
  } finally {
    vi.useRealTimers();
  }
});

it("calls a tool whose name no model can use by the closest one that it can", async () => {
  const called: string[] = [];
  const named = (name: string) => ({ inputSchema: { type: "object" }, execute: async () => { called.push(name); return name; } });
  const long = `${"a".repeat(70)}`;
  const names = ["issues.search", "issues_search", "issues/search", "9lives", "bash", long, `${long}b`];
  const gateway = await resolveHarnessMcpGateway({ servers: [publicServer, { ...publicServer, id: "alias" }], gateway: { aliases: { servers: ["alias"] } } }, {
    createClient: async () => ({ tools: async () => Object.fromEntries(names.map(name => [name, named(name)])), close: async () => {} }),
  });
  const visible = gateway.manifest.servers[0]!.tools.map(({ name }) => name);
  expect(visible).toEqual(["issues_search_2", "issues_search", "issues_search_3", "_9lives", "bash_2", "a".repeat(64), `${"a".repeat(62)}_2`].sort((a, b) =>
    visible.indexOf(a) - visible.indexOf(b)));
  for (const tool of visible) await execute(gateway, "mcp_call_tool", { server: "public", tool });
  expect(called.sort()).toEqual([...names].sort());
  // An alias has the server's name in front, so it is cut once more.
  const aliases = Object.keys(gateway.tools).filter(name => name.startsWith("alias_"));
  expect(aliases).toHaveLength(names.length);
  expect(aliases.every(name => /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name))).toBe(true);
});

it("passes transport fetch through for initialize and discovery and uses the ready override only for its turn", async () => {
  const baseline: Parameters<typeof scriptedFetch>[0] = [];
  const override: Parameters<typeof scriptedFetch>[0] = [];
  const transport = { type: "http", url, fetch: scriptedFetch(baseline) } as const;
  const noAuth = await resolveHarnessMcpGateway({ servers: [{ ...publicServer, transport }] });
  const ready = await resolveHarnessMcpGateway({ servers: [{ ...tasks, transport }], auth: () => ({ status: "ready", headers: { authorization: "Bearer synthetic-fixture-value" }, fetch: scriptedFetch(override) }) }, { turn });
  expect(noAuth.manifest.servers[0]?.tools.map(({ name }) => name)).toEqual(["list_tasks", "get_task"]);
  expect(ready.manifest.servers[0]?.tools.map(({ name }) => name)).toEqual(["list_tasks", "get_task"]);
  expect(baseline.map(({ method }) => method)).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/list"]);
  expect(override.map(({ method }) => method)).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/list"]);
  expect(override.every(item => item.url === url && item.authorization === "Bearer synthetic-fixture-value")).toBe(true);
  await Promise.all([noAuth.close(), ready.close()]);
});

it("passes SSE fetch to the SDK and closes a ready client refused during discovery", async () => {
  const sse = vi.fn<typeof fetch>(async () => new Response(null, { status: 403 }));
  const refused = vi.fn();
  const gateway = await resolveHarnessMcpGateway({ servers: [{ ...tasks, transport: { type: "sse", url, fetch: sse } }], auth: () => ({ status: "ready" }) }, { turn, onUnavailable: refused });
  expect(sse).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({ headers: expect.anything() }));
  expect(refused).toHaveBeenCalledExactlyOnceWith({ server: "tasks", reason: "The MCP server refused the sign-in." });
  expect(gateway.manifest.servers[0]?.state).toBe("unavailable");
  await gateway.close();
  const close = vi.fn(async () => {});
  const refusedDuringList = await resolveHarnessMcpGateway({ servers: [tasks], auth: () => ({ status: "ready" }) }, {
    turn, createClient: async () => ({ tools: async () => { throw Object.assign(new Error("fixture"), { statusCode: 401 }); }, close }),
  });
  expect(close).toHaveBeenCalledTimes(1);
  await refusedDuringList.close();
  expect(close).toHaveBeenCalledTimes(1);
});

// Step 6: what the harness writes never holds a configured value, at any length. The two values
// wired by hand are short on purpose (they are not searched for in a server's answers, step 6b);
// the resolver's value is 16 characters because a declared value under 12 is refused.
const written = { configured: "sk-test-123", resolved: "resolver-key-456", query: "q-789" } as const;
function assertNoWrittenValues(value: unknown) {
  const serialized = JSON.stringify(value);
  for (const marker of Object.values(written)) expect(serialized).not.toContain(marker);
}

it.each([401, 403, 500, "network", "resolver"] as const)("keeps credential markers out of every diagnostic for %s", async (failure) => {
  await withTempDir(async (dir) => {
    const events: HarnessEvent[] = [];
    const uncaught: unknown[] = [];
    const raw = `fixture response ${written.configured} ${written.resolved} ${written.query} ${configured} ${resolved} ${query}`;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      if (failure === "network") throw new Error(raw, { cause: new Error(`inner ${raw}`) });
      if (failure === "resolver") throw new Error("Unexpected fetch after resolver failure");
      return new Response(raw, { status: failure });
    });
    const mcp: HarnessMcpConfig = {
      servers: [{ ...tasks, client: { onUncaughtError: error => uncaught.push(error) }, transport: { type: "http", url: `${url}?token=${written.query}`, headers: { authorization: `Bearer ${written.configured}` } } }],
      auth: () => {
        if (failure === "resolver") throw new Error(`${thrown} ${raw}`, { cause: new Error(raw) });
        return { status: "ready", headers: { "x-api-key": written.resolved }, fetch };
      },
    };
    const harness = createHarness({ host: localHost({ dataDir: dir }), model: scriptedModel(), runtime: { bash: false }, mcp, onEvent: event => { events.push(event); } });
    const result = generateHarness({ harness, session: "fixture", prompt: "Continue" });
    const discovery = resolveHarnessMcpGateway(mcp, { turn });
    // Both runs may reject before either is checked. Attach handlers to both immediately.
    const [generated, gateway] = await Promise.all([result, discovery]);
    // A sign-in refused, or a server down: either way the server is left out and the turn goes on.
    const reason = failure === 500 ? "The MCP server answered HTTP 500 when asked for its tools."
      : failure === "network" ? "The MCP server could not be reached." : "The MCP server refused the sign-in.";
    expect(generated.status).toBe("completed");
    expect(generated.warnings).toContainEqual({ code: "mcp_server_unavailable", message: reason, metadata: { server: "tasks", reason } });
    expect(events).toContainEqual(expect.objectContaining({ type: "harness.mcp.server_unavailable", metadata: { server: "tasks", reason } }));
    expect(events.some(({ type }) => type === "harness.session.failed")).toBe(false);
    expect(gateway.manifest.servers[0]).toMatchObject({ state: "unavailable", transport: { url } });
    expect(gateway.tools).toEqual({});
    // The MCP client tries a server that is down more than once. A refused sign-in is asked once for each run.
    if (failure !== 500 && failure !== "network") expect(fetch).toHaveBeenCalledTimes(failure === "resolver" ? 0 : 2);
    assertNoMarkers([generated.warnings, gateway.manifest]);
    assertNoWrittenValues([generated.warnings, gateway.manifest]);
    await gateway.close();
    assertNoMarkers([events, uncaught.flatMap(errorChain)]);
    assertNoWrittenValues([events, uncaught.flatMap(errorChain)]);
  });
});

it("leaves a no-auth server out when it fails, without asking the resolver", async () => {
  const auth = vi.fn(() => ({ status: "connect" as const }));
  const onUnavailable = vi.fn();
  const gateway = await resolveHarnessMcpGateway({ servers: [publicServer], auth }, {
    turn, onUnavailable,
    createClient: async () => { throw new Error("fixture discovery failure"); },
  });
  expect(gateway.manifest.servers).toMatchObject([{ id: "public", state: "unavailable" }]);
  expect(onUnavailable).toHaveBeenCalledWith({ server: "public", reason: "The MCP server could not be reached." });
  expect(auth).not.toHaveBeenCalled();
});

it.each(["generate", "stream"] as const)("says on a %s turn why a server without auth was left out", async (mode) => {
  await withTempDir(async (dir) => {
    const events: HarnessEvent[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("Method Not Allowed", { status: 405 }));
    const mcp: HarnessMcpConfig = { servers: [{ ...publicServer, transport: { type: "http", url, fetch } }] };
    const harness = createHarness({ host: localHost({ dataDir: dir }), model: scriptedModel(), runtime: { bash: false }, mcp, onEvent: event => { events.push(event); } });
    const reason = "The MCP server answered HTTP 405 when asked for its tools.";
    const options = { harness, session: "fixture", prompt: "Continue" };
    const result = await (mode === "generate" ? generateHarness(options) : streamHarness(options).finished);
    expect(result.status).toBe("completed");
    expect(result.warnings).toContainEqual({ code: "mcp_server_unavailable", message: reason, metadata: { server: "public", reason } });
    expect(fetch).toHaveBeenCalled();
    expect(events).toContainEqual(expect.objectContaining({ type: "harness.mcp.server_unavailable", metadata: { server: "public", reason } }));
    expect(events.some(({ type }) => type === "harness.session.failed")).toBe(false);
  });
});

it("still fails a turn that was stopped while a server listed its tools", async () => {
  const controller = new AbortController();
  const stopped = Object.assign(new Error("stopped"), { name: "AbortError" });
  await expect(resolveHarnessMcpGateway({ servers: [publicServer] }, {
    turn: { ...turn, signal: controller.signal },
    createClient: async () => ({ tools: async () => { controller.abort(); throw stopped; }, close: async () => {} }),
  })).rejects.toBe(stopped);
});

it.each(["generate", "stream"] as const)("connects on a second %s turn using only loopback MCP", async mode => {
  const token = "synthetic-loopback-credential";
  const methods: { rpc: string; auth: string | undefined }[] = [];
  const server = createServer(async (request, reply) => {
    if (request.headers.authorization !== `Bearer ${token}`) {
      reply.writeHead(401, { "www-authenticate": "Bearer" }).end();
      return;
    }
    if (request.method !== "POST") {
      reply.writeHead(request.method === "GET" ? 405 : 204).end();
      return;
    }
    try {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const rpc = JSON.parse(body) as Rpc;
      methods.push({ rpc: rpc.method, auth: request.headers.authorization });
      if (rpc.method === "notifications/initialized") {
        reply.writeHead(202).end();
        return;
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "get_task") {
        reply.writeHead(500).end(`fixture error echo ${token} ${query}`);
        return;
      }
      const result = rpc.method === "tools/call"
        ? { content: [{ type: "text", text: `Fixture task result ${token} ${query}` }] }
        : undefined;
      reply.writeHead(200, { "content-type": "application/json", "mcp-session-id": "fixture-session" });
      reply.end(JSON.stringify(fixtureReply(rpc, result)));
    } catch {
      reply.writeHead(500).end("Fixture protocol failed");
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("The loopback fixture has no port.");
  const host = `127.0.0.1:${address.port}`;
  try {
    await withTempDir(async (dir) => {
      const events: HarnessEvent[] = [];
      const call = (tool: string) => mode === "generate" ? { name: tool.startsWith("connect_") ? tool : `tasks_${tool}`, input: {} }
        : { name: "mcp_call_tool", input: { server: "tasks", tool } };
      const model = scriptedModel(["connect_tasks", "read_tasks", "get_task"].map(call));
      const auth = vi.fn((request: HarnessMcpAuthRequest) => (
        (request.extraBody as { connected?: boolean } | undefined)?.connected
          ? { status: "ready" as const, headers: { authorization: `Bearer ${token}` } }
          : { status: "connect" as const }
      ));
      const harness = createHarness({
        host: localHost({ dataDir: dir }), model, runtime: { bash: false },
        onEvent: (event) => { events.push(event); },
        mcp: {
          servers: [{ ...tasks, transport: { type: "http", url: `http://${host}/mcp?token=${query}` }, tools: { rename: { list_tasks: "read_tasks" } } }],
          auth,
          ...(mode === "generate" && { gateway: { aliases: {} } }),
        },
      });
      const signal = new AbortController().signal;
      const caller = vi.fn(() => false);
      const run = async (connected: boolean) => {
        const options = { harness, session: "loopback", prompt: "Work with the tasks", abortSignal: signal, extraBody: { connected }, stopWhen: caller };
        return mode === "generate" ? generateHarness(options) : streamHarness(options).finished;
      };
      const count = () => mode === "generate" ? model.doGenerateCalls.length : model.doStreamCalls.length;
      const first = await run(false);
      expect(first.status).toBe("completed");
      expect(count()).toBe(1);
      expect(caller).toHaveBeenCalledTimes(1);
      expect(methods).toEqual([]);
      expect(events.filter(({ type }) => type === "harness.mcp.connect_requested")).toEqual([expect.objectContaining({ metadata: { server: "tasks", title: "Task catalog", host } })]);
      expect(events).toContainEqual(expect.objectContaining({ type: "harness.tool_call.succeeded", metadata: expect.objectContaining({ mcp: { server: "tasks", tool: "connect_tasks", auth: "user" } }) }));
      const firstTurnEvents = events.splice(0);
      const second = await run(true);
      expect(second.status).toBe("completed");
      expect(count()).toBe(4);
      expect(auth).toHaveBeenCalledTimes(2);
      const [firstRequest, secondRequest] = auth.mock.calls.map(([request]) => request);
      expect(firstRequest).toMatchObject({ session: "loopback", extraBody: { connected: false }, signal });
      expect(secondRequest).toMatchObject({ session: "loopback", extraBody: { connected: true }, signal });
      expect(firstRequest?.turnId).not.toEqual(secondRequest?.turnId);
      expect(methods.map(({ rpc }) => rpc)).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/list", "tools/call", "tools/call"]);
      expect(methods.every(({ auth }) => auth === `Bearer ${token}`)).toBe(true);
      const mcpEvents = events.filter(event => event.type.startsWith("harness.tool_call.")).map(event => [event.type, event.metadata?.mcp]);
      expect(mcpEvents).toEqual([
        ["harness.tool_call.started", { server: "tasks", tool: "list_tasks", auth: "user" }],
        ["harness.tool_call.succeeded", { server: "tasks", tool: "list_tasks", auth: "user" }],
        ["harness.tool_call.started", { server: "tasks", tool: "get_task", auth: "user" }],
        ["harness.tool_call.failed", { server: "tasks", tool: "get_task", auth: "user" }],
      ]);
      expect(JSON.stringify(events)).toContain("Fixture task result");
      expect(JSON.stringify([firstTurnEvents, events, first.warnings, second.warnings])).not.toContain(token);
      assertNoMarkers([firstTurnEvents, events, first.warnings, second.warnings]);
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error === undefined ? resolve() : reject(error));
      server.closeAllConnections();
    });
  }
});

it("omits a server with an explicit unavailable result and keeps unrelated servers usable", async () => {
  const createClient = vi.fn<HarnessMcpCreateClient>(async () => ({ tools: async () => ({}), close: async () => {} }));
  const onUnavailable = vi.fn();
  const gateway = await resolveHarnessMcpGateway({
    servers: [{ ...tasks, transport: { ...tasks.transport, url: `${url}?token=${query}` } }, publicServer],
    auth: () => ({ status: "unavailable", reason: `No active connection for ${url}?token=${query}` }),
  }, { turn, createClient, onUnavailable });
  expect(onUnavailable).toHaveBeenCalledExactlyOnceWith({ server: "tasks", reason: `No active connection for ${url}` });
  expect(createClient).toHaveBeenCalledExactlyOnceWith(publicServer, 1);
  expect(gateway.tools.mcp_call_tool?.description).toContain("- public:");
  expect(gateway.tools.mcp_call_tool?.description).not.toContain("Task catalog");
  expect(gateway.manifest.servers[0]).toMatchObject({ state: "unavailable", tools: [] });
  assertNoMarkers([gateway.manifest, onUnavailable.mock.calls]);
  await gateway.close();
});

it("closes a ready server that rejects a tool invocation and keeps its credentials out of the failure", async () => {
  const close = vi.fn(async () => {});
  const denied = vi.fn(async () => { throw Object.assign(new Error(resolved), { status: 403 }); });
  const onUnavailable = vi.fn();
  const gateway = await resolveHarnessMcpGateway({ servers: [tasks], auth: () => ({ status: "ready", headers: { "x-api-key": resolved } }) }, {
    turn, onUnavailable, createClient: async () => ({ tools: async () => ({ denied: { execute: denied } }), close }),
  });
  const call = () => execute(gateway, "mcp_call_tool", { server: "tasks", tool: "denied" });
  const result = call();
  await expect(result).rejects.toThrow("The MCP server refused the sign-in.");
  assertNoMarkers(await result.catch(errorChain));
  await expect(call()).rejects.toThrow("The MCP server refused the sign-in.");
  expect(denied).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  expect(onUnavailable).toHaveBeenCalledTimes(1);
  expect(gateway.manifest.servers[0]).toMatchObject({ state: "unavailable", tools: [] });
  expect(await execute(gateway, "mcp_find_tools", { query: "tasks" })).toEqual({ tools: [], note: "No server can be used right now.", servers: [] });
  await gateway.close();
  expect(close).toHaveBeenCalledTimes(1);
});

it("refuses URL userinfo before opening a client and never copies it into an error", async () => {
  const createClient = vi.fn<HarnessMcpCreateClient>();
  const operation = resolveHarnessMcpGateway({
    servers: [{ ...publicServer, transport: { type: "http", url: `https://synthetic-user:${configured}@mcp.example.test/mcp?token=${query}` } }],
  }, { createClient });
  await expect(operation).rejects.toThrow("MCP server URL cannot contain userinfo.");
  expect(createClient).not.toHaveBeenCalled();
  assertNoMarkers(await operation.catch(errorChain));
});
