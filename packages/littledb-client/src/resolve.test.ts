import { mkdir, mkdtemp, readFile, readdir, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createLittleDB } from "./client.js";
import { createTransport } from "./http.js";
import { createResolver } from "./resolve.js";
import { fakeLittleDB } from "./test/fake-littledb.js";
import { testLittleDB } from "./testing.js";

const support = { system: "Answer refunds within 30 days.", model: "smart" } as const;

afterEach(() => {
  vi.useRealTimers();
});

describe("resolve fallbacks", () => {
  it("never falls back to a trial candidate: only a live answer is kept as last known", async () => {
    const fake = fakeLittleDB();
    const resolver = createResolver({ transport: createTransport({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch }), onError: () => {}, cacheTtlMs: 0, stickyCacheTtlMs: 0 });
    const answer = (versionId: string, mode: string) =>
      fake.setResolution({ subjectId: "sub_1", versionId, number: 1, status: mode === "live" ? "approved" : "trial", mode, content: { system: versionId }, channel: "production" });

    answer("ver_live", "live");
    await resolver.resolve({ kind: "harness", slug: "support", stickyKey: "a" });
    answer("ver_candidate", "trial");
    await resolver.resolve({ kind: "harness", slug: "support", stickyKey: "b" });

    fake.override(() => ({ status: 503, body: { error: { code: "unavailable", message: "down" } } }));
    const during = await resolver.resolve({ kind: "harness", slug: "support", stickyKey: "c", bootstrap: support });
    expect(during).toMatchObject({ fallback: "last_known", versionId: "ver_live", mode: "live", content: { system: "ver_live" } });
  });

  it("reads the project holdout and traces it as holdout traffic", async () => {
    const fake = fakeLittleDB();
    fake.setResolution({ subjectId: "sub_1", versionId: "ver_old", number: 3, status: "retired", mode: "holdout", content: support, channel: "production" });
    const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch, onError: () => {} });
    const resolution = await db.resolve({ kind: "harness", slug: "support", stickyKey: "held" });
    expect(resolution).toMatchObject({ mode: "holdout", versionId: "ver_old" });
    expect(resolution.fallback).toBeUndefined();

    const tracer = db.harnessTracer({ harness: "support", resolution });
    await tracer.onEvent({ type: "harness.session.started", sessionId: "held", turnId: "t1", timestamp: "2026-10-21T00:00:00.000Z" });
    await db.flush();
    expect([...fake.traces.values()][0]).toMatchObject({ environment: "holdout", versionId: "ver_old" });
  });

  it("keeps the live answer in a file, so a new process that starts during an outage runs it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "littledb-last-known-"));
    try {
      const file = join(dir, "last-live.json");
      const live = testLittleDB({ live: { "harness:support": { ...support, system: "Version from LittleDB." } }, dir });
      await live.db.resolve({ kind: "harness", slug: "support", bootstrap: support });
      await vi.waitFor(async () => expect(JSON.parse(await readFile(file, "utf8")).entries).toBeDefined(), { timeout: 3_000 });

      const restarted = testLittleDB({ dir });
      restarted.setDown(true);
      const resolution = await restarted.db.resolve({ kind: "harness", slug: "support", bootstrap: support });
      expect(resolution).toMatchObject({ fallback: "last_known", content: { system: "Version from LittleDB." } });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["flush", "shutdown"] as const)("%s finishes only the pending live save before the timer fires", async (finish) => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), "littledb-exit-"));
    try {
      const lastLive = join(dir, "last-live.json");
      const t = testLittleDB({ dir, resolveCacheTtlMs: 0 });
      const input = { kind: "harness", slug: "fixture" } as const;
      t.setLive("harness:fixture", { marker: "v1" });
      t.startTrial("harness:fixture", { marker: "candidate" });
      await t.db.resolve({ ...input, stickyKey: "trial" });
      await t.db.flush();
      expect(await readdir(dir)).toEqual([]);

      t.stopTrial("harness:fixture");
      await t.db.resolve(input);
      t.setLive("harness:fixture", { marker: "v2" });
      await t.db.resolve({ ...input, stickyKey: "live", bootstrap: { marker: "bootstrap" } });
      expect(await readdir(dir)).toEqual([]);
      await t.db[finish]();
      const saved = JSON.parse(await readFile(lastLive, "utf8"));
      expect(Object.values(saved.entries)).toEqual([expect.objectContaining({ mode: "live", content: { marker: "v2" } })]);
      expect(JSON.stringify(saved)).not.toMatch(/bootstrap|candidate|model|stickyKey/u);
      const restarted = testLittleDB({ dir });
      restarted.setDown(true);
      expect(await restarted.db.resolve(input)).toMatchObject({ fallback: "last_known", content: { marker: "v2" } });

      await unlink(lastLive);
      vi.advanceTimersByTime(1_000);
      await t.db.shutdown();
      expect(await readdir(dir)).toEqual([".gitignore"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["flush", "shutdown"] as const)("%s reports a failed write once and still completes", async (finish) => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), "littledb-failure-"));
    try {
      const onError = vi.fn();
      const lastLive = join(dir, "last-live.json");
      const t = testLittleDB({ dir, onError });
      t.setLive("harness:fixture", { marker: "live" });
      await t.db.resolve({ kind: "harness", slug: "fixture" });
      await mkdir(lastLive); // Force rename to fail after a successful resolve.
      await expect(t.db[finish]()).resolves.toBeUndefined();
      await t.db.shutdown();
      expect(onError).toHaveBeenCalledExactlyOnceWith(expect.anything(), { operation: "resolve.lastLive" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("joins a save the timer already started and serializes the next version", async () => {
    vi.useFakeTimers();
    const dir = await mkdtemp(join(tmpdir(), "littledb-overlap-"));
    try {
      const lastLive = join(dir, "last-live.json");
      const onError = vi.fn();
      const t = testLittleDB({ dir, onError, resolveCacheTtlMs: 0 });
      const input = { kind: "harness", slug: "fixture" } as const;
      t.setLive("harness:fixture", { marker: "v1" });
      await t.db.resolve(input);
      vi.advanceTimersByTime(1_000);
      const first = t.db.flush();
      t.setLive("harness:fixture", { marker: "v2" });
      await t.db.resolve(input);
      const second = t.db.flush();
      await Promise.all([first, second, t.db.shutdown()]);
      expect(await readFile(lastLive, "utf8")).toContain('"marker": "v2"');
      expect(await readdir(dir)).toEqual([".gitignore", "last-live.json"]);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the two-second resolver default independent of the general request timeout", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      for (const resolveTimeoutMs of [undefined, 123]) {
        const t = testLittleDB({ timeoutMs: 456, resolveTimeoutMs });
        await t.db.resolve({ kind: "harness", slug: "fixture" });
        expect(timeout).toHaveBeenLastCalledWith(resolveTimeoutMs ?? 2_000);
        await t.db.request("GET", "/subjects");
        expect(timeout).toHaveBeenLastCalledWith(456);
      }
    } finally {
      timeout.mockRestore();
    }
  });

  describe("holds an answer no longer than its limit in all", () => {
    const never = () => new Promise<Response>(() => {});
    const live = { subjectId: "s", versionId: "v", number: 1, status: "approved", mode: "live", channel: "production", content: support };
    const input = { kind: "harness", slug: "support", stickyKey: "a", bootstrap: support } as const;
    const ask = async (fetch: typeof globalThis.fetch, times = 1) => {
      const db = createLittleDB({ url: "http://littledb.test", apiKey: "ldb_test", fetch, onError: () => {}, resolveTimeoutMs: 200, revalidateMs: 0 });
      const from = performance.now();
      const answers = await Promise.all(Array.from({ length: times }, () => db.resolve(input)));
      return { answers, ms: performance.now() - from };
    };

    it.each([
      ["LittleDB never answers", never],
      ["its answer never ends", async () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode("{")); } }))],
      ["the app's own fetch tries again and ignores the signal", async () => {
        for (let attempt = 0; attempt < 20; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
        return Response.json(live);
      }],
    ])("when %s", async (_, fetch) => {
      const { answers, ms } = await ask(fetch);
      expect(answers[0]).toMatchObject({ fallback: "bootstrap", content: support, error: expect.stringMatching(/timed out after 200 ms/u) });
      expect(ms).toBeLessThan(350);
    });

    it("when a second turn joins a slow first answer and then checks it again", async () => {
      let calls = 0;
      const { answers, ms } = await ask(async () => {
        calls += 1;
        if (calls > 1) return never();
        await new Promise((resolve) => setTimeout(resolve, 150));
        return Response.json(live);
      }, 2);
      expect(answers.map((one) => one.versionId)).toEqual(["v", "v"]);
      expect(ms).toBeLessThan(350);
    });
  });

  it("stops asking LittleDB after repeated failures, then asks again after the cool-down", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const server = testLittleDB({ breakerFailures: 2, breakerCooldownMs: 30_000, resolveCacheTtlMs: 0 });
    server.setDown(true);
    for (const key of ["a", "b", "c", "d"]) {
      await server.db.resolve({ kind: "harness", slug: "support", stickyKey: key, bootstrap: support });
    }
    const resolves = () => server.requests.filter((r) => r.path === "/v1/resolve").length;
    expect(resolves()).toBe(2);
    const skipped = await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "e", bootstrap: support });
    expect(skipped).toMatchObject({ fallback: "bootstrap", content: support });
    expect(skipped.error).toMatch(/asking again in \d+ s/u);

    vi.setSystemTime(Date.now() + 31_000);
    server.setDown(false);
    const back = await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "f", bootstrap: support });
    expect(back.fallback).toBeUndefined();
    expect(resolves()).toBe(3);
  });
});

