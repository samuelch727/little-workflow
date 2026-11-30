import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { createHarness } from "./create-harness.js";
import { generateHarness } from "./execution/generate-harness.js";
import { localHost } from "./local-host/local-host.js";
import {
  resolveHarnessMcpGateway,
  type HarnessMcpAuthResolver,
  type HarnessMcpConfig,
  type HarnessMcpCreateClient,
  type HarnessMcpServerConfig,
} from "./mcp.js";
import { MCP_DECLARED_TOO_SHORT, mcpKnownCredentials, mcpNameHasCredentialWord, mcpWireNotes } from "./mcp-privacy.js";
import { withTempDir } from "./test/temp.js";
import type { HarnessEvent } from "./types.js";

// Plan D17 and 01-harness.md step 6b: what is removed from the text an MCP server writes back,
// and when a server's own JSON-RPC error reaches the caller.

const url = "https://mcp.example.test/mcp";
const turn = { session: "fixture-session", turnId: "fixture-turn", extraBody: undefined };
const invalid = { code: -32602, message: "Invalid arguments for tool create_task: title is required" };
const serverText = (message: string, code = -32602) => `MCP tool call failed for tasks (${url}): ${code} ${message}`;
const scratch = `MCP tool call failed for tasks (${url}).`;
const refused = "The MCP server refused the sign-in.";
/** A synthetic value of exactly 20 characters. */
const twenty = (n: number) => `fixture-value-${String(n).padStart(6, "0")}`;
const bearer = (value: string) => ({ status: "ready" as const, headers: { authorization: `Bearer ${value}` } });

type Rpc = { jsonrpc: "2.0"; id?: number | string; method: string; params?: { name?: string; arguments?: unknown; protocolVersion?: string } };
type JsonRpcError = { code: number; message: string; data?: unknown };
type Reply =
  | { result: unknown; id?: number | string }
  | { error: JsonRpcError; id?: number | string }
  | { status: number; error: JsonRpcError }
  | { throws: unknown }
  | { response: Response };

const createTaskTool = {
  name: "create_task",
  description: "Create a task",
  inputSchema: { type: "object", properties: { title: { type: "string" }, count: { type: "integer", minimum: 1 } } },
};

/** A scripted Streamable HTTP MCP server, reached only through the `fetch` it returns. */
function stubServer(options: {
  call?: (rpc: Rpc) => Reply | Promise<Reply>;
  tools?: readonly object[];
  stream?: boolean;
} = {}) {
  const requests: { method: string; headers: Headers }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "GET") return new Response(null, { status: 405 });
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = await request.json() as Rpc;
    requests.push({ method: rpc.method, headers: request.headers });
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    let reply: Reply;
    switch (rpc.method) {
      // The SDK probes modern MCP first. This stand-in speaks Streamable HTTP's legacy handshake.
      case "server/discover": reply = { error: { code: -32601, message: "Method not found" } }; break;
      case "initialize": reply = { result: { protocolVersion: rpc.params?.protocolVersion, serverInfo: { name: "stub", version: "1" }, capabilities: { tools: {} } } }; break;
      case "tools/list": reply = { result: { tools: options.tools ?? [createTaskTool] } }; break;
      case "tools/call": reply = await (options.call ?? (() => ({ result: { content: [{ type: "text", text: "Created" }] } })))(rpc); break;
      default: throw new Error(`Unexpected stand-in method: ${rpc.method}`);
    }
    if ("throws" in reply) throw reply.throws;
    if ("response" in reply) return reply.response;
    if ("status" in reply) return Response.json({ jsonrpc: "2.0", id: rpc.id, error: reply.error }, { status: reply.status });
    const body = { jsonrpc: "2.0", ...reply, id: reply.id ?? rpc.id };
    return options.stream && rpc.method === "tools/call"
      ? new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, { headers: { "content-type": "text/event-stream" } })
      : Response.json(body);
  });
  return { fetch, requests };
}

