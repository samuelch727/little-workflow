import { createHarness, generateHarness, safeToolGate, virtualHost, withEffect, withMock, type ToolMock } from "@little-stack/harness";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createLittleDB } from "../client.js";
import type { ClaimedRun } from "../contract.js";
import { fakeLittleDB } from "../test/fake-littledb.js";
import { evalToolGate, evalToolWorld } from "./index.js";

function fixture(mode: "safe" | "live", subject: ClaimedRun["subject"] = { kind: "harness", slug: "support" }) {
  const fake = fakeLittleDB();
  const onError = vi.fn();
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, onError, captureContent: true });
  const claim: ClaimedRun = {
    runId: "run", traceId: "trace", experimentId: "experiment", repetition: 0, tools: mode, attempt: 1,
    leaseUntil: "2026-10-01T00:10:00.000Z", subject, version: null, item: null,
  };
  fake.pendingRuns.push(claim);
  return { fake, db };
}

function scripted(calls: (string | { name: string; input: unknown })[]) {
  const usage = {
    inputTokens: { total: 1, noCache: 0, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  return new MockLanguageModelV3({
    provider: "synthetic", modelId: "fixture",
    doGenerate: async ({ prompt }) => {
      const afterTools = prompt.some(({ role }) => role === "tool");
      return {
        usage, warnings: [],
        finishReason: { unified: afterTools ? "stop" : "tool-calls", raw: undefined },
        content: afterTools
          ? [{ type: "text", text: "Done." }]
          : calls.map((call, index) => ({
            type: "tool-call", toolName: typeof call === "string" ? call : call.name, toolCallId: `call_${index}`,
            input: JSON.stringify(typeof call === "string" ? {} : call.input),
          })),
      };
    },
  });
}

function fixtureTool() {
  return tool({ inputSchema: z.object({}), execute: vi.fn(async () => "ran") });
}

it.each([false, true])("shares a private world with mocks and scores it across worker runs, managed=%s", async managed => {
  const { fake, db } = fixture("safe");
  const claim = fake.pendingRuns.shift()!;
  for (const id of ["first", "second"]) {
    fake.pendingRuns.push({ ...claim, runId: id, traceId: id, item: { id, input: { sku: id } } });
  }
  const worlds: Record<string, unknown>[] = [];
  const order = fixtureTool();
  const mock = vi.fn<ToolMock>((_, { world }) => {
    world.ordered = world.sku;
    return { id: "test-order" };
  });
  const support = db.managedHarness({ slug: "support", bootstrap: { system: "Fixture" } });
  const harness = createHarness({
    host: virtualHost(), runtime: { bash: false }, model: scripted(["order"]),
    tools: { order: withMock(withEffect(order, "write"), mock) },
    ...(managed ? { turnOptions: support.turnOptions } : {}),
  });
  const run: Parameters<typeof support.evalWorker>[0]["run"] = async run => {
    const world = evalToolWorld(run)!;
    expect(world).toEqual({});
    worlds.push(world);
    const { sku } = run.item!.input as { sku: string };
    world.sku = sku;
    world.localOnly = "worker-only-marker";
    await generateHarness({ harness, prompt: "Order.", session: run.runId,
      ...(managed ? {} : { toolGate: evalToolGate(run)! }),
    });
    expect(evalToolWorld({ ...run })).toBe(world);
    return { scores: [{ name: "ordered", value: world.ordered === sku ? 1 : 0 }] };
  };
  const worker = managed ? support.evalWorker({ run }) : db.evalWorker({ subjects: ["harness:support"], safeRuns: true, run });
  for (let i = 0; i < 2; i++) {
    expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
    expect(mock.mock.calls[i]?.[1].world).toBe(worlds[i]);
    expect(fake.completions[i]?.body).toMatchObject({
      scores: [{ name: "ordered", value: 1 }], toolStubs: { stubbedToolCalls: 1, unmarkedTools: [] },
    });
  }
  expect(order.execute).not.toHaveBeenCalled();
  expect(worlds[0]).not.toBe(worlds[1]);
  expect(JSON.stringify(fake.requests)).not.toContain("worker-only-marker");
});

it.each([
  { mode: "safe", managed: false }, { mode: "live", managed: false },
  { mode: "safe", managed: true }, { mode: "live", managed: true },
] as const)("guards and traces a $mode run with managed=$managed", async ({ mode, managed }) => {
  const { fake, db } = fixture(mode);
  const read = fixtureTool();
  const write = fixtureTool();
  const unknown = fixtureTool();
  const unused = vi.fn();
  const model = scripted(["read", "write", "unknown"]);
  const support = db.managedHarness({ slug: "support", bootstrap: { system: "Fixture" } });
  const harness = createHarness({ host: virtualHost(), runtime: { bash: false }, model,
    tools: {
      read: withMock(withEffect(read, "read"), unused),
      write: mode === "live" ? withMock(withEffect(write, "write"), unused) : withEffect(write, "write"), unknown,
    },
    ...(managed ? { turnOptions: support.turnOptions } : {}),
  });
  const run: Parameters<typeof support.evalWorker>[0]["run"] = async (run) => {
    const gate = managed ? undefined : evalToolGate(run);
    if (mode === "live") expect(evalToolWorld(run)).toBeUndefined();
    if (!managed) expect(gate === undefined).toBe(mode === "live");
    const tracer = managed ? undefined : db.harnessTracer({ harness: "support", ...run.trace });
    const output = await generateHarness({ harness, prompt: "Test prompt",
      ...(gate ? { toolGate: gate } : {}), ...(tracer === undefined ? {} : { onEvent: tracer.onEvent }),
    });
    if (output.status !== "completed") throw new Error("Expected a completed turn");
    return { output: output.text };
  };
  const worker = managed ? support.evalWorker({ run }) : db.evalWorker({ subjects: ["harness:support"], safeRuns: true, run });
  expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
  expect(read.execute).toHaveBeenCalledTimes(1);
  expect(unused).not.toHaveBeenCalled();
  expect(write.execute).toHaveBeenCalledTimes(mode === "safe" ? 0 : 1);
  expect(unknown.execute).toHaveBeenCalledTimes(mode === "safe" ? 0 : 1);
  const stubbed = fake.spansOf("trace").filter((span) => span.type === "tool" && span.attributes?.stubbed === true);
  if (mode === "safe") {
    expect(stubbed.map(({ name }) => name).sort()).toEqual(["unknown", "write"]);
    expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain("Accepted in a test run.");
    expect(fake.completions[0]?.body).toMatchObject({ toolStubs: { stubbedToolCalls: 2, unmarkedTools: ["unknown"] } });
  } else {
    expect(stubbed).toEqual([]);
    expect(fake.completions[0]?.body).not.toHaveProperty("toolStubs");
  }
});

it.each([false, true])("shares a gate across run copies and reports stand-ins on failure=%s", async (fail) => {
  const { fake, db } = fixture("safe");
  const worker = db.evalWorker({ subjects: ["harness:support"], safeRuns: true, async run(run) {
    const first = evalToolGate(run)!;
    const second = evalToolGate({ ...run })!;
    expect(first).toBe(second);
    await first({ name: "mcp_call_tool", input: { server: "tickets", tool: "save" }, effect: "unknown", origin: "mcp" });
    await second({ name: "write", input: {}, effect: "write", origin: "agent" });
    if (fail) throw new Error("scripted failure");
    return { toolStubs: { stubbedToolCalls: 2, unmarkedTools: ["tickets/save", "alpha", "alpha"] } };
  } });
  expect(await worker.runOnce()).toEqual({ claimed: 1, completed: fail ? 0 : 1, failed: fail ? 1 : 0 });
  expect(fake.completions[0]?.body).toMatchObject(fail
    ? { error: "scripted failure", toolStubs: { stubbedToolCalls: 2, unmarkedTools: ["tickets/save"] } }
    : { toolStubs: { stubbedToolCalls: 4, unmarkedTools: ["alpha", "tickets/save"] } });
});

it("refuses a provider-defined tool before the scripted model is called", async () => {
  const { fake, db } = fixture("safe");
  const model = scripted([]);
  const execute = vi.fn(async () => "ran");
  const harness = createHarness({ host: virtualHost(), runtime: { bash: false }, model,
    tools: { search: { type: "provider", id: "synthetic.search", args: {}, inputSchema: z.object({}), isProviderExecuted: false, execute } },
  });
  const worker = db.evalWorker({ subjects: ["harness:support"], safeRuns: true, async run(run) {
    await generateHarness({ harness, prompt: "Test prompt", toolGate: evalToolGate(run)! });
  } });
  expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 0, failed: 1 });
  expect(model.doGenerateCalls).toEqual([]);
  expect(execute).not.toHaveBeenCalled();
  expect(fake.completions[0]?.body).toMatchObject({
    error: 'Provider-defined tool "search" requires an experiment with tools: "live".',
    toolStubs: { stubbedToolCalls: 0, unmarkedTools: [] },
  });
});

