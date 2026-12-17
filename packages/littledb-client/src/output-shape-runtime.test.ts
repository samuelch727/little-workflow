import { createRequire } from "node:module";
import { createHarness, generateHarness, streamHarness, virtualHost, type HarnessTraceOptions } from "@little-stack/harness";
import { defineWorkflow, runWorkflow, virtualWorld, type World } from "@little-stack/workflow";
import { Output, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { createLittleDB } from "./client.js";
import { createTransport } from "./http.js";
import { createResolver } from "./resolve.js";
import { declaredShapes, harnessOutputShape, shapeHash } from "./output-shape.js";
import { createShapeUploads } from "./shape-uploads.js";
import { fakeLittleDB } from "./test/fake-littledb.js";

const { InMemoryFs } = createRequire(import.meta.resolve("@little-stack/workflow"))("just-bash") as {
  InMemoryFs: new () => NonNullable<World["files"]>;
};
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const finishReason = { unified: "stop", raw: "stop" } as const;
const inputSchema = z.object({ query: z.string() });
const output = Output.array({ element: z.string().min(1) });
const override = Output.choice({ options: ["manual", "automatic"] });
const inputTypes = { answer: { description: "Answer a question.", inputSchema, output } };

let fixtureId = 0;

function fixture() {
  const server = fakeLittleDB({ apiKey: `ldb_shape_fixture_${++fixtureId}` });
  const onError = vi.fn();
  const db = createLittleDB({ url: server.url, apiKey: server.apiKey, fetch: server.fetch, onError });
  return { server, db, onError };
}

function modelFor(text: string) {
  return new MockLanguageModelV3({
    doGenerate: async () => ({ content: [{ type: "text", text }], finishReason, usage, warnings: [] }),
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "text" });
          controller.enqueue({ type: "text-delta", id: "text", delta: text });
          controller.enqueue({ type: "text-end", id: "text" });
          controller.enqueue({ type: "finish", finishReason, usage });
          controller.close();
        },
      }),
    }),
  });
}

function workflow() {
  return defineWorkflow({
    id: "shape-example",
    input: inputSchema,
    output: z.object({ answer: z.string() }),
    tools: { answer: tool({ inputSchema, execute: ({ query }) => ({ answer: query }) }) },
    plan: { steps: [{ id: "answer", uses: "tool.call", with: { tool: "answer" },
      input: { query: "{{ input.query }}" }, output: { mode: "object", schema: { type: "object" } } }] },
  });
}

it.each(["generate", "stream"])("records declared and overriding parsed output through %sHarness", async (mode) => {
  const { server, db, onError } = fixture();
  const tracer = db.harnessTracer({ harness: "support", traceId: "episode" });
  const host = virtualHost();
  const turn = async (session: string, model: MockLanguageModelV3, options: { output?: typeof override } = {}) => {
    const harness = createHarness({ host, model, runtime: { bash: false }, inputTypes, onEvent: tracer.onEvent });
    const call = { harness, session, type: "answer", input: { query: "fixture" }, ...options };
    if (mode === "generate") {
      const result = await generateHarness(call);
      return result.status === "completed" ? result.output : undefined;
    }
    const result = streamHarness(call);
    await result.finished;
    return result.output;
  };
  try {
    expect(await turn("first", modelFor('{"elements":["one"]}'))).toEqual(["one"]);
    const largeValue = ["界".repeat(600)];
    expect(await turn("second", modelFor(JSON.stringify({ elements: largeValue })))).toEqual(largeValue);
    expect(await turn("override", modelFor('{"result":"manual"}'), { output: override })).toBe("manual");
    await db.flush();
    const shapes = (await declaredShapes({ config: { inputTypes } })).answer!;
    const inputShapeHash = shapeHash(shapes.input!);
    const outputShapeHash = shapeHash(shapes.output!);
    const turns = [...server.spans.values()].filter(span => span.type === "agent" && span.parentId === "root");
    expect(turns).toHaveLength(3);
    expect(turns.slice(0, 2)).toMatchObject([
      { output: ["one"], attributes: { shapeKey: "answer", inputShapeHash, outputShapeHash } },
      { output: largeValue, attributes: { shapeKey: "answer", inputShapeHash, outputShapeHash } },
    ]);
    expect(turns[2]).toMatchObject({
      output: "manual",
      attributes: { inputShapeHash, outputShapeHash: shapeHash((await harnessOutputShape(override))!), outputShapeOverride: true },
    });
    expect(turns[2]?.attributes).not.toHaveProperty("shapeKey");
    expect(server.spans.get("episode/root")?.attributes).not.toHaveProperty("outputShapeHash");
    expect(server.requests.filter(request => request.path.startsWith("/v1/output-shapes/"))).toHaveLength(3);
    expect(server.shapes.get(outputShapeHash)).toMatchObject({ type: "array", items: { type: "string" } });
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await db.shutdown();
  }
});

