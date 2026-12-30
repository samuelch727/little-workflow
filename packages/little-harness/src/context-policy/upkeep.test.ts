import { stepCountIs, tool, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createHarness, generateHarness, prepareContext, streamHarness, type ContextAttempt, type ContextPolicy } from "../index.js";
import { localHost } from "../local-host/index.js";
import { structuredSummary } from "../test/context-summary.js";
import { withTempDir } from "../test/temp.js";
import { inMemoryContextCheckpointStore, validateContextPolicy } from "./policy.js";
import type { ContextCheckpointStore, ContextCompactionRuntime, ContextPreparationResult, ContextSummarizer } from "./types.js";

const sessionId = "fixture-session";
const usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 8, text: 8, reasoning: 0 },
};
const stop = { unified: "stop", raw: "stop" } as const;
const reply = { content: [{ type: "text" as const, text: "fixture reply" }], usage, finishReason: stop, warnings: [] };
const summary = { text: structuredSummary("Earlier fixture facts"), inputTokens: 100, outputTokens: 25 };
const ui = (id: string, role: UIMessage["role"], text: string): UIMessage =>
  ({ id, role, parts: [{ type: "text", text }] });
const current = ui("current", "user", "Keep this fixture request.");
const history = (length = 2500) => [
  ui("first", "user", `Earlier item. ${"a".repeat(length)}`),
  ui("second", "assistant", `Earlier reply. ${"b".repeat(length)}`),
  current,
];
const modelRecord = {
  providerId: "fixture", modelId: "agent", paidBy: "key" as const,
  contextWindow: { tokens: 10_000, source: "fixture" }, maxOutputTokens: 1024,
};
const policy = { compressAt: 3200, prepareAt: 1200, keepRecentTokens: 0 } as const;
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
};

async function fixture(dataDir: string, options: {
  policy?: ContextPolicy;
  summarize?: ContextSummarizer;
  alternate?: ContextCompactionRuntime["summary"];
  generate?: MockLanguageModelV3["doGenerate"];
  store?: ContextCheckpointStore;
  tools?: NonNullable<Parameters<typeof createHarness>[0]["tools"]>;
  memory?: NonNullable<Parameters<typeof createHarness>[0]["memory"]>;
  turnOptions?: NonNullable<Parameters<typeof createHarness>[0]["turnOptions"]>;
  sameSession?: "queue" | "reject";
  inTurnGeneration?: ContextCompactionRuntime["inTurnGeneration"];
  window?: number;
} = {}) {
  const host = localHost({ dataDir, ...(options.sameSession ? { sameSession: options.sameSession } : {}) });
  const session = await host.sessions.getOrCreate({ id: sessionId });
  const memory = inMemoryContextCheckpointStore();
  const store = options.store ?? { ...memory, durable: true };
  const attempts: ContextAttempt[] = [];
  const works: Promise<ContextPreparationResult>[] = [];
  const summarize = vi.fn<ContextSummarizer>(options.summarize ?? (async () => summary));
  const model = new MockLanguageModelV3({ provider: "fixture", modelId: "agent",
    doGenerate: options.generate ?? (async () => reply),
    doStream: async () => ({ stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "text-start", id: "fixture" });
        controller.enqueue({ type: "text-delta", id: "fixture", delta: "fixture reply" });
        controller.enqueue({ type: "text-end", id: "fixture" });
        controller.enqueue({ type: "finish", finishReason: stop, usage });
        controller.close();
      },
    }) }),
  });
  host.contextCompaction = { forSession: async () => ({
    store, model: options.window === undefined ? modelRecord :
      { ...modelRecord, contextWindow: { tokens: options.window, source: "fixture" } }, summarize,
    ...(options.inTurnGeneration ? { inTurnGeneration: options.inTurnGeneration } : {}),
    ...(options.alternate ? { summary: options.alternate } : {}),
    onAttempt: async attempt => { attempts.push(attempt); },
    background: work => { works.push(work); },
  }) };
  const harness = createHarness({ host, model, runtime: { bash: false }, system: "Neutral fixture rules.",
    contextPolicy: options.policy ?? policy, ...(options.tools ? { tools: options.tools } : {}),
    ...(options.turnOptions ? { turnOptions: options.turnOptions } : {}), ...(options.memory ? { memory: options.memory } : {}),
  });
  return { harness, session, model, attempts, works, summarize, store, memory };
}