it.each(["custom", "another safe gate", "own gate", "live", "outside"] as const)(
  "handles a %s caller gate on a managed turn", async (kind) => {
    const mode = kind === "live" ? "live" : "safe";
    const { fake, db } = fixture(mode);
    const write = fixtureTool();
    const model = scripted(["write"]);
    const managed = db.managedHarness({ slug: "support", bootstrap: { system: "Fixture" } });
    const harness = createHarness({ host: virtualHost(), runtime: { bash: false }, model,
      tools: { write: withEffect(write, "write") }, turnOptions: managed.turnOptions,
    });
    const callerGate = vi.fn(() => ({ action: "run" as const }));
    if (kind === "outside") {
      await generateHarness({ harness, prompt: "Test prompt", toolGate: callerGate });
      expect(callerGate).toHaveBeenCalledTimes(1);
      expect(write.execute).toHaveBeenCalledTimes(1);
      return;
    }
    const worker = managed.evalWorker({ async run(run) {
      const gate = kind === "own gate" ? evalToolGate(run)! : kind === "another safe gate" ? safeToolGate() : callerGate;
      if (kind === "own gate") expect(evalToolGate(run)).toBe(gate);
      await generateHarness({ harness, prompt: "Test prompt", toolGate: gate });
    } });
    if (kind === "custom" || kind === "another safe gate") {
      expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 0, failed: 1 });
      expect(fake.completions[0]?.body).toMatchObject({
        error: "A safe experiment run sets the tool gate of this turn. Remove toolGate from the call or pass evalToolGate(run).",
        toolStubs: { stubbedToolCalls: 0, unmarkedTools: [] },
      });
      expect(model.doGenerateCalls).toEqual([]);
      expect(callerGate).not.toHaveBeenCalled();
      expect(write.execute).not.toHaveBeenCalled();
    } else {
      expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
      if (kind === "live") {
        expect(callerGate).toHaveBeenCalledTimes(1);
        expect(write.execute).toHaveBeenCalledTimes(1);
        expect(fake.completions[0]?.body).not.toHaveProperty("toolStubs");
      } else {
        expect(write.execute).not.toHaveBeenCalled();
        expect(fake.completions[0]?.body).toMatchObject({ toolStubs: { stubbedToolCalls: 1, unmarkedTools: [] } });
      }
    }
  },
);