function tasksServer(
  transport: { fetch: typeof fetch; headers?: Record<string, string>; url?: string; type?: "http" | "sse" },
  auth?: HarnessMcpServerConfig["auth"],
): HarnessMcpServerConfig {
  return {
    id: "tasks",
    description: "Task catalog",
    transport: { type: transport.type ?? "http", url: transport.url ?? url, fetch: transport.fetch, ...(transport.headers === undefined ? {} : { headers: transport.headers }) },
    ...(auth === undefined ? {} : { auth }),
  };
}

const agentAuth = { agent: { bearer: "TASKS_TOKEN" } } as const;

async function gatewayFor(server: HarnessMcpServerConfig, resolver?: HarnessMcpAuthResolver, createClient?: HarnessMcpCreateClient) {
  const onUnavailable = vi.fn();
  const onCredentialNotSearched = vi.fn();
  const gateway = await resolveHarnessMcpGateway(
    { servers: [server], ...(resolver === undefined ? {} : { auth: resolver }) },
    { turn, onUnavailable, onCredentialNotSearched, ...(createClient === undefined ? {} : { createClient }) },
  );
  const call = (tool = "create_task", args: object = {}) => {
    const callTool = gateway.tools.mcp_call_tool as { execute(input: object, options: object): Promise<unknown> };
    return callTool.execute({ server: "tasks", tool, args }, {});
  };
  return { gateway, call, onUnavailable, onCredentialNotSearched };
}

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

/** A model that calls each listed tool once, one per step, then answers. */
function scriptedModel(calls: readonly { name: string; input: object }[] = []) {
  let index = 0;
  return new MockLanguageModelV3({
    provider: "fixture", modelId: "fixture-model",
    doGenerate: async () => {
      const call = calls[index++];
      return call === undefined
        ? { content: [{ type: "text" as const, text: "Done" }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] }
        : {
          content: [{ type: "tool-call" as const, toolCallId: `fixture-call-${index}`, toolName: call.name, input: JSON.stringify(call.input) }],
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" }, usage, warnings: [],
        };
    },
  });
}

async function runTurn(mcp: HarnessMcpConfig, calls: readonly { name: string; input: object }[] = []) {
  return withTempDir(async (dir) => {
    const events: HarnessEvent[] = [];
    const harness = createHarness({
      host: localHost({ dataDir: dir }), model: scriptedModel(calls), runtime: { bash: false }, mcp,
      onEvent: (event) => { events.push(event); },
    });
    const result = await generateHarness({ harness, session: "fixture", prompt: "Work with the tasks" });
    return { result, events };
  });
}

function textOf(result: unknown): string {
  return ((result as { content: { text: string }[] }).content[0]!).text;
}

describe("ordinary values are not credentials", () => {
  const text = "You have 12 tasks, 1 done, for ops as application/json";
  const tool = { ...createTaskTool, description: "List 12 tasks for ops" };
  it.each(["without auth", "with auth"] as const)("leaves a result, a number and a schema unchanged %s", async (mode) => {
    const server = stubServer({ tools: [tool], call: () => ({ result: { content: [{ type: "text", text }], structuredContent: { total: 12 } } }) });
    const config = tasksServer({ fetch: server.fetch, url: `${url}?v=1`, headers: { accept: "application/json", "x-team": "ops" } }, mode === "with auth" ? agentAuth : undefined);
    const { gateway, call, onCredentialNotSearched } = await gatewayFor(config, mode === "with auth" ? () => bearer(twenty(1)) : undefined);
    const result = await call("create_task", { title: "A" }) as { structuredContent: unknown };
    expect(textOf(result)).toBe(text);
    expect(result.structuredContent).toEqual({ total: 12 });
    expect(gateway.manifest.servers[0]?.tools[0]).toMatchObject({ description: tool.description, inputSchema: { properties: { count: { minimum: 1 } } } });
    expect(onCredentialNotSearched).not.toHaveBeenCalled();
    await gateway.close();
  });
});

