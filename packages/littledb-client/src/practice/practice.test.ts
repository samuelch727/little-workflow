import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, localHost } from "@little-stack/harness";
import { createLittleDB, feedbackId, littleDBFromEnv } from "@little-stack/littledb";
import { harnessSender, managedAgentSender, readScenarios, runPractice, type PracticeScenario, type PracticeSender } from "@little-stack/littledb/practice";
import { testLittleDB } from "@little-stack/littledb/testing";
import { createUIMessageStreamResponse, type UIMessageChunk } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fakeLittleDB } from "../test/fake-littledb.js";
import { passesCheck } from "./scenarios.js";

const one: PracticeScenario = {
  id: "refund",
  user: "practice-ana",
  turns: ["A synthetic practice turn."],
  expect: [{ path: "reply", contains: "approved" }],
  comment: "I still need an answer.",
  outcome: "resolved",
};
const at = "2026-12-01T00:00:00.000Z";
let stateDir: string;
beforeEach(async () => {
  stateDir = await mkdtemp(join(tmpdir(), "littledb-practice-"));
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await rm(stateDir, { force: true, recursive: true });
});

it.each([
  [one, { extra: true }],
  [one, { expect: [{ path: "reply", includes: "approved" }] }],
  [one, { expect: [{ path: "reply", equals: "yes", contains: "yes" }] }],
  [one, { expect: [{ path: "reply", matches: "[" }] }],
  [one, { expect: [{ path: "user", equals: "practice-ana" }] }],
  [one, { id: "feedback\n" }],
  [one, { user: "littledb-test:member" }],
])("refuses invalid checked scenario fields at their physical line", async (scenario, edit) => {
  const file = join(stateDir, "scenarios.jsonl");
  await writeFile(file, JSON.stringify(scenario) + "\n\n" + JSON.stringify({ ...scenario, id: "second", ...edit }));
  await expect(readScenarios(file)).rejects.toThrow(/line 3/u);
});

it("reads UTF-8 JSONL in order and refuses a duplicate ID", async () => {
  const file = join(stateDir, "scenarios.jsonl");
  const second = { ...one, id: "second", turns: ["Olá"] };
  await writeFile(file, "\uFEFF" + [one, second].map(item => JSON.stringify(item)).join("\r\n"));
  expect(await readScenarios(file)).toEqual([one, second]);
  await writeFile(file, "\n" + [one, one].map(item => JSON.stringify(item)).join("\n"));
  await expect(readScenarios(file)).rejects.toThrow("Duplicate practice scenario id at line 3.");
});

it("checks JSON equality, string and array containment, negative containment, regex and missing paths", () => {
  const result = { reply: "Refund approved", output: { tags: [{ done: true }], amount: 10 }, facts: { resolved: true } };
  expect(passesCheck(result, { path: "output.tags", equals: [{ done: true }] })).toBe(true);
  expect(passesCheck(result, { path: "facts.resolved", equals: true })).toBe(true);
  expect(passesCheck(result, { path: "reply", contains: "approved" })).toBe(true);
  expect(passesCheck(result, { path: "output.tags", contains: { done: true } })).toBe(true);
  expect(passesCheck(result, { path: "reply", notContains: "rejected" })).toBe(true);
  expect(passesCheck(result, { path: "reply", notContains: "approved" })).toBe(false);
  expect(passesCheck(result, { path: "reply", matches: "^Refund .+d$" })).toBe(true);
  expect(passesCheck(result, { path: "reply", matches: "rejected" })).toBe(false);
  expect(passesCheck(result, { path: "output.missing", notContains: "anything" })).toBe(false);
  expect(passesCheck(result, { path: "output.amount", equals: "10" })).toBe(false);
  expect(passesCheck(result, { path: "facts.toString", matches: ".*" })).toBe(false);
});