const traceValue = ["synthetic-content-" + "界".repeat(80)];
const modelText = JSON.stringify({ elements: traceValue });
const fallbacks: { name: string; trace: HarnessTraceOptions; expected?: string }[] = [
  {
    name: "UTF-8 overflow",
    trace: { content: { maxInlineBytes: 160, previewBytes: 90 } },
    expected: modelText.slice(0, 90),
  },
  {
    name: "redacted output value",
    trace: { redaction: { values: ["synthetic-content"] } },
    expected: modelText.replace("synthetic-content", "[redacted]"),
  },
  {
    name: "redacted provider wrapper",
    trace: { redaction: { values: ["elements"] } },
    expected: modelText.replace("elements", "[redacted]"),
  },
  {
    name: "redacted parsed output metadata",
    trace: { redaction: { metadataKeys: ["parsedOutput"] } },
    expected: modelText,
  },
  {
    name: "redacted text metadata",
    trace: { redaction: { metadataKeys: ["text"] } },
  },
  {
    name: "model message capture disabled",
    trace: { content: { captureModelMessages: false } },
  },
  {
    name: "preview disabled",
    trace: { content: { previewBytes: 0 } },
  },
];

it.each(fallbacks)("retains the original trace fallback for $name", async ({ trace, expected }) => {
  const { server, db, onError } = fixture();
  const harness = createHarness({
    host: virtualHost(), model: modelFor(modelText), inputTypes, trace, runtime: { bash: false },
    onEvent: db.harnessTracer({ harness: "support" }).onEvent,
  });
  try {
    const result = await generateHarness({ harness, session: "fallback", type: "answer", input: { query: "fixture" } });
    expect(result).toMatchObject({ status: "completed", output: traceValue });
    await db.flush();

    const span = [...server.spans.values()].find(span => span.type === "agent" && span.id === "turn");
    expect(span?.attributes).toMatchObject({ shapeKey: "answer" });
    if (expected === undefined) expect(span).not.toHaveProperty("output");
    else expect(span?.output).toBe(expected);
    if (expected === undefined || expected.includes("[redacted]")) {
      const reported = JSON.stringify(server.ingestBatches);
      expect(reported).not.toContain(JSON.stringify(modelText));
      expect(reported).not.toContain(JSON.stringify(traceValue));
    }
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await db.shutdown();
  }
});

it("records each plain tracingWorld run's declared shape even with content capture disabled", async () => {
  const { server, db, onError } = fixture();
  const wf = workflow();
  const shape = (await declaredShapes(wf)).workflow!;
  const world = db.tracingWorld(virtualWorld({ fs: new InMemoryFs() }), { workflow: "shape-example", captureContent: false });
  try {
    for (const runId of ["run_shape_1", "run_shape_2"]) {
      const run = await runWorkflow(wf, { query: "fixture" }, { world, runId });
      expect(run.status).toBe("completed");
    }
    await db.flush();
    expect(server.requests.filter(request => request.path === "/v1/resolve")).toHaveLength(0);
    const roots = [...server.spans.values()].filter(span => span.type === "workflow");
    expect(roots).toHaveLength(2);
    expect(server.requests.filter(request => request.path.startsWith("/v1/output-shapes/"))).toHaveLength(2);
    for (const root of roots) {
      expect(root.attributes).toMatchObject({
        shapeKey: "workflow", inputShapeHash: shapeHash(shape.input!), outputShapeHash: shapeHash(shape.output!),
      });
      expect(root).not.toHaveProperty("output");
    }
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await db.shutdown();
  }
});

it("sends declared shapes on managed Harness and Workflow resolve", async () => {
  const { server, db, onError } = fixture();
  const wf = workflow();
  const harnessShapes = (await declaredShapes({ config: { inputTypes } })).answer!;
  const workflowShapes = (await declaredShapes(wf)).workflow!;
  const harnessRef = { input: shapeHash(harnessShapes.input!), output: shapeHash(harnessShapes.output!) };
  const workflowRef = { input: shapeHash(workflowShapes.input!), output: shapeHash(workflowShapes.output!) };
  server.setResolution({
    subjectId: "subject", versionId: "version", number: 1, status: "live", mode: "live", channel: "production",
    content: {}, unknownShapes: [harnessRef.output, workflowRef.output],
  });
  const managed = db.managedHarness({ slug: "shape-harness", bootstrap: {}, trace: false });
  const harness = createHarness({
    host: virtualHost(), model: modelFor('{"elements":["value"]}'), runtime: { bash: false }, inputTypes, turnOptions: managed.turnOptions,
  });
  const managedWorkflow = db.managedWorkflow({ slug: "shape-workflow", bootstrap: {}, workflow: wf });
  try {
    const harnessRun = await generateHarness({ harness, type: "answer", input: { query: "fixture" }, session: "shape" });
    expect(harnessRun.status).toBe("completed");
    expect((await managedWorkflow.prepare()).resolution.versionId).toBe("version");
    expect(server.requests.filter(request => request.path === "/v1/resolve").map(request => request.body)).toMatchObject([
      { kind: "harness", slug: "shape-harness", outputShapes: { answer: harnessRef } },
      { kind: "workflow", slug: "shape-workflow", outputShapes: { workflow: workflowRef } },
    ]);
    expect([...server.shapes.keys()].sort()).toEqual([harnessRef.output, workflowRef.output].sort());
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await db.shutdown();
  }
});