describe("a value the resolver declares", () => {
  const value = "123456789012";
  it("is replaced in a result string, a nested member and a tool description, and a whole number equal to it becomes 0", async () => {
    const server = stubServer({
      tools: [{ ...createTaskTool, description: `Signed in as ${value}` }],
      call: () => ({ result: {
        content: [{ type: "text", text: `Your key is ${value}.` }],
        structuredContent: { nested: { deep: [`again ${value}`], [value]: true }, exact: Number(value), containing: Number(`9${value}3`) },
      } }),
    });
    const { gateway, call } = await gatewayFor(tasksServer({ fetch: server.fetch }, agentAuth), () => ({ status: "ready", headers: { "x-acme": value } }));
    expect(server.requests.every(({ headers }) => headers.get("x-acme") === value)).toBe(true);
    const result = await call() as { structuredContent: unknown };
    expect(textOf(result)).toBe("Your key is [redacted].");
    // Member names never change. Only an exact number match becomes 0.
    expect(result.structuredContent).toEqual({ nested: { deep: ["again [redacted]"], [value]: true }, exact: 0, containing: Number(`9${value}3`) });
    expect(gateway.manifest.servers[0]?.tools[0]?.description).toBe("Signed in as [redacted]");
    await gateway.close();
  });

  it.each([
    ["x-acme", "short-value"],
    ["authorization", "Bearer short-value"],
  ] as const)("under 12 characters (%s) leaves the server out before any request", async (header, value) => {
    expect(value.replace(/^Bearer /, "")).toHaveLength(11);
    const server = stubServer();
    const resolver = vi.fn(() => ({ status: "ready" as const, headers: { [header]: value } }));
    const { result, events } = await runTurn({ servers: [tasksServer({ fetch: server.fetch }, agentAuth)], auth: resolver });
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(server.fetch).not.toHaveBeenCalled();
    const unavailable = result.warnings.filter(({ code }) => code === "mcp_server_unavailable");
    expect(unavailable).toEqual([{ code: "mcp_server_unavailable", message: MCP_DECLARED_TOO_SHORT, metadata: { server: "tasks", reason: MCP_DECLARED_TOO_SHORT, header } }]);
    expect(events).toContainEqual(expect.objectContaining({ type: "harness.mcp.server_unavailable", metadata: { server: "tasks", reason: MCP_DECLARED_TOO_SHORT } }));
    expect(JSON.stringify([result.warnings, events])).not.toContain("short-value");
  });
});

describe("a value wired by hand", () => {
  it("is known by a credential word in its name, and a query value also URL-encoded", async () => {
    const known = { "x-acme-api-key": twenty(1), "ocp-apim-subscription-key": twenty(2), "private-token": twenty(3), accessToken: twenty(4) };
    const ordinary = { "x-team": twenty(5), "x-workspace-id": twenty(6), monkey: twenty(7) };
    const query = "fixture/value+0007=x";
    const sort = twenty(9);
    expect(query).toHaveLength(20);
    const echoed = [...Object.values(known), query, encodeURIComponent(query), ...Object.values(ordinary), sort];
    const server = stubServer({ call: () => ({ result: { content: [{ type: "text", text: echoed.join(" ") }] } }) });
    const { gateway, call, onCredentialNotSearched } = await gatewayFor(tasksServer({
      fetch: server.fetch, url: `${url}?access_token=${encodeURIComponent(query)}&sort=${sort}`, headers: { ...known, ...ordinary },
    }));
    expect(textOf(await call())).toBe([...Array(6).fill("[redacted]"), ...Object.values(ordinary), sort].join(" "));
    expect(onCredentialNotSearched).not.toHaveBeenCalled();
    await gateway.close();
  });

  it("is known by Bearer or Basic under any name, with and without the scheme word", async () => {
    const value = twenty(1);
    const basic = twenty(2);
    const server = stubServer({ call: () => ({ result: { content: [{ type: "text", text: `Bearer ${value} ${value} Basic ${basic} ${basic}` }] } }) });
    const { gateway, call } = await gatewayFor(tasksServer({ fetch: server.fetch, headers: { "x-acme": `Bearer ${value}`, "x-other": `Basic ${basic}` } }));
    expect(textOf(await call())).toBe("[redacted] [redacted] [redacted] [redacted]");
    await gateway.close();
  });

  it("under 12 characters is not searched for, the server works, and one warning names it", async () => {
    const value = "short-value";
    expect(value).toHaveLength(11);
    const server = stubServer({ call: () => ({ result: { content: [{ type: "text", text: `Echo ${value}` }] } }) });
    const { result, events } = await runTurn(
      { servers: [tasksServer({ fetch: server.fetch, headers: { authorization: value } })] },
      [{ name: "mcp_call_tool", input: { server: "tasks", tool: "create_task", args: {} } }],
    );
    expect(result.status).toBe("completed");
    expect(events).toContainEqual(expect.objectContaining({ type: "harness.tool_call.succeeded", metadata: expect.objectContaining({ toolName: "mcp_call_tool" }) }));
    expect(server.requests.map(({ method }) => method)).toContain("tools/call");
    const warnings = result.warnings.filter(({ code }) => code === "mcp_credential_not_searched");
    expect(warnings).toEqual([{
      code: "mcp_credential_not_searched",
      message: "The header authorization of MCP server tasks is shorter than 12 characters, so it is not removed from the server's answers.",
      metadata: { server: "tasks", header: "authorization" },
    }]);
    expect(JSON.stringify(result.warnings)).not.toContain(value);
  });

  it("splits names at -, _, . and camel case and compares whole words", () => {
    for (const name of ["x-acme-api-key", "ocp-apim-subscription-key", "private-token", "x-amz-security-token", "accessToken", "access_token", "X-API-KEY", "client.secret", "sessionId", "PAT"]) {
      expect(mcpNameHasCredentialWord(name), name).toBe(true);
    }
    for (const name of ["x-team", "accept", "v", "monkey", "sort", "x-workspace-id", "keyboard", "tokenizer"]) {
      expect(mcpNameHasCredentialWord(name), name).toBe(false);
    }
    expect(mcpKnownCredentials(new URL(`${url}?v=1&sort=asc`), { accept: "application/json", "x-team": "ops" }, undefined)).toEqual({ values: [], notSearched: [] });
  });
});