describe("context upkeep", () => {
  afterEach(() => vi.useRealTimers());

  it("validates explicit same-kind thresholds and accepts mixed kinds and legacy policies", () => {
    for (const update of [
      { prepareAt: 0 }, { prepareAt: "100%" }, { prepareAt: "invalid" },
      { compressAt: 100, prepareAt: 100 }, { compressAt: "50%", prepareAt: "60%" },
      { summaryModel: "" }, { summaryModel: " " }, { summaryModel: 2 },
      { summaryInstructions: false }, { summaryInstructions: "x".repeat(4001) },
    ]) expect(() => validateContextPolicy(update as never)).toThrow();
    for (const setting of [{ compressAt: "50%" }, { compressAt: 1 }, { compressAt: "50%", prepareAt: 6000 },
      { compressAt: 1000, prepareAt: "15%" }, { prepareAt: false, summaryModel: "same", summaryInstructions: "x".repeat(4000) }]) {
      expect(() => validateContextPolicy(setting as ContextPolicy)).not.toThrow();
    }
  });

  it("uses the derived point for a legacy 50% policy and exposes mixed-kind disablement", async () => {
    await withTempDir(async dataDir => {
      const messages = history(6900);
      const { harness, session, summarize } = await fixture(dataDir, { policy: { compressAt: "50%", keepRecentTokens: 0 } });
      const reload = async () => ({ messages, generation: 0 });
      const below = await harness.prepareContext({ session, messages: history(2000), reload });
      expect(below).toMatchObject({ prepared: false, reason: "below_prepare_point", pointTokens: 4444 });
      expect(summarize).not.toHaveBeenCalled();
      const ready = await harness.prepareContext({ session, messages, reload });
      expect(ready).toMatchObject({ prepared: true, pointTokens: 4444, attemptId: expect.any(String) });
      expect(ready.beforeTokens).toBeLessThan(5000);
      expect(harness.config.contextPolicy).toEqual({ compressAt: "50%", keepRecentTokens: 0 });
      const mixed = await harness.prepareContext({ session, messages, reload, contextPolicy: { compressAt: "50%", prepareAt: 5000 } });
      expect(mixed).toMatchObject({ prepared: false, reason: "prepare_point_not_below_compress_point", pointTokens: 5000 });
      const turn = await generateHarness({ harness, session, messages: history(1000), contextPolicy: { compressAt: 2000, prepareAt: "25%" } });
      expect(turn.status).toBe("completed");
      expect(summarize).toHaveBeenCalledOnce();
    });
  });

  it("prepares and reuses through Harness with the same turn options, app hook and tools", async () => {
    await withTempDir(async dataDir => {
      const hook = vi.fn(async () => ({ system: "Stable per-turn rules.", prepareStep: async () => ({ instructions: "Stable step rules." }) }));
      const execute = vi.fn(async () => "tool fixture");
      const { harness, session, summarize, model, attempts, store } = await fixture(dataDir, {
        turnOptions: hook, tools: { lookup: tool({ inputSchema: z.object({}), execute, description: "Fixture lookup" }) },
      });
      const messages = history();
      const reload = vi.fn(async () => ({ messages, generation: 0 }));
      const status = await session.status();
      const events = vi.fn();
      const first = await prepareContext({ harness, session, messages, reload, onEvent: events });
      const second = await harness.prepareContext({ session, messages, reload, onEvent: events });
      expect(first).toMatchObject({ prepared: true, pointTokens: 1200 });
      expect(second).toMatchObject({ prepared: false, reason: "already_prepared" });
      expect(summarize).toHaveBeenCalledOnce();
      expect(reload).toHaveBeenCalledOnce();
      expect(events).not.toHaveBeenCalled();
      expect(model.doGenerateCalls).toHaveLength(0);
      expect(execute).not.toHaveBeenCalled();
      expect(await session.status()).toEqual(status);
      expect(attempts).toMatchObject([
        { trigger: "between-turns", runId: expect.stringMatching(/^prepare:sha256:/), status: "reserved" },
        { trigger: "between-turns", status: "committed" },
      ]);
      expect(await store.list?.()).toMatchObject([{ prepared: true, trigger: "between-turns",
        prefix: { messageCount: 2 }, summaryModelId: "agent", summaryProviderId: "fixture" }]);
      const next = [...messages, ui("followup", "user", "A short follow-up.")];
      await generateHarness({ harness, session, messages: next });
      expect(hook).toHaveBeenCalledTimes(4);
      expect(JSON.stringify(model.doGenerateCalls[0]!.prompt)).toContain("Earlier fixture facts");
      expect(summarize).toHaveBeenCalledOnce();
    });
  });

  it("preserves the old policy hash and reads a metadata-free version 1 checkpoint", async () => {
    await withTempDir(async dataDir => {
      const oldPolicy = { compressAt: 1500, keepRecentTokens: 0 };
      const f = await fixture(dataDir, { policy: oldPolicy });
      const messages = history();
      await generateHarness({ harness: f.harness, session: f.session, messages });
      const [checkpoint] = (await f.store.list?.())!;
      // version 4 policy hash at the alpha SDK base for this exact policy and model.
      expect(checkpoint?.policyHash).toBe("sha256:cc89bf8bfb5305d453a88ed7cb844a7901addd6a596ba45d28f36d19d949943e");
      const { trigger: _trigger, summaryModelId: _model, summaryProviderId: _provider, ...legacy } = checkpoint!;
      const legacyStore = { ...inMemoryContextCheckpointStore(), durable: true };
      expect(await legacyStore.claim({
        purpose: "context-compaction", id: legacy.attemptId, sessionId,
        sourceRevision: legacy.sourceRevision, policyHash: legacy.policyHash,
        runId: "legacy", summaryAttempt: true, reservedUsd: 0, status: "reserved",
      }, Infinity)).toBe(true);
      expect(await legacyStore.commit(legacy)).toBe(true);
      const fresh = await fixture(dataDir, { policy: oldPolicy, store: legacyStore });
      await generateHarness({ harness: fresh.harness, session: fresh.session,
        messages: [...messages, ui("next", "user", "A follow-up.")] });
      expect(fresh.summarize).not.toHaveBeenCalled();
      expect(JSON.stringify(fresh.model.doGenerateCalls[0]?.prompt)).toContain("Earlier fixture facts");
    });
  });

  it.each(["unchanged", "memory changed", "tools changed"] as const)(
    "checks prepared reuse in the stream entry point when %s", async change => {
      await withTempDir(async dataDir => {
        let memo = "Stable fixture memory.";
        const f = await fixture(dataDir, {
          // Leave room for the reader definition. A fresh blocking summary would
          // use the same fixture text and conceal whether the old one was reused.
          policy: { ...policy, compressAt: 5_000 },
          memory: { forTurn: () => [{ harnessDir: "/persistent/fixture", backend: { load: () => ({ "notes.md": memo }) } }] },
          tools: { lookup: tool({ description: "First fixture tool", inputSchema: z.object({}), execute: async () => "unused" }) },
        });
        const messages = history();
        expect(await f.harness.prepareContext({ session: f.session, messages,
          reload: async () => ({ messages, generation: 0 }),
        })).toMatchObject({ prepared: true });
        const changed = change !== "unchanged";
        if (change === "memory changed") memo = "Updated fixture memory.";
        if (change === "tools changed") {
          f.harness.config.tools.lookup = tool({ description: "Changed fixture tool", inputSchema: z.object({}), execute: async () => "unused" });
        }
        const turn = streamHarness({ harness: f.harness, session: f.session, messages });
        for await (const _part of turn.toUIMessageStream()) { /* drain */ }
        expect(await turn.finished).toMatchObject({ status: "completed" });
        const sent = JSON.stringify(f.model.doStreamCalls[0]?.prompt);
        expect(f.attempts.some(attempt => attempt.trigger === "blocking")).toBe(false);
        expect(sent.includes("Earlier fixture facts")).toBe(!changed);
        expect(sent.includes("Earlier item.")).toBe(changed);
        await Promise.all(f.works);
      });
    },
  );

  it.each(["growth", "edited", "tail erased", "deleted", "race-once", "race-twice"] as const)(
    "checks the authoritative prefix and transactional generation after %s", async scenario => {
      await withTempDir(async dataDir => {
        const inner = inMemoryContextCheckpointStore();
        let checks = 0;
        const commit = vi.fn<ContextCheckpointStore["commit"]>(async (checkpoint, actual, verified) => {
          if (scenario === "race-twice" || scenario === "race-once" && checks === 1) inner.advanceGeneration(sessionId);
          return inner.commit(checkpoint, actual, verified);
        });
        const started = deferred<void>();
        const release = deferred<typeof summary>();
        const messages = history();
        let canonical = messages;
        const { harness, session, attempts } = await fixture(dataDir, {
          store: { ...inner, durable: true, commit },
          summarize: async () => { started.resolve(); return release.promise; },
        });
        const preparation = harness.prepareContext({ session, messages, reload: async () => {
          checks++;
          const generation = await inner.generation(sessionId);
          return generation === undefined ? undefined : { generation, messages: canonical };
        } });
        await started.promise;
        if (scenario === "deleted") inner.deleteSession(sessionId);
        if (scenario === "edited" || scenario === "growth" || scenario === "tail erased") {
          canonical = scenario === "edited" ? [ui("first", "user", "Replaced earlier item."), ...messages.slice(1)]
            : scenario === "tail erased" ? messages.slice(0, -1)
              : [...messages, ui("growth", "user", "A new fixture message.")];
          inner.advanceGeneration(sessionId);
        }
        release.resolve(summary);
        const passed = scenario === "growth" || scenario === "tail erased" || scenario === "race-once";
        expect(await preparation).toMatchObject(passed
          ? { prepared: true }
          : { prepared: false, reason: "source_revision_changed" });
        expect(await inner.list?.()).toHaveLength(passed ? 1 : 0);
        expect(attempts.at(-1)).toMatchObject(passed ? { status: "committed" } : { status: "failed", reason: "source_revision_changed" });
        expect(checks).toBe(scenario.startsWith("race") ? 2 : 1);
        if (scenario === "growth") expect(commit.mock.calls[0]?.[2]).toEqual({ verifiedGeneration: 1 });
        if (scenario === "race-once") expect(commit.mock.calls.map(call => call[2])).toEqual([{ verifiedGeneration: 0 }, { verifiedGeneration: 1 }]);
        if (scenario === "edited" || scenario === "deleted") expect(commit).not.toHaveBeenCalled();
        if (scenario === "tail erased") expect(JSON.stringify(await inner.list?.())).not.toContain("Keep this fixture request.");
      });
    },
  );

  it("lets a blocking turn reuse a preparation that began between turns", async () => {
    await withTempDir(async dataDir => {
      const started = deferred<void>();
      const release = deferred<typeof summary>();
      const beforeStep = deferred<void>();
      const messages = history();
      const { harness, model, session, summarize, memory } = await fixture(dataDir, {
        summarize: async () => { started.resolve(); return release.promise; },
      });
      let canonical = messages;
      const preparing = harness.prepareContext({ session, messages, reload: async () => ({
        messages: canonical, generation: (await memory.generation(sessionId))!,
      }) });
      await started.promise;
      canonical = [...messages, ui("growth", "user", "z".repeat(5100))];
      memory.advanceGeneration(sessionId);
      const turn = generateHarness({ harness, session, messages: canonical, prepareStep: async () => { beforeStep.resolve(); } });
      await beforeStep.promise;
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(model.doGenerateCalls).toHaveLength(0);
      release.resolve(summary);
      await expect(preparing).resolves.toMatchObject({ prepared: true });
      await expect(turn).resolves.toMatchObject({ status: "completed" });
      expect(summarize).toHaveBeenCalledOnce();
      expect(JSON.stringify(model.doGenerateCalls[0]!.prompt)).toContain("Earlier fixture facts");
    });
  });

  it.each(["save", "edit", "erase before reload", "erase at commit"] as const)(
    "joins a running in-turn preparation after a turn-end %s", async scenario => {
      await withTempDir(async dataDir => {
        const started = deferred<void>();
        const finishSummary = deferred<typeof summary>();
        const store = inMemoryContextCheckpointStore();
        const commit = vi.fn<ContextCheckpointStore["commit"]>(async (checkpoint, actual, verification) => {
          if (scenario === "erase at commit") store.deleteSession(sessionId);
          return store.commit(checkpoint, actual, verification);
        });
        const f = await fixture(dataDir, {
          store: { ...store, durable: true, commit },
          summarize: async () => { started.resolve(); return finishSummary.promise; },
        });
        const messages = history();
        const original = await generateHarness({ harness: f.harness, session: f.session, messages });
        expect(original.status).toBe("completed");
        await started.promise;
        expect(await store.list?.()).toEqual([]);
        expect(JSON.stringify(f.model.doGenerateCalls[0]?.prompt)).toContain("Earlier item.");
        expect(f.works).toHaveLength(1);

        const appended = [...messages, ui("complete", "assistant", "Fixture turn ended.")];
        const canonical = scenario === "edit" ? [ui("first", "user", "Edited fixture prefix."), ...appended.slice(1)] : appended;
        const savedGeneration = store.advanceGeneration(sessionId);
        if (scenario === "erase before reload") store.deleteSession(sessionId);
        const reload = vi.fn(async () => {
          const generation = await store.generation(sessionId);
          return generation === undefined ? undefined : { messages: canonical, generation };
        });
        const joined = f.harness.prepareContext({ session: f.session, messages: canonical, reload });
        finishSummary.resolve(summary);
        const outcome = await joined;
        expect(outcome).toEqual(await f.works[0]);
        expect(outcome).toMatchObject(scenario === "save"
          ? { prepared: true }
          : { prepared: false, reason: "source_revision_changed" });
        expect(f.summarize.mock.calls.map(([request]) => request.trigger)).toEqual(["in-turn"]);
        if (scenario !== "save") {
          expect(await store.list?.()).toEqual([]);
          expect(commit).toHaveBeenCalledTimes(scenario === "erase at commit" ? 1 : 0);
          expect(reload).toHaveBeenCalledTimes(scenario === "erase at commit" ? 2 : 1);
          return;
        }
        expect(commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          prepared: true, trigger: "in-turn",
        }), expect.any(Object), { verifiedGeneration: savedGeneration });
        await generateHarness({ harness: f.harness, session: f.session,
          messages: [...canonical, ui("next", "user", "A short follow-up.")] });
        expect(f.summarize).toHaveBeenCalledOnce();
        expect(JSON.stringify(f.model.doGenerateCalls[1]?.prompt)).toContain("Earlier fixture facts");
      });
    },
  );

  it("accepts the turn-end reload while the in-turn generation read is in flight", async () => {
    await withTempDir(async dataDir => {
      const store = inMemoryContextCheckpointStore();
      const started = deferred<void>();
      const finishSummary = deferred<typeof summary>();
      const checking = deferred<void>();
      const finishCheck = deferred<void>();
      let reads = 0;
      const f = await fixture(dataDir, {
        store: {
          ...store, durable: true,
          generation: async id => {
            if (++reads === 2) {
              checking.resolve();
              await finishCheck.promise;
            }
            return store.generation(id);
          },
        },
        summarize: async () => { started.resolve(); return finishSummary.promise; },
      });
      const messages = history();
      await generateHarness({ harness: f.harness, session: f.session, messages });
      await started.promise;
      const generation = store.advanceGeneration(sessionId)!;
      finishSummary.resolve(summary);
      await checking.promise;
      const saved = [...messages, ui("completed", "assistant", "A completed fixture turn.")];
      const reload = vi.fn(async () => ({ messages: saved, generation }));
      const joined = f.harness.prepareContext({ session: f.session, messages: saved, reload });
      finishCheck.resolve();
      await expect(joined).resolves.toMatchObject({ prepared: true });
      expect(reload).toHaveBeenCalledOnce();
      expect(f.summarize).toHaveBeenCalledOnce();
    });
  });

  it.each([
    { sameSession: "queue", update: "save" },
    { sameSession: "reject", update: "save" },
    { sameSession: "queue", update: "edit" },
    { sameSession: "queue", update: "erase" },
  ] as const)(
    "rechecks a between-turn summary after a $update while a non-waiting turn holds the $sameSession host lock",
    async ({ sameSession, update }) => {
      await withTempDir(async dataDir => {
        const providerStarted = deferred<void>();
        const summaryCompleted = deferred<typeof summary>();
        const turnStarted = deferred<void>();
        const finishTurn = deferred<void>();
        const queued = deferred<void>();
        const reloading = deferred<void>();
        const finishReload = deferred<void>();
        const f = await fixture(dataDir, {
          sameSession,
          summarize: async () => { providerStarted.resolve(); return summaryCompleted.promise; },
          generate: vi.fn<MockLanguageModelV3["doGenerate"]>().mockImplementationOnce(async () => {
            turnStarted.resolve();
            await finishTurn.promise;
            return reply;
          }).mockResolvedValue(reply),
        });
        const host = f.harness.config.host;
        const runExclusive = host.runExclusive.bind(host);
        host.runExclusive = (session, opts, run) => {
          const work = runExclusive(session, opts, run);
          if (opts.queueIfBusy) queued.resolve();
          return work;
        };
        const messages = history();
        const duringTurn = [...messages, ui("busy", "user", "A short follow-up while the summary runs.")];
        let canonical = duringTurn;
        const reload = vi.fn(async () => {
          reloading.resolve();
          await finishReload.promise;
          const generation = await f.memory.generation(sessionId);
          return generation === undefined ? undefined : { messages: canonical, generation };
        });
        const preparation = f.harness.prepareContext({ session: f.session, messages, reload });
        await providerStarted.promise;
        const turn = generateHarness({ harness: f.harness, session: f.session, messages: duringTurn });
        await turnStarted.promise;
        summaryCompleted.resolve(summary);
        expect(await Promise.race([queued.promise.then(() => "queued"), reloading.promise.then(() => "reloading")])).toBe("queued");
        expect(reload).not.toHaveBeenCalled();
        expect(await f.store.list?.()).toEqual([]);
        const generation = f.memory.advanceGeneration(sessionId);
        if (update === "edit") canonical = [ui("first", "user", "Edited fixture prefix."), ...duringTurn.slice(1)];
        if (update === "erase") f.memory.deleteSession(sessionId);
        finishTurn.resolve();
        await expect(turn).resolves.toMatchObject({ status: "completed" });
        expect(JSON.stringify(f.model.doGenerateCalls[0]?.prompt)).toContain("Earlier item.");
        await reloading.promise;
        expect(await f.store.list?.()).toEqual([]);
        finishReload.resolve();

        await expect(preparation).resolves.toMatchObject(update === "save"
          ? { prepared: true }
          : { prepared: false, reason: "source_revision_changed" });
        expect(f.summarize.mock.calls.map(([request]) => request.trigger)).toEqual(["between-turns"]);
        if (update !== "save") {
          expect(await f.store.list?.()).toEqual([]);
          return;
        }
        expect(await f.memory.generation(sessionId)).toBe(generation);
        await generateHarness({ harness: f.harness, session: f.session, messages: duringTurn });
        expect(JSON.stringify(f.model.doGenerateCalls[1]?.prompt)).toContain("Earlier fixture facts");
        expect(f.summarize).toHaveBeenCalledOnce();
      });
    },
  );

  it("hands a queued reload to the turn when a later step starts waiting for the summary", async () => {
    await withTempDir(async dataDir => {
      const providerStarted = deferred<void>();
      const summaryCompleted = deferred<typeof summary>();
      const turnStarted = deferred<void>();
      const allowToolRound = deferred<void>();
      const queued = deferred<void>();
      const queueDrained = deferred<void>();
      const f = await fixture(dataDir, {
        summarize: async () => { providerStarted.resolve(); return summaryCompleted.promise; },
        tools: { lookup: tool({ inputSchema: z.object({}), execute: async () => "fixture ".repeat(1200) }) },
        generate: vi.fn<MockLanguageModelV3["doGenerate"]>().mockImplementationOnce(async () => {
          turnStarted.resolve();
          await allowToolRound.promise;
          return { ...reply, finishReason: { unified: "tool-calls", raw: "tool_calls" }, content: [
            { type: "tool-call", toolCallId: "fixture-round", toolName: "lookup", input: "{}" },
          ] };
        }).mockResolvedValue(reply),
      });
      const host = f.harness.config.host;
      const setup = vi.spyOn(host, "prepareTurn");
      const runExclusive = host.runExclusive.bind(host);
      host.runExclusive = (session, opts, run) => {
        const work = runExclusive(session, opts, run);
        if (opts.queueIfBusy) {
          queued.resolve();
          void work.then(() => queueDrained.resolve(), () => queueDrained.resolve());
        }
        return work;
      };
      const messages = history();
      const reload = vi.fn(async () => ({ messages, generation: 0 }));
      const preparation = f.harness.prepareContext({ session: f.session, messages, reload });
      await providerStarted.promise;
      const turn = generateHarness({ harness: f.harness, session: f.session, messages, stopWhen: stepCountIs(2) });
      await turnStarted.promise;
      summaryCompleted.resolve(summary);
      await queued.promise;
      expect(reload).not.toHaveBeenCalled();
      allowToolRound.resolve();
      await expect(preparation).resolves.toMatchObject({ prepared: true });
      await expect(turn).resolves.toMatchObject({ status: "completed" });
      await queueDrained.promise;
      expect(reload).toHaveBeenCalledOnce();
      expect(setup).toHaveBeenCalledTimes(2);
      expect(f.summarize).toHaveBeenCalledOnce();
      expect(JSON.stringify(f.model.doGenerateCalls[1]?.prompt)).toContain("Earlier fixture facts");
    });
  });

  it.each(["reuse", "blocking", "failure"] as const)(
    "starts preparation mid-turn and handles %s", async scenario => {
      await withTempDir(async dataDir => {
        const release = deferred<typeof summary>();
        const summaryStarted = deferred<void>();
        const thirdStep = deferred<void>();
        const messages = history(1000);
        const toolCall = (id: string) => ({
          ...reply, content: [{ type: "tool-call" as const, toolCallId: id, toolName: "lookup", input: "{}" }],
          finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
        });
        let f: Awaited<ReturnType<typeof fixture>>;
        const generate = vi.fn<MockLanguageModelV3["doGenerate"]>()
          .mockResolvedValueOnce(toolCall("one"))
          .mockImplementationOnce(async () => {
            await summaryStarted.promise;
            expect(f.works).toHaveLength(1);
            if (scenario !== "blocking") {
              release.resolve(summary);
              await f.works[0];
            }
            return toolCall("two");
          }).mockResolvedValue(reply);
        const execute = vi.fn()
          .mockResolvedValueOnce("m".repeat(1800))
          .mockResolvedValueOnce("n".repeat(scenario === "reuse" ? 250 : 8400));
        f = await fixture(dataDir, { policy: { ...policy, prepareAt: 1000 },
          generate, tools: { lookup: tool({ inputSchema: z.object({}), execute }) },
          summarize: async request => {
            if (request.trigger === "in-turn") {
              summaryStarted.resolve();
              await release.promise;
              if (scenario === "failure") throw new Error("fixture_failure");
            }
            return summary;
          },
        });
        const turn = generateHarness({ harness: f.harness, session: f.session, messages, stopWhen: stepCountIs(3),
          prepareStep: async event => { if (event.stepNumber === 2) thirdStep.resolve(); },
        });
        await thirdStep.promise;
        if (scenario === "blocking") {
          await new Promise<void>(resolve => setImmediate(resolve));
          expect(generate).toHaveBeenCalledTimes(2);
          release.resolve(summary);
        }
        await expect(turn).resolves.toMatchObject({ status: "completed" });
        expect(f.works).toHaveLength(1);
        if (scenario === "blocking") expect(await f.works[0]).toMatchObject({ prepared: true });
        expect(f.summarize.mock.calls.map(([request]) => request.trigger))
          .toEqual(scenario === "failure" ? ["in-turn", "blocking"] : ["in-turn"]);
        expect(JSON.stringify(generate.mock.calls[1]![0].prompt)).toContain("Earlier item.");
        expect(JSON.stringify(generate.mock.calls[2]![0].prompt)).toContain("Earlier fixture facts");
        if (scenario === "failure") {
          expect(await f.works[0]).toMatchObject({ prepared: false, reason: "fixture_failure" });
          expect(f.attempts).toContainEqual(expect.objectContaining({ trigger: "in-turn", status: "failed" }));
        } else expect(await f.works[0]).toMatchObject({ prepared: true });
      });
    },
  );

  it.each(["suffix append", "unowned generation", "prefix edit", "binding change"] as const)(
    "checks the live prefix and generation behind a managed reload after %s", async scenario => {
      await withTempDir(async dataDir => {
        const started = deferred<void>();
        const finish = deferred<typeof summary>();
        const third = deferred<void>();
        const messages = history(1000);
        const inner = inMemoryContextCheckpointStore();
        let ownedGeneration = 0;
        const toolRound = (...ids: string[]) => ({
          ...reply,
          content: ids.map(id => ({ type: "tool-call" as const, toolCallId: id, toolName: "lookup", input: "{}" })),
          finishReason: { unified: "tool-calls" as const, raw: "tool_calls" },
        });
        const f = await fixture(dataDir, {
          store: { ...inner, durable: true }, policy: { ...policy, prepareAt: 1000 },
          inTurnGeneration: () => ownedGeneration,
          tools: { lookup: tool({ inputSchema: z.object({}), execute: vi.fn()
            .mockResolvedValueOnce("m".repeat(1800)).mockResolvedValue("n".repeat(4300)) }) },
          generate: vi.fn<MockLanguageModelV3["doGenerate"]>()
            .mockResolvedValueOnce(toolRound("one"))
            .mockImplementationOnce(async () => {
              await started.promise;
              const generation = inner.advanceGeneration(sessionId)!;
              if (scenario !== "unowned generation") ownedGeneration = generation;
              return toolRound("two", "three");
            }).mockResolvedValue(reply),
          summarize: async request => {
            if (request.trigger === "in-turn") {
              started.resolve();
              return finish.promise;
            }
            throw new Error("fixture_blocking_failure");
          },
        });
        const turn = generateHarness({ harness: f.harness, session: f.session, messages, stopWhen: stepCountIs(3),
          prepareStep: async event => {
            if (event.stepNumber !== 2) return;
            third.resolve();
            if (scenario === "binding change") return { instructions: "Changed fixture bindings." };
            if (scenario === "prefix edit") return { messages: [{ role: "user", content: "Edited prefix." }, ...event.messages.slice(1)] };
          },
        });
        await started.promise;
        const reload = vi.fn(async () => ({ messages, generation: 0 }));
        const joined = f.harness.prepareContext({ session: f.session, messages, reload });
        await third.promise;
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(f.model.doGenerateCalls).toHaveLength(2);
        finish.resolve(summary);
        const passed = scenario === "suffix append";
        await expect(joined).resolves.toMatchObject(passed
          ? { prepared: true }
          : { prepared: false, reason: "source_revision_changed" });
        await expect(turn).resolves.toMatchObject({ status: "completed" });
        expect(reload).not.toHaveBeenCalled();
        expect(f.summarize.mock.calls.map(([request]) => request.trigger)).toEqual(passed ? ["in-turn"] : ["in-turn", "blocking"]);
        const thirdPrompt = JSON.stringify(f.model.doGenerateCalls[2]?.prompt);
        expect(thirdPrompt.includes("Earlier fixture facts")).toBe(passed);
        expect(thirdPrompt).toContain('"toolCallId":"two"');
        expect(thirdPrompt).toContain('"toolCallId":"three"');
      });
    },
  );

  it.each([false, true])("measures a spooled result and checkpoint projection (checkpoint=%s)", async useCheckpoint => {
    await withTempDir(async dataDir => {
      const blob = `Preview ${"x".repeat(50_000)} MIDDLE OF SYNTHETIC FILE ${"y".repeat(50_000)} END OF SYNTHETIC FILE`;
      const measured = { ...reply, usage: { ...usage, inputTokens: { ...usage.inputTokens, total: 8461 } } };
      const f = await fixture(dataDir, {
        window: 16_000,
        policy: { compressAt: "90%", prepareAt: 12_800, keepRecentTokens: 0 },
        generate: vi.fn<MockLanguageModelV3["doGenerate"]>().mockResolvedValueOnce({
          ...reply, content: [{ type: "tool-call", toolCallId: "report", toolName: "big_report", input: "{}" }],
          finishReason: { unified: "tool-calls", raw: "tool_calls" },
        }).mockResolvedValue(measured),
        tools: { big_report: tool({ inputSchema: z.object({}), execute: async () => blob }) },
      });
      const messages = useCheckpoint ? history(19_800) : history(2500);
      const reload = async () => ({ messages, generation: 0 });
      if (useCheckpoint) {
        await expect(f.harness.prepareContext({ session: f.session, messages, reload }))
          .resolves.toMatchObject({ prepared: true, pointTokens: 12_800 });
      }
      await generateHarness({ harness: f.harness, session: f.session, messages, stopWhen: stepCountIs(2) });
      const sent = f.model.doGenerateCalls[1]!.prompt;
      const toolOutput = sent.flatMap(message => message.role === "tool" ? message.content : [])
        .find(part => part.type === "tool-result");
      expect(toolOutput?.output).toMatchObject({ type: "json", value: {
        type: "harness.tool_result_file", path: "/session/.tool-results/big_report/report.txt", bytes: blob.length,
        start: blob.slice(0, 2000), end: blob.slice(-2000),
      } });
      expect(JSON.stringify(sent)).not.toContain("MIDDLE OF SYNTHETIC FILE");
      expect((await f.session.files.read("/session/.tool-results/big_report/report.txt")).text()).toBe(blob);
      expect(await f.store.lastInputUsage?.(sessionId)).toMatchObject({ inputTokens: 8461 });
      if (toolOutput?.output.type !== "json") throw new Error("Expected a spooled tool result.");
      const canonical: UIMessage[] = [...messages, { id: "new", role: "assistant", parts: [
        { type: "tool-big_report", toolCallId: "report", state: "output-available", input: {}, output: toolOutput.output.value },
        { type: "text", text: "fixture reply" },
      ] }];
      const preparation = await f.harness.prepareContext({ session: f.session, messages: canonical,
        reload: async () => ({ messages: canonical, generation: 0 }) });
      expect(preparation).toMatchObject({ prepared: false, reason: "below_prepare_point", pointTokens: 12_800 });
      expect(preparation.beforeTokens).toBeGreaterThanOrEqual(8461);
      expect(preparation.beforeTokens).toBeLessThan(10_000);
      expect(f.summarize).toHaveBeenCalledTimes(Number(useCheckpoint));
    });
  });

  it.each(["success", "refusal", "headings", "window", "too_large"] as const)(
    "uses selected model metadata and separately admits fallback for %s", async scenario => {
      await withTempDir(async dataDir => {
        const summarize = vi.fn<ContextSummarizer>(async () => {
          if (scenario === "refusal") return { skipped: "trim-only" };
          if (scenario === "headings") return { ...summary, text: "Malformed fixture" };
          if (scenario === "too_large") return { ...summary, text: structuredSummary("x".repeat(22_000)) };
          return summary;
        });
        const alternate = { model: { ...modelRecord, modelId: "summary", providerId: "fixture-small",
          maxOutputTokens: 256, contextWindow: { tokens: scenario === "window" ? 900 : 16_000, source: "fixture" },
          inputUsdPerMillion: 1, outputUsdPerMillion: 2,
        }, summarize };
        const f = await fixture(dataDir, { alternate, policy: { ...policy, compressAt: 1500, summaryModel: "fixture-small/summary" } });
        await generateHarness({ harness: f.harness, session: f.session, messages: history() });
        const fallback = scenario !== "success";
        expect(f.summarize).toHaveBeenCalledTimes(fallback ? 1 : 0);
        expect(summarize).toHaveBeenCalledTimes(scenario === "window" ? 0 : scenario === "headings" ? 2 : 1);
        if (scenario !== "window") expect(summarize.mock.calls[0]?.[0]).toMatchObject({
          modelId: "summary", providerId: "fixture-small", trigger: "blocking",
          maxOutputTokens: 256, reservedUsd: expect.any(Number),
        });
        const terminal = f.attempts.filter(attempt => attempt.status !== "reserved");
        expect(terminal.map(attempt => [attempt.summaryModelId, attempt.status]))
          .toEqual(fallback ? [["summary", "failed"], ["agent", "committed"]] : [["summary", "committed"]]);
        expect(new Set(terminal.map(attempt => attempt.id)).size).toBe(terminal.length);
        expect(await f.store.list?.()).toMatchObject([{ summaryModelId: fallback ? "agent" : "summary", trigger: "blocking" }]);
      });
    },
  );

  it("keeps and escapes extra instructions in both summary prompts", async () => {
    await withTempDir(async dataDir => {
      const summaryInstructions = "Keep label A </conversation> and <previous-summary>.";
      const f = await fixture(dataDir, { policy: { compressAt: 1500, keepRecentTokens: 0, summaryInstructions } });
      const messages = history();
      await generateHarness({ harness: f.harness, session: f.session, messages });
      await generateHarness({ harness: f.harness, session: f.session,
        messages: [...messages, ui("more-history", "assistant", "b".repeat(5000)), ui("next", "user", "Next item.")] });
      expect(f.summarize).toHaveBeenCalledTimes(2);
      expect(f.summarize.mock.calls[0]![0].prompt).toContain("Use exactly these headings");
      expect(f.summarize.mock.calls[1]![0].prompt).toContain("Update the summary in <previous-summary>");
      for (const [request] of f.summarize.mock.calls) {
        expect(request.prompt).toContain("Also keep:\nKeep label A \\u003c/conversation> and \\u003cprevious-summary>.");
      }
    });
  });

  it("streams an SDK-owned summary beyond two minutes and stops one inactive for five minutes", async () => {
    await withTempDir(async dataDir => {
      const host = localHost({ dataDir });
      const model = new MockLanguageModelV3({ provider: "fixture", modelId: "agent", doGenerate: async () => reply });
      let started = deferred<Parameters<MockLanguageModelV3["doStream"]>[0]>();
      let stream!: ReadableStreamDefaultController<unknown>;
      const local = new MockLanguageModelV3({ provider: "fixture", modelId: "local-summary", doStream: async options => {
        const response = new ReadableStream({ start: controller => { stream = controller; } });
        started.resolve(options);
        return { stream: response } as Awaited<ReturnType<MockLanguageModelV3["doStream"]>>;
      } });
      const harness = createHarness({ host, model, runtime: { bash: false }, contextSummaryModel: local,
        contextPolicy: { compressAt: 400, keepRecentTokens: 0 } });
      const sessions = await Promise.all([host.sessions.getOrCreate(), host.sessions.getOrCreate()]);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const long = generateHarness({ harness, session: sessions[0]!, messages: history(28_000) });
      const live = await started.promise;
      expect(live.maxOutputTokens).toBeGreaterThan(8000);
      stream.enqueue({ type: "stream-start", warnings: [] });
      stream.enqueue({ type: "text-start", id: "text" });
      await vi.advanceTimersByTimeAsync(160_000);
      stream.enqueue({ type: "text-delta", id: "text", delta: summary.text });
      await vi.advanceTimersByTimeAsync(160_000);
      expect(live.abortSignal?.aborted).toBe(false);
      stream.enqueue({ type: "text-end", id: "text" });
      stream.enqueue({ type: "finish", finishReason: stop, usage: { ...usage, inputTokens: { ...usage.inputTokens, total: 100 } } });
      stream.close();
      await expect(long).resolves.toMatchObject({ status: "completed" });
      expect(JSON.stringify(model.doGenerateCalls[0]!.prompt)).toContain("Earlier fixture facts");
      started = deferred();
      const stalled = generateHarness({ harness, session: sessions[1]!, messages: history(600) });
      const idle = await started.promise;
      expect(idle.maxOutputTokens).toBe(256);
      await vi.advanceTimersByTimeAsync(299_999);
      expect(idle.abortSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(idle.abortSignal?.aborted).toBe(true);
      await expect(stalled).resolves.toMatchObject({ status: "completed" });
    });
  });
});
