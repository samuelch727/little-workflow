import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";

import { createHarness } from "../create-harness.js";
import { virtualHost } from "../virtual-host/virtual-host.js";
import { generateHarness } from "../execution/generate-harness.js";
import { streamHarness } from "../execution/stream-harness.js";
import { digest } from "../harness-contract-v1/harness.js";
import { withTempDir } from "../test/temp.js";
import { createInlineCodeFlowChildRunner, type CodeFlowResultStore } from "./child.js";
import { runPinnedCodeFlow } from "./run.js";
import type { CodeFlowChildBinding, CodeFlowTrace, PinnedCodeFlow } from "./types.js";

const { sampleFlow, samplePins } = await import(new URL("../../docs/code-flow.example.mts", import.meta.url).href) as {
  sampleFlow(): PinnedCodeFlow;
  samplePins(
    content: PinnedCodeFlow["snapshot"]["content"], modules: PinnedCodeFlow["bundle"]["modules"],
    policy: PinnedCodeFlow["policy"],
  ): Pick<PinnedCodeFlow, "snapshot" | "bundle">;
};

type Json = Parameters<PinnedCodeFlow["host"]["project"]>[0];
const reply = { text: "Three paper bookmarks." };
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function fixture() {
  const flow = sampleFlow();
  const traces: CodeFlowTrace[] = [];
  const runner = vi.fn(flow.runner.run);
  const doGenerate = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "Ordinary response." }],
    finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [],
  }));
  const doStream = vi.fn(async () => ({
    stream: new ReadableStream({
      start(c) {
        c.enqueue({ type: "stream-start", warnings: [] });
        c.enqueue({ type: "text-start", id: "plain" });
        c.enqueue({ type: "text-delta", id: "plain", delta: "Ordinary response." });
        c.enqueue({ type: "text-end", id: "plain" });
        c.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
        c.close();
      },
    }),
  }));
  const model = new MockLanguageModelV3({ doGenerate, doStream });
  const harness = createHarness({ host: virtualHost(), model, runtime: { bash: false } });
  const admission = { ...flow, runner: { run: runner }, host: { ...flow.host, trace: (event: CodeFlowTrace) => { traces.push(event); } } };
  return { admission, traces, runner, harness, doGenerate, doStream };
}

for (const mode of ["generate", "stream"] as const) {
  async function run(f: ReturnType<typeof fixture>, admission?: PinnedCodeFlow) {
    const events: string[] = [];
    const options = {
      harness: f.harness, prompt: "Count the sample bookmarks.",
      ...(admission ? { codeFlow: { admission, input: { count: 3 } } } : {}),
      onEvent(event: { type: string }) { events.push(event.type); },
    };
    if (mode === "generate") {
      const result = await generateHarness<Json>(options);
      if (result.status !== "completed") throw new Error("Expected an inline reply.");
      return { text: result.text, output: result.output, events };
    }
    const result = streamHarness<Json>(options);
    const chunks = (async () => {
      const values = [];
      for await (const value of result.textStream) values.push(value);
      return values.join("");
    })();
    void chunks.catch(() => {});
    const [, text, output] = await Promise.all([result.finished, chunks, result.output]);
    return { text, output, events };
  }

  it(`${mode}: runs the final draft through beforeReply without invoking the default model`, async () => {
    const f = fixture();
    const beforeReply = vi.fn(async ({ draftReply }: { draftReply: Json }) => draftReply);
    const admission = { ...f.admission, host: { ...f.admission.host, beforeReply } };
    f.runner.mockImplementationOnce(async (_bundle, _entry, input, io) => {
      expect(input).toEqual({ previous: { count: 3 } });
      expect(await io.callTool("labels", null)).toEqual({ status: "error", reason: "denied" });
      return { status: "ok", value: reply };
    });
    expect(await run(f, admission)).toMatchObject({
      text: reply.text, output: reply, events: expect.arrayContaining(["harness.code_flow.step"]),
    });
    expect(beforeReply).toHaveBeenCalledWith({ draftReply: reply }, expect.any(Function));
    expect(f.traces).toEqual([expect.objectContaining({
      bundleHash: admission.bundle.hash, durationMs: expect.any(Number), step: 1, outcome: "ok",
    })]);
    expect(f.doGenerate).not.toHaveBeenCalled();
    expect(f.doStream).not.toHaveBeenCalled();
  });

  it.each(["changed", "missing"] as const)(`${mode}: rejects a %s code pin before dispatch`, async (variation) => {
    const f = fixture();
    const admission = variation === "changed" ? {
      ...f.admission,
      bundle: { ...f.admission.bundle, modules: { "summary.ts": "export const summarize = () => null;" } },
    } : { ...f.admission, bundle: { ...f.admission.bundle, modules: {} } };
    await expect(run(f, admission)).rejects.toThrow(/pinned code flow/i);
    expect(f.runner).not.toHaveBeenCalled();
    expect(f.doGenerate).not.toHaveBeenCalled();
    expect(f.doStream).not.toHaveBeenCalled();
  });

  it.each(["cpu_limit", "deadline_exceeded"] as const)(`${mode}: routes %s to an explicitly allowed default flow`, async (reason) => {
    const f = fixture();
    const base = f.admission;
    const policy = { ...base.policy, fallback: { defaultFlow: true } };
    const pins = samplePins(base.snapshot.content, base.bundle.modules, policy);
    const defaultFlow = vi.fn<NonNullable<PinnedCodeFlow["host"]["defaultFlow"]>>(
      async ({ assertCurrent }) => { await assertCurrent(); return { text: "Sample fallback." }; },
    );
    f.runner.mockResolvedValue(reason === "deadline_exceeded"
      ? { status: "fallback", reason, cancellation: "confirmed" } : { status: "fallback", reason });
    expect(await run(f, {
      ...base, ...pins, policy, host: {
        ...base.host, defaultFlow, async authorize() { return { ...base.scope, models: {}, tools: [] }; },
      },
    })).toMatchObject({ text: "Sample fallback." });
    expect(defaultFlow).toHaveBeenCalledWith(expect.objectContaining({
      decision: { surface: "flow", path: "default_flow", reason },
    }));
    expect(f.traces).toEqual([expect.objectContaining({ outcome: "fallback", reason, path: "default_flow" })]);
  });

  it(`${mode}: checks child authority through reply delivery`, async () => {
    const c = childFixture();
    expect(await run(c, c.flow)).toMatchObject({ text: reply.text, output: reply });
    const fresh = c.grants.getMockImplementation()!;
    c.grants.mockImplementation(async (request) =>
      request.use.kind === "reply" ? undefined : fresh(request),
    );
    await expect(run(c, c.flow)).rejects.toMatchObject({ decision: { reason: "authorization_lost" } });
  });

  it(`${mode}: keeps existing turns on the ordinary loop`, async () => {
    const f = fixture();
    expect(await run(f)).toMatchObject({ text: "Ordinary response.", output: "Ordinary response." });
    expect(f.runner).not.toHaveBeenCalled();
    expect(mode === "stream" ? f.doStream : f.doGenerate).toHaveBeenCalledTimes(1);
  });
}