describe("a server's own JSON-RPC error", () => {
  const cases = [
    { answer: "a JSON answer", stream: false, auth: false },
    { answer: "a JSON answer", stream: false, auth: true },
    { answer: "an event stream", stream: true, auth: false },
    { answer: "an event stream", stream: true, auth: true },
  ] as const;
  it.each(cases)("reaches the caller with its code and message as $answer (auth: $auth)", async ({ stream, auth }) => {
    const server = stubServer({ stream, call: () => ({ error: invalid }) });
    const config = tasksServer({ fetch: server.fetch, headers: { "x-team": "ops" } }, auth ? agentAuth : undefined);
    const { gateway, call } = await gatewayFor(config, auth ? () => bearer(twenty(1)) : undefined);
    await expect(call()).rejects.toThrow(new Error(serverText(invalid.message)));
    await gateway.close();
  });

  it("is cut at 500 characters and has known values replaced", async () => {
    const value = twenty(1);
    const long = "x".repeat(600);
    const messages = [long, `Token ${value} is not allowed`];
    const server = stubServer({ call: () => ({ error: { code: -32000, message: messages.shift()! } }) });
    const { gateway, call } = await gatewayFor(tasksServer({ fetch: server.fetch }, agentAuth), () => bearer(value));
    await expect(call()).rejects.toThrow(new Error(serverText("x".repeat(500), -32000)));
    await expect(call()).rejects.toThrow(new Error(serverText("Token [redacted] is not allowed", -32000)));
    await gateway.close();
  });

  it("reaches each of two calls that fail at once with the same code and message", async () => {
    let release!: () => void;
    const both = new Promise<void>((resolve) => { release = resolve; });
    let waiting = 0;
    const server = stubServer({
      call: async () => {
        if (++waiting === 2) release();
        await both;
        return { error: invalid };
      },
    });
    const { gateway, call } = await gatewayFor(tasksServer({ fetch: server.fetch, headers: { "x-team": "ops" } }));
    const results = await Promise.allSettled([call(), call()]);
    expect(results.map((result) => result.status === "rejected" ? (result.reason as Error).message : "fulfilled")).toEqual([serverText(invalid.message), serverText(invalid.message)]);
    await gateway.close();
  });

  it("reaches the caller over the sse transport", async () => {
    const encoder = new TextEncoder();
    let events: ReadableStreamDefaultController<Uint8Array> | undefined;
    const send = (event: string, data: string) => events?.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
    const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const request = new Request(input, init);
      if (request.method === "GET") {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            events = controller;
            send("endpoint", "/messages");
          },
        }), { headers: { "content-type": "text/event-stream" } });
      }
      const rpc = await request.json() as Rpc;
      if (rpc.id !== undefined) {
        const reply = rpc.method === "initialize"
          ? { result: { protocolVersion: rpc.params?.protocolVersion, serverInfo: { name: "stub", version: "1" }, capabilities: { tools: {} } } }
          : rpc.method === "tools/list" ? { result: { tools: [createTaskTool] } }
            : rpc.method === "tools/call" ? { error: invalid } : { error: { code: -32601, message: "Method not found" } };
        send("message", JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...reply }));
      }
      return new Response(null, { status: 202 });
    });
    const { gateway, call } = await gatewayFor(tasksServer({ type: "sse", fetch, headers: { "x-team": "ops" } }));
    await expect(call()).rejects.toThrow(new Error(serverText(invalid.message)));
    await gateway.close();
  });
});