it("plays six traced sessions in order with four up, two complaints and six outcomes, then skips each completed scenario", async () => {
  const fake = testLittleDB();
  const scenarios = Array.from({ length: 6 }, (_, index) => ({ ...one, id: `refund-${index}`, comment: `No answer for scenario ${index}.` }));
  const send = vi.fn<PracticeSender>(async (item, { sessionId }) => {
    const traceId = `t_${item.id}_${sessionId}`;
    fake.db.ingest({ traces: [{ id: traceId, sessionId, startTime: at }] });
    await fake.db.flush();
    return { sessionId, traceId, reply: ["refund-2", "refund-5"].includes(item.id) ? "Unavailable" : "Approved and approved" };
  });
  const onProgress = vi.fn();
  const options = { db: fake.db, scenarios, send, runId: "six", stateDir, onProgress };
  const everyStep = scenarios.map((_, index) => [index + 1, 6]);
  try {
    const report = await runPractice(options);
    expect(onProgress.mock.calls).toEqual(everyStep);
    expect(report).toMatchObject({ sessions: 6, turns: 6, thumbsUp: 4, thumbsDown: 2, outcomes: 6, failed: ["refund-2", "refund-5"] });
    expect(send.mock.calls.map(([item]) => item.id)).toEqual(scenarios.map(item => item.id));
    expect(new Set([...fake.traces.values()].map(row => row.sessionId)).size).toBe(6);
    const feedback = fake.requests.filter(request => request.path === "/v1/feedback").map(request => request.body);
    expect(feedback).toEqual(scenarios.map((item, index) => ({
      id: feedbackId(item.user, `six:${item.id}`), userId: item.user, revision: 0, traceId: expect.any(String),
      ...(index === 2 || index === 5 ? { thumbs: "down", comment: item.comment } : { thumbs: "up" }),
    })));
    expect([...fake.outcomes.values()].map(item => [item.name, item.value, item.revision])).toEqual(
      [1, 1, 0, 1, 1, 0].map(value => ["resolved", value, 0]),
    );
    const requests = fake.requests.length;
    expect(await runPractice(options)).toMatchObject({ skipped: 6, thumbsDown: 2, outcomes: 6 });
    // Those that an earlier try finished count too.
    expect(onProgress.mock.calls).toEqual([...everyStep, ...everyStep]);
    expect(fake.requests).toHaveLength(requests);
    expect(send).toHaveBeenCalledTimes(6);
    const [directory] = await readdir(stateDir);
    const saved = await readdir(join(stateDir, directory!));
    expect(saved).toHaveLength(6);
    for (const file of saved) {
      expect(await readFile(join(stateDir, directory!, file), "utf8")).toMatch(/^\{"passed":(?:true|false),"feedback":"(?:down|up)","outcome":true\}$/u);
    }
    await runPractice({ ...options, runId: "new-six" });
    expect(new Set([...fake.traces.values()].map(row => row.sessionId)).size).toBe(12);
  } finally {
    await fake.db.shutdown();
  }
});

it("replays an interrupted scenario in the same session, keeps the first thumb and reports a conflict", async () => {
  const fake = fakeLittleDB();
  const db = createLittleDB({ url: fake.url, apiKey: fake.apiKey, fetch: fake.fetch });
  let attempt = 0;
  const send = vi.fn<PracticeSender>(async (_, { sessionId }) => {
    attempt++;
    return { sessionId, traceId: `trace-${attempt}`, reply: attempt === 1 ? "Unavailable" : "approved" };
  });
  // Simulate a lost outcome receipt after feedback committed. The outcome has
  // reached LittleDB, so sending the same revision must leave its first value.
  const outcomeStore = testLittleDB();
  const outcome = vi.fn(async (request: Parameters<typeof db.outcome>[0]) => {
    const receipt = await outcomeStore.db.outcome(request);
    if (attempt === 1) throw new Error("private transport detail");
    return receipt;
  });
  const options = { db: { feedback: db.feedback, outcome }, scenarios: [one], send, runId: "resume", stateDir };
  try {
    await expect(runPractice(options)).rejects.toThrow(/^Practice scenario refund could not send the report\.$/u);
    expect(await runPractice(options)).toMatchObject({ feedbackConflicts: ["refund"], outcomes: 1, skipped: 0 });
    expect(send.mock.calls[0]?.[1]).toEqual(send.mock.calls[1]?.[1]);
    expect([...fake.feedback.values()]).toEqual([expect.objectContaining({ traceId: "trace-1", value: 0, comment: one.comment })]);
    expect([...outcomeStore.outcomes.values()]).toEqual([expect.objectContaining({ value: 0, revision: 0 })]);
    expect(await runPractice(options)).toMatchObject({ skipped: 1 });
    expect(outcome).toHaveBeenCalledTimes(2);
  } finally {
    await db.shutdown();
    await outcomeStore.db.shutdown();
  }
});