describe("sessions keep their version until it is rolled back", () => {
  it("keeps a session on its version through a promotion, and moves it off a rollback", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const server = testLittleDB({ revalidateMs: 30_000 });
    const v1 = (await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "s1", bootstrap: support })).versionId;
    const v2 = server.setLive("harness:support", { ...support, system: "Version 2." });

    vi.setSystemTime(Date.now() + 31_000);
    const afterPromotion = await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "s1", bootstrap: support });
    expect(afterPromotion.versionId).toBe(v1);
    const newSession = await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "s2", bootstrap: support });
    expect(newSession.versionId).toBe(v2);

    // v2 is rolled back: s2 was on it and moves to v1 at its next check.
    server.rollback("harness:support");
    vi.setSystemTime(Date.now() + 31_000);
    const afterRollback = await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "s2", bootstrap: support });
    expect(afterRollback.versionId).toBe(v1);
    const lastCheck = server.requests.filter((r) => r.path === "/v1/resolve").at(-1)?.body as Record<string, unknown>;
    expect(lastCheck.currentVersionId).toBe(v2);
  });

  it("moves a session off a trial candidate when the trial stops", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const server = testLittleDB({ revalidateMs: 30_000 });
    const live = (await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "s1", bootstrap: support })).versionId;
    const candidate = server.startTrial("harness:support", { ...support, system: "Candidate." });
    expect((await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "s2", bootstrap: support })).versionId).toBe(candidate);

    server.stopTrial("harness:support");
    vi.setSystemTime(Date.now() + 31_000);
    const after = await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "s2", bootstrap: support });
    expect(after).toMatchObject({ versionId: live, mode: "live" });
  });

  it("answers from the session's kept version between checks, without a request", async () => {
    const server = testLittleDB();
    await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "s1", bootstrap: support });
    await server.db.resolve({ kind: "harness", slug: "support", stickyKey: "s1", bootstrap: support });
    expect(server.requests.filter((r) => r.path === "/v1/resolve")).toHaveLength(1);
  });
});