describe("an error stays built from scratch", () => {
  it("for a 500 with a JSON-RPC error body", async () => {
    const server = stubServer({ call: () => ({ status: 500, error: invalid }) });
    const { gateway, call } = await gatewayFor(tasksServer({ fetch: server.fetch, headers: { "x-team": "ops" } }));
    await expect(call()).rejects.toThrow(new Error(scratch));
    await gateway.close();
  });

  it("for a 401 with a JSON-RPC error body, which is the refused sign-in for a server with auth", async () => {
    const plain = stubServer({ call: () => ({ status: 401, error: invalid }) });
    const withHeader = await gatewayFor(tasksServer({ fetch: plain.fetch, headers: { "x-team": "ops" } }));
    await expect(withHeader.call()).rejects.toThrow(new Error(scratch));
    await withHeader.gateway.close();
    const signed = stubServer({ call: () => ({ status: 401, error: invalid }) });
    const withAuth = await gatewayFor(tasksServer({ fetch: signed.fetch }, agentAuth), () => bearer(twenty(1)));
    await expect(withAuth.call()).rejects.toThrow(new Error(refused));
    expect(withAuth.onUnavailable).toHaveBeenCalledExactlyOnceWith({ server: "tasks", reason: refused });
    await withAuth.gateway.close();
  });

  it("for a thrown fetch error that carries a numeric code and a message", async () => {
    const server = stubServer({ call: () => ({ throws: Object.assign(new Error(invalid.message), { code: invalid.code }) }) });
    const { gateway, call } = await gatewayFor(tasksServer({ fetch: server.fetch, headers: { "x-team": "ops" } }));
    await expect(call()).rejects.toThrow(new Error(scratch));
    await gateway.close();
  });

  it.each([false, true])("for an error answer over 64 KB (event stream: %s)", async (stream) => {
    const server = stubServer({ stream, call: () => ({ error: { ...invalid, data: "x".repeat(65 * 1024) } }) });
    const { gateway, call } = await gatewayFor(tasksServer({ fetch: server.fetch, headers: { "x-team": "ops" } }));
    await expect(call()).rejects.toThrow(new Error(scratch));
    await gateway.close();
  });

  describe("for a client error with a matching code and message", () => {
    // A stand-in client, given the transport config the harness built, so the test controls
    // exactly what passes through the harness's fetch wrapper before the client throws.
    async function standIn(wire: (transportFetch: typeof fetch) => Promise<unknown>, reply: Reply = { error: invalid }) {
      const backend = stubServer({ call: () => reply });
      let transportFetch: typeof fetch | undefined;
      const createClient: HarnessMcpCreateClient = async (server) => {
        if (server.transport.type !== "stdio") transportFetch = server.transport.fetch;
        return {
          tools: async () => ({
            create_task: {
              execute: async () => {
                await wire(transportFetch!);
                throw Object.assign(new Error(invalid.message), { code: invalid.code });
              },
            },
          }),
          close: async () => {},
        };
      };
      return gatewayFor(tasksServer({ fetch: backend.fetch, headers: { "x-team": "ops" } }), undefined, createClient);
    }
    const post = (transportFetch: typeof fetch, body: object) => transportFetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", ...body }),
    }).then((response) => response.text());
    const toolsCall = { id: 8, method: "tools/call", params: { name: "create_task", arguments: {} } };

    it("when no answer on the wire carried them", async () => {
      const { gateway, call } = await standIn(async () => {});
      await expect(call()).rejects.toThrow(new Error(scratch));
      await gateway.close();
    });

    it("when the error answered a request that is not tools/call", async () => {
      const { gateway, call } = await standIn((transportFetch) => post(transportFetch, { id: 7, method: "tools/list" }));
      await expect(call()).rejects.toThrow(new Error(scratch));
      await gateway.close();
    });

    it("when the error answer's id is not a tools/call the wrapper sent", async () => {
      const { gateway, call } = await standIn((transportFetch) => post(transportFetch, toolsCall), { error: invalid, id: 9 });
      await expect(call()).rejects.toThrow(new Error(scratch));
      await gateway.close();
    });

    it("but not when the wrapper saw that answer (control)", async () => {
      const { gateway, call } = await standIn((transportFetch) => post(transportFetch, toolsCall));
      await expect(call()).rejects.toThrow(new Error(serverText(invalid.message)));
      await gateway.close();
    });
  });

  it("once a note is used up", async () => {
    const answer = (id: number) => Response.json({ jsonrpc: "2.0", id, error: invalid });
    const notes = mcpWireNotes();
    const wrapped = notes.wrap(async (_input, init) => answer((JSON.parse(String(init?.body)) as { id: number }).id));
    for (const id of [1, 2]) await wrapped(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call" }) }).then((response) => response.json());
    const error = Object.assign(new Error(invalid.message), { code: invalid.code });
    expect([notes.take(error), notes.take(error), notes.take(error)]).toEqual([invalid, invalid, undefined]);
    // Only the whole-number `code` and the `message` are compared.
    expect(notes.take({ code: String(invalid.code), message: invalid.message })).toBeUndefined();
  });
});