it("validates every scenario before sending and gives a failed check without a throw offline", async () => {
  const db = littleDBFromEnv({}, {});
  const send = vi.fn<PracticeSender>(async (_, { sessionId }) => ({ sessionId, reply: "Unavailable" }));
  const log = vi.mocked(console.log);
  try {
    const invalid = { ...one, id: "invalid", expect: [{ path: "reply", includes: "text" }] } as unknown as PracticeScenario;
    await expect(runPractice({ db, scenarios: [one, invalid], send, stateDir })).rejects.toThrow(/item 2/u);
    expect(send).not.toHaveBeenCalled();
    expect(await runPractice({ db, scenarios: [{ ...one, silent: true }], send, stateDir })).toMatchObject({ failed: ["refund"], offline: true, thumbsDown: 0 });
    expect(log).toHaveBeenCalledWith("LittleDB is offline. Nothing was sent.");
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/synthetic practice turn|Unavailable|still need an answer/u);
  } finally {
    await db.shutdown();
  }
});

it("retries generic reports on the service's Retry-After and names a 429 without timing", async () => {
  const requests: string[] = [];
  let throttleNextFeedback = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    const route = new URL(String(input)).pathname;
    requests.push(route);
    if (route === "/v1/feedback" && throttleNextFeedback) {
      throttleNextFeedback = false;
      return Response.json({ error: { code: "rate_limited", message: "fixture" } }, { status: 429, headers: { "Retry-After": "0" } });
    }
    if (route === "/v1/feedback") return Response.json({ traceId: "trace", scores: [] });
    return Response.json({ error: { message: "private transport detail" } }, { status: 429, headers: { "Retry-After": "invalid" } });
  });
  const db = createLittleDB({ url: "https://db.example.test", apiKey: "fixture", fetch });
  const send: PracticeSender = async (item, { sessionId }) => ({ sessionId, traceId: "trace", reply: item.id });
  try {
    await expect(runPractice({ db, scenarios: [one, { ...one, id: "second", outcome: undefined }], send, stateDir }))
      .rejects.toThrow(/scenario refund.*HTTP 429 without a usable retry time/u);
    expect(requests).toEqual(["/v1/feedback", "/v1/outcomes"]);
    throttleNextFeedback = true;
    await runPractice({ db, scenarios: [{ ...one, outcome: undefined }], send, runId: "retry", stateDir });
    expect(requests.slice(-2)).toEqual(["/v1/feedback", "/v1/feedback"]);
  } finally { await db.shutdown(); }
});