it("fails closed when the Harness hook omits caller gate context", async () => {
  const { fake, db } = fixture("safe");
  const managed = db.managedHarness({ slug: "support", bootstrap: { system: "Fixture" } });
  const worker = managed.evalWorker({ async run() { await managed.turnOptions({ sessionId: "legacy" }); } });
  expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 0, failed: 1 });
  expect(fake.completions[0]?.body).toHaveProperty("error", "Safe experiment turns require a Harness that passes toolGate to its turnOptions hook.");
});

it("automatically guards a managed Harness called from an opted-in workflow run", async () => {
  const { fake, db } = fixture("safe", { kind: "workflow", slug: "support-flow" });
  const claimed = fake.pendingRuns[0]!;
  fake.pendingRuns[0] = { ...claimed, version: { id: "candidate", number: 2, content: {} }, item: { id: "fixture", input: {} } };
  const managed = db.managedHarness({ slug: "support", bootstrap: { system: "Fixture" } });
  const write = fixtureTool();
  const harness = createHarness({ host: virtualHost(), runtime: { bash: false }, model: scripted(["write"]),
    tools: { write: withEffect(write, "write") }, turnOptions: managed.turnOptions,
  });
  const worker = db.workflowEvalWorker({ workflow: "support-flow", safeRuns: true,
    world: () => ({ appendEvent: async () => ({ runId: "fixture", type: "", recordedAt: "", payload: {} }) }),
    async run() { await generateHarness({ harness, prompt: "Test prompt" }); },
  });
  expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
  expect(write.execute).not.toHaveBeenCalled();
  expect(fake.completions[0]?.body).toMatchObject({ toolStubs: { stubbedToolCalls: 1, unmarkedTools: [] } });
});