describe("declared content", () => {
  const Support = z.object({ system: z.string().min(1), model: z.enum(["fast", "smart"]) });

  it("sends the content shape as JSON Schema and returns typed content", async () => {
    const server = testLittleDB();
    const resolution = await server.db.resolve({ kind: "harness", slug: "support", bootstrap: support, schema: Support });
    const model: "fast" | "smart" | undefined = resolution.content?.model;
    expect(model).toBe("smart");
    expect(server.schemaOf("harness:support")).toMatchObject({ type: "object", properties: { model: { enum: ["fast", "smart"] } } });
  });

  it("never runs a version that does not match: the bootstrap runs and onError says why", async () => {
    const errors: string[] = [];
    const server = testLittleDB({ live: { "harness:support": { system: "Hi", model: "huge" } }, onError: (error) => errors.push(String(error)) });
    const resolution = await server.db.resolve({ kind: "harness", slug: "support", bootstrap: support, schema: Support });
    expect(resolution).toMatchObject({ fallback: "invalid", versionId: null, content: support });
    expect(errors.join("\n")).toMatch(/model/u);
  });
});

describe("changes in code", () => {
  it("tells you once when LittleDB opened a proposal for an edit in your code", async () => {
    const changes: unknown[] = [];
    const server = testLittleDB({ onCodeChange: (change) => changes.push(change), resolveCacheTtlMs: 0 });
    await server.db.resolve({ kind: "harness", slug: "support", bootstrap: support });
    const edited = { ...support, system: "Answer refunds within 45 days." };
    const first = await server.db.resolve({ kind: "harness", slug: "support", bootstrap: edited });
    await server.db.resolve({ kind: "harness", slug: "support", bootstrap: edited });
    expect(first.code).toMatchObject({ state: "changed" });
    // The live version keeps running until the proposal ships.
    expect(first.content).toEqual(support);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ kind: "harness", slug: "support", proposalId: server.codeProposals("harness:support")[0]?.id });
  });

  it("passes the calling workflow through", async () => {
    const server = testLittleDB();
    await server.db.resolve({ kind: "harness", slug: "income-verifier", caller: { kind: "workflow", slug: "loan-desk", step: "verify" } });
    expect(server.requests[0]?.body).toMatchObject({ caller: { kind: "workflow", slug: "loan-desk", step: "verify" } });
  });
});