it("plays a local mock harness with optional params and keeps authority fields out of the turn context", async () => {
  const fake = testLittleDB();
  const model = new MockLanguageModelV3({
    doGenerate: {
      content: [{ type: "text", text: "approved" }], finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
      warnings: [],
    },
  });
  const tracer = fake.db.harnessTracer({ harness: "support", metadata: { fixture: true } });
  const turnOptions = vi.fn((_context: { extraBody?: unknown }) => ({}));
  const harness = createHarness({
    model, host: localHost({ dataDir: join(stateDir, "host") }), runtime: { bash: false },
    onEvent: tracer.onEvent, turnOptions,
  });
  const send = harnessSender({ harness, tracer });
  const params = { staffId: "e-102", role: "admin", userId: "fixture-admin" };
  try {
    expect(await runPractice({
      db: fake.db, scenarios: [one, { ...one, id: "staff", turns: ["First", "Second"], params }], send, stateDir,
    })).toMatchObject({ thumbsUp: 2 });
    const [absent, ...present] = turnOptions.mock.calls.map(([context]) => context);
    expect(absent).not.toHaveProperty("extraBody");
    expect(present.map(context => context.extraBody)).toStrictEqual([{ params }, { params }]);
    expect([...fake.traces.values()]).toEqual(Array.from({ length: 3 }, () => expect.objectContaining({
      sessionId: expect.stringMatching(/^practice-/u), userId: one.user, metadata: { fixture: true, practice: true },
    })));
  } finally {
    await fake.db.shutdown();
  }
});

it("plays a signed managed chat through fixture streams, preserving the exact session and final trace", async () => {
  const db = testLittleDB();
  const url = "https://agent.example.test/c/lc_fixture";
  const bodies: { chatId: string; context: unknown; message: { parts: unknown[] } }[] = [];
  let attempts = 0;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init);
    expect(request.url).toBe(`${url}/chat`);
    expect(request.redirect).toBe("error");
    const token = request.headers.get("x-little-user");
    const [, payload] = token!.split(".");
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toMatchObject({ sub: one.user, aud: "lc_fixture", sealed: expect.any(String) });
    const body = await request.json() as typeof bodies[number];
    attempts++;
    if (attempts === 2) return Response.json({ code: "rate_limited" }, { status: 429, headers: { "Retry-After": "0" } });
    bodies.push(body);
    const messageId = `assistant-${bodies.length}`;
    const traceId = `tr_${messageId}`;
    const chunks: UIMessageChunk[] = [
      { type: "start", messageId, messageMetadata: { littledb: { traceId } } },
      { type: "text-start", id: messageId }, { type: "text-delta", id: messageId, delta: "approved" },
      { type: "text-end", id: messageId }, { type: "finish" },
    ];
    return createUIMessageStreamResponse({ stream: new ReadableStream({ start(controller) {
      chunks.forEach(chunk => controller.enqueue(chunk));
      controller.close();
    } }) });
  });
  expect(() => managedAgentSender({ url, authorizedTestUrl: "https://other.example.test/c/lc_fixture", userSecret: "fixture", fetch })).toThrow(/authorized managed test/u);
  const facts = vi.fn((chat: { messages: readonly { role: string }[] }) => ({ finished: chat.messages.length === 4 }));
  const send = managedAgentSender({ url, authorizedTestUrl: url, userSecret: "offline-fixture", fetch, facts });
  const turns = ["first", "second"];
  try {
    const report = await runPractice({
      db: db.db, scenarios: [{ ...one, turns, params: { customerId: "fixture-user" },
        expect: [...one.expect, { path: "facts.finished", equals: true }] }], send, stateDir,
    });
    expect(report).toMatchObject({ sessions: 1, turns: 2, thumbsUp: 1 });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(new Set(bodies.map(body => body.chatId)).size).toBe(1);
    expect(bodies.map(body => body.context)).toEqual([{ practice: true }, { practice: true }]);
    expect(bodies.map(body => body.message.parts)).toEqual(turns.map(text => [{ type: "text", text }]));
    expect(facts).toHaveBeenCalledOnce();
    expect(db.requests.find(request => request.path === "/v1/feedback")?.body).toMatchObject({ traceId: "tr_assistant-2" });
    expect([...db.outcomes.values()][0]?.sessionKey).toBe(bodies[0]?.chatId);
  } finally { await db.db.shutdown(); }
});