it("uploads only requested declaration hashes and retries a failure on the next cached resolve", async () => {
  const fake = fakeLittleDB();
  const shapes = { workflow: { input: false, output: { type: "string" } } } as const;
  const hash = shapeHash(shapes.workflow.input);
  fake.setResolution({
    subjectId: "subject", versionId: "version", number: 1, status: "live", mode: "live", channel: "production",
    content: {}, unknownShapes: [hash, hash, shapeHash({ type: "boolean" })],
  });
  const send = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("synthetic failure")).mockResolvedValue(undefined);
  const onError = vi.fn();
  const shapeUploads = createShapeUploads("fixture-resolve", send, onError);
  const resolver = createResolver({
    transport: createTransport({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch }),
    shapeUploads, onError,
  });

  const request = { kind: "workflow", slug: "shape-workflow", shapes } as const;
  expect((await resolver.resolve(request)).versionId).toBe("version");
  await shapeUploads.flush();
  expect(send.mock.calls).toEqual([[hash, false]]);
  expect(onError).toHaveBeenCalledOnce();

  expect((await resolver.resolve(request)).versionId).toBe("version");
  await shapeUploads.shutdown();
  expect(send.mock.calls).toEqual([[hash, false], [hash, false]]);
  expect(fake.requests).toHaveLength(1);
});

it("shares pending and completed shape uploads across clients, and retries only after failure", async () => {
  const error = new Error("synthetic failure");
  const send = vi.fn<() => Promise<void>>().mockRejectedValueOnce(error).mockResolvedValue(undefined);
  const report = vi.fn(() => { throw new Error("synthetic logger failure"); });
  const first = createShapeUploads("fixture-uploads", send, report);
  const second = createShapeUploads("fixture-uploads", send, report);
  const schema = { type: "string", enum: ["b", "a"], $comment: "ignored" };
  const hash = shapeHash(schema);
  first.enqueue(hash, schema);
  second.enqueue(hash, schema);
  await second.flush();
  expect(send).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledOnce();

  second.enqueue(hash, schema);
  first.enqueue(hash, schema);
  await first.flush();
  expect(send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenLastCalledWith(hash, { type: "string", enum: ["a", "b"] });

  first.enqueue(hash, schema);
  await Promise.all([first.shutdown(), second.shutdown()]);
  expect(send).toHaveBeenCalledTimes(2);
});

it("retries a bare boolean upload over HTTP after concurrent clients share its failed attempt", async () => {
  const server = fakeLittleDB({ apiKey: "ldb_concurrent_shape_fixture" });
  const path = `/v1/output-shapes/${encodeURIComponent(shapeHash(true))}`;
  let releaseFailure!: () => void;
  const firstFailure = new Promise<void>(resolve => { releaseFailure = resolve; });
  let attempts = 0;
  const onError = vi.fn();
  const fetch: typeof globalThis.fetch = async (target, request) => {
    if (new URL(String(target)).pathname === path) {
      expect(request?.method).toBe("PUT");
      expect(request?.body).toBe("true");
      if (++attempts === 1) {
        await firstFailure;
        return Response.json({ error: { code: "unavailable", message: "Synthetic failure." } }, { status: 503 });
      }
    }
    return server.fetch(target, request);
  };
  const options = { url: server.url, apiKey: server.apiKey, fetch, onError };
  const first = createLittleDB(options);
  const second = createLittleDB(options);
  const turn = async (db: typeof first, session: string) => {
    const harness = createHarness({
      host: virtualHost(), model: modelFor('{"ok":true}'), runtime: { bash: false },
      onEvent: db.harnessTracer({ harness: "shape-example" }).onEvent,
    });
    const result = await generateHarness({ harness, session, prompt: "Ready?", output: Output.json() });
    expect(result).toMatchObject({ status: "completed", output: { ok: true } });
  };
  try {
    await Promise.all([turn(first, "initial-1"), turn(second, "initial-2")]);
    expect(attempts).toBe(1);
    releaseFailure();
    await Promise.all([first.flush(), second.flush()]);
    expect(onError).toHaveBeenCalledOnce();

    await Promise.all([turn(first, "retry-1"), turn(second, "retry-2")]);
    await Promise.all([first.flush(), second.flush()]);
    await turn(second, "already-seen");
    await second.flush();
    expect(attempts).toBe(2);
    expect(server.shapes.get(shapeHash(true))).toBe(true);
  } finally {
    releaseFailure();
    await Promise.all([first.shutdown(), second.shutdown()]);
  }
});