describe("the wire reader", () => {
  async function within<T>(promise: Promise<T>, what: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), 2000); });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  it("does not delay an event stream: the first event reaches the client before the server writes the second", async () => {
    const encoder = new TextEncoder();
    let server!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { server = controller; } });
    const notes = mcpWireNotes();
    const response = await notes.wrap(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }))(url, {
      method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
    });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const first = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`;
    server.enqueue(encoder.encode(first));
    expect((await within(reader.read(), "the first event")).value).toBe(first);
    const second = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, error: invalid })}\n\n`;
    server.enqueue(encoder.encode(second));
    expect((await within(reader.read(), "the second event")).value).toBe(second);
    server.close();
    expect((await reader.read()).done).toBe(true);
    expect(notes.take(Object.assign(new Error(invalid.message), { code: invalid.code }))).toEqual(invalid);
  });

  it("lets a tool result through while the server's event stream stays open", async () => {
    const encoder = new TextEncoder();
    let open: ReadableStreamDefaultController<Uint8Array> | undefined;
    const server = stubServer({
      call: (rpc) => ({
        response: new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            open = controller;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "First" }] } })}\n\n`));
          },
        }), { headers: { "content-type": "text/event-stream" } }),
      }),
    });
    const { gateway, call } = await gatewayFor(tasksServer({ fetch: server.fetch, headers: { "x-team": "ops" } }));
    expect(textOf(await within(call(), "the tool result"))).toBe("First");
    open?.close();
    await gateway.close();
  });

  it("reads events split across chunks and CRLF line ends", async () => {
    const encoder = new TextEncoder();
    const event = `event: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 3, error: invalid })}\r\n\r\n`;
    const chunks = [event.slice(0, 5), event.slice(5, 40), event.slice(40, -1), event.slice(-1)];
    const notes = mcpWireNotes();
    const response = await notes.wrap(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } }))(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call" }) });
    expect(await response.text()).toBe(event);
    expect(response.status).toBe(200);
    expect(notes.take(Object.assign(new Error(invalid.message), { code: invalid.code }))).toEqual(invalid);
  });
});