function childFixture() {
  const parent = fixture();
  const base = parent.admission;
  const reader = {
    enabled: true, description: "Read sample labels.", parameterDescriptions: {},
    implementationHash: digest("sample implementation"), schemaHash: digest("sample schema"),
  };
  const policy = {
    ...base.policy,
    flow: {
      ...base.policy.flow, models: { sample: "sample-v1" }, readTools: ["labels", "colors"],
      child: { runner: "sample-child-v1", resultAuthority: "sample-ledger-v1" },
    },
  };
  const snapshot = samplePins({
    ...base.snapshot.content,
    tools: { labels: reader, colors: reader },
    code: {
      ...base.snapshot.content.code,
      flow: {
        steps: [{ kind: "agent", agent: "writer" }],
        agents: { writer: { model: "sample", prompt: "Summarize bookmark labels.", tools: ["labels"] } },
      },
    },
  }, base.bundle.modules, policy);
  const grants = vi.fn<PinnedCodeFlow["host"]["authorize"]>(async () => ({
    ...base.scope, models: { sample: "sample-v1" }, tools: ["colors", "labels"],
  }));
  let stored: { binding: CodeFlowChildBinding; receipt: string; value: Json } | undefined;
  const reserved = new Set<string>();
  const read = vi.fn<NonNullable<PinnedCodeFlow["resultAuthority"]>["read"]>(async ({ assertCurrent }) => {
    await assertCurrent();
    return stored;
  });
  const commit = vi.fn<CodeFlowResultStore["commit"]>(async ({ binding, value, assertCurrent }) => {
    await assertCurrent();
    stored = { binding, value, receipt: "receipt:one" };
    return { receipt: stored.receipt };
  });
  const store: CodeFlowResultStore = {
    identity: "sample-ledger-v1",
    read,
    async reserve({ binding, assertCurrent }) {
      await assertCurrent();
      const key = `${binding.runId}:${binding.step}`;
      if (reserved.has(key)) return false;
      reserved.add(key);
      return true;
    },
    commit,
  };
  const childRunner = createInlineCodeFlowChildRunner("sample-child-v1", store);
  const launch = vi.fn(childRunner.run);
  const model = vi.fn<NonNullable<PinnedCodeFlow["host"]["generate"]>>(async ({ tools, readTool, assertCurrent }) => {
    await assertCurrent();
    expect(tools).toEqual(["labels"]);
    await expect(readTool("colors", null)).rejects.toMatchObject({ decision: { reason: "tool_denied" } });
    return readTool("labels", null);
  });
  const readTool = vi.fn<NonNullable<PinnedCodeFlow["host"]["readTool"]>>(async ({ assertCurrent }) => {
    await assertCurrent();
    return reply;
  });
  const flow: PinnedCodeFlow = {
    ...base, ...snapshot, policy,
    childRunner: { ...childRunner, run: launch },
    resultAuthority: store,
    host: { ...base.host, authorize: grants, generate: model, readTool },
  };
  return { ...parent, flow, grants, launch, read, commit, model, readTool };
}