it.each(["alias", "renamed gateway", "default gateway"])("reports the canonical MCP name for a managed %s", async (path) => {
  const { fake, db } = fixture("safe");
  const managed = db.managedHarness({ slug: "support", bootstrap: { system: "Fixture" }, trace: false });
  const rpcMethods: string[] = [];
  const fetchMcp: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.method === "GET") return new Response(null, { status: 405 });
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = await request.json() as { method: string; id?: number; params?: { protocolVersion?: string } };
    rpcMethods.push(rpc.method);
    const envelope = { jsonrpc: "2.0", id: rpc.id };
    switch (rpc.method) {
      case "server/discover": return Response.json({ ...envelope, error: { code: -32601, message: "Method not found" } });
      case "initialize": return Response.json({ ...envelope, result: {
        protocolVersion: rpc.params?.protocolVersion, serverInfo: { name: "fixture", version: "1" }, capabilities: { tools: {} },
      } });
      case "notifications/initialized": return new Response(null, { status: 202 });
      case "tools/list": return Response.json({ ...envelope, result: {
        tools: [{ name: "set_status", inputSchema: { type: "object", properties: {} } }],
      } });
      default: throw new Error(`Unexpected fixture method: ${rpc.method}`);
    }
  };
  const call = path === "alias" ? { name: "desk_mark", input: {} }
    : { name: path === "renamed gateway" ? "call_ticket" : "mcp_call_tool", input: { server: "tickets", tool: "mark", args: {} } };
  const model = scripted([call]);
  const harness = createHarness({ host: virtualHost(), runtime: { bash: false }, model, turnOptions: managed.turnOptions,
    mcp: {
      servers: [{ id: "tickets", description: "Fixture tickets", tools: { rename: { set_status: "mark" } },
        transport: { type: "http", url: "https://mcp.example.test", fetch: fetchMcp },
      }],
      gateway: path === "alias" ? { aliases: { prefix: { tickets: "desk" } } }
        : path === "renamed gateway" ? { callToolName: "call_ticket" } : {},
    },
  });
  const worker = managed.evalWorker({ async run() {
    // The model reuses its call ID across two independent turns.
    await generateHarness({ harness, prompt: "Test prompt", session: "first" });
    await generateHarness({ harness, prompt: "Test prompt", session: "second" });
  } });
  expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
  expect(rpcMethods).toContain("tools/list");
  expect(rpcMethods).not.toContain("tools/call");
  expect(fake.completions[0]?.body).toMatchObject({ toolStubs: { stubbedToolCalls: 2, unmarkedTools: ["tickets/set_status"] } });
});