it("joins only a narrowed depth-one child with an exact, reserved durable result", async () => {
  const c = childFixture();
  await expect(runPinnedCodeFlow(c.flow, null, { runId: "sample-run" })).resolves.toEqual(reply);
  expect(c.launch).toHaveBeenCalledWith(expect.objectContaining({
    binding: expect.objectContaining({ depth: 1, runId: "sample-run", scope: c.flow.scope }),
  }));
  expect(c.readTool).toHaveBeenCalledTimes(1);
  expect(c.read).toHaveBeenCalledTimes(1);
  await expect(runPinnedCodeFlow(c.flow, null, { runId: "sample-run" })).rejects.toMatchObject({
    decision: { reason: "authorization_lost" },
  });
  expect(c.launch).toHaveBeenCalledTimes(1);
});

it("commits only the authorized projection of a child result", async () => {
  const c = childFixture();
  c.model.mockImplementation(async ({ assertCurrent }) => {
    await assertCurrent();
    return { ...reply, detail: "sample draft note" };
  });
  const flow = {
    ...c.flow,
    host: {
      ...c.flow.host,
      async project(value: Json, use: "input" | "step" | "reply") { return use === "step" ? reply : value; },
    },
  };
  await expect(runPinnedCodeFlow(flow, null)).resolves.toEqual(reply);
  expect(c.commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: reply }));
});

it.each(["read", "join", "result", "continue"] as const)("blocks child use when revoked at %s", async (kind) => {
  const c = childFixture();
  const fresh = c.grants.getMockImplementation()!;
  c.grants.mockImplementation(async (request) =>
    request.use.child && request.use.kind === kind ? undefined : fresh(request),
  );
  await expect(runPinnedCodeFlow(c.flow, null)).rejects.toMatchObject({ decision: { reason: "authorization_lost" } });
  if (kind === "read") expect(c.readTool).not.toHaveBeenCalled();
  if (kind === "join") expect(c.read).not.toHaveBeenCalled();
});

it("reads an inline child result from a reopened durable record", async () => {
  await withTempDir(async (directory) => {
    const c = childFixture();
    const reservation = join(directory, "bookmark-reservation.json");
    const result = join(directory, "bookmark-result.json");
    const store: CodeFlowResultStore = {
      identity: "sample-ledger-v1",
      async reserve({ binding, assertCurrent }) {
        await assertCurrent();
        await writeFile(reservation, JSON.stringify(binding), { flag: "wx" });
        return true;
      },
      async commit({ binding, value, assertCurrent }) {
        expect(JSON.parse(await readFile(reservation, "utf8"))).toEqual(binding);
        await assertCurrent();
        const receipt = "durable-bookmark-receipt";
        await writeFile(result, JSON.stringify({ binding, value, receipt }), { flag: "wx" });
        return { receipt };
      },
      async read({ assertCurrent }) {
        await assertCurrent();
        return JSON.parse(await readFile(result, "utf8"));
      },
    };
    await expect(runPinnedCodeFlow({
      ...c.flow,
      childRunner: createInlineCodeFlowChildRunner("sample-child-v1", store),
      resultAuthority: { identity: store.identity, reserve: store.reserve, read: store.read },
    }, null)).resolves.toEqual(reply);
  });
});

it("refuses a detached or mismatched durable receipt", async () => {
  const c = childFixture();
  const read = c.read.getMockImplementation()!;
  c.read.mockImplementation(async (request) => {
    const found = (await read(request))!;
    return { ...found, binding: { ...found.binding, runId: "other-run" } };
  });
  await expect(runPinnedCodeFlow(c.flow, null)).rejects.toMatchObject({ decision: { reason: "invalid_output" } });
});

it("enforces its wall deadline even if the runner never returns", async () => {
  const f = fixture();
  const base = f.admission;
  const policy = { ...base.policy, limits: { ...base.policy.limits, wallMs: 15 } };
  const pins = samplePins(base.snapshot.content, base.bundle.modules, policy);
  f.runner.mockImplementation(() => new Promise(() => {}));
  await expect(runPinnedCodeFlow({
    ...base, ...pins, policy,
    host: { ...base.host, async authorize() { return { ...base.scope, models: {}, tools: [] }; } },
  }, null)).rejects.toMatchObject({
    decision: { reason: "deadline_exceeded", path: "fail_closed" },
  });
  expect(f.traces).toEqual([expect.objectContaining({ reason: "deadline_exceeded", path: "fail_closed" })]);
});
