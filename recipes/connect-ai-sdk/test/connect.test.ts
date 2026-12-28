import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, mock, test } from "node:test";
import { redactStrings } from "@little-stack/littledb";
import { testLittleDB } from "@little-stack/littledb/testing";
import { createSupportAgent } from "../agent.ts";
import { scriptedModel } from "../scripted-model.ts";
import { instructions } from "../support-world.ts";
import { supportDB, supportSubject } from "../littledb.ts";
import { createSupportWorker } from "../worker.ts";

before(() => {
  mock.method(globalThis, "fetch", async () => {
    assert.fail("The recipe must use its in-memory LittleDB transport and scripted model.");
  });
});

const subject = `${supportSubject.kind}:${supportSubject.slug}`;

test("resolves the bootstrap, captures turn content by default, and sends feedback", async (t) => {
  const fake = testLittleDB();
  t.after(() => fake.db.shutdown());
  const agent = createSupportAgent(fake.db, scriptedModel);

  const reply = await agent.turn("Where is order T-100?");
  assert.equal(reply.text, "Order T-100 has shipped.");
  await fake.db.flush();

  const version = fake.versions(subject)[0];
  assert.deepEqual(version?.content, {
    system: "You are a support assistant. Look up orders and issue refunds only after explicit confirmation.",
    model: "support-script",
  });
  assert.equal(version?.origin, "code");
  assert.equal(fake.traces.size, 1);
  const trace = fake.traces.get(reply.traceId);
  assert.equal(trace?.harness, supportSubject.slug);
  assert.equal(trace?.versionId, version?.id);
  assert.equal(trace?.environment, "production");
  const root = fake.spansOf(reply.traceId).find((span) => span.parentId === undefined);
  assert.equal(root?.status, "ok");
  assert.equal(root?.input, "Where is order T-100?");
  assert.equal(root?.output, reply.text);

  const spans = fake.spansOf(reply.traceId);
  const modelSpans = spans.filter((span) => span.type === "llm");
  assert.equal(modelSpans.length, 2);
  assert.ok(modelSpans.every((span) => span.model === "support-script" && span.parentId === "turn"));
  assert.deepEqual(spans.filter((span) => span.type === "tool").map((span) => span.name), ["lookup_order"]);
  assert.deepEqual(modelSpans[0]?.input, { system: version.content.system, messages: [{ role: "user", content: "Where is order T-100?" }] });
  assert.deepEqual(modelSpans.at(-1)?.output, { text: reply.text });
  const tool = spans.find((span) => span.type === "tool");
  assert.deepEqual(tool?.input, { orderId: "T-100" });
  assert.equal(tool?.output, reply.text);

  const feedback = await agent.feedback(reply.traceId, "up");
  assert.equal(feedback.traceId, reply.traceId);
  const sent = fake.requests.find((request) => request.path === "/v1/feedback");
  assert.equal(sent?.method, "POST");
  assert.equal((sent?.body as { traceId: string }).traceId, reply.traceId);
  assert.equal((sent?.body as { thumbs: string }).thumbs, "up");
});

test("captures explicitly enabled content through the client's redactor", async (t) => {
  const fake = testLittleDB({
    captureContent: true,
    redact: redactStrings((value) => value.replaceAll("T-100", "[fictional order]")),
  });
  t.after(() => fake.db.shutdown());
  const agent = createSupportAgent(fake.db, scriptedModel);

  const reply = await agent.turn("Where is order T-100?");
  assert.equal(reply.text, "Order T-100 has shipped.");
  await fake.db.flush();

  const root = fake.spansOf(reply.traceId).find((span) => span.parentId === undefined);
  assert.equal(root?.input, "Where is order [fictional order]?");
  assert.equal(root?.output, "Order [fictional order] has shipped.");
  const spans = fake.spansOf(reply.traceId);
  const modelSpans = spans.filter((span) => span.type === "llm");
  assert.deepEqual(modelSpans[0]?.input, {
    system: instructions, messages: [{ role: "user", content: "Where is order [fictional order]?" }],
  });
  assert.deepEqual(modelSpans.at(-1)?.output, { text: root?.output });
  const tool = spans.find((span) => span.type === "tool");
  assert.deepEqual(tool?.input, { orderId: "[fictional order]" });
  assert.equal(tool?.output, root?.output);
});

test("keeps the SDK capture setting unset or honors the supplied recipe setting", async () => {
  for (const [value, expected] of [[undefined, undefined], ["true", true], ["false", false], ["", false]] as const) {
    const db = supportDB({ LITTLEDB_CAPTURE_CONTENT: value });
    try {
      assert.equal(db.offline, true);
      assert.equal(db.captureContent, expected);
    } finally {
      await db.shutdown();
    }
  }
});

test("keeps content off and preserves confirmation, order state, and duplicate refund protection", async (t) => {
  const fake = testLittleDB({ captureContent: false });
  t.after(() => fake.db.shutdown());
  const versionId = fake.setLive(subject, { system: "Synthetic support", model: "script-".repeat(40) });
  const agent = createSupportAgent(fake.db, scriptedModel);
  const turn = async (input: string, expected: string) => {
    const reply = await agent.turn(input);
    assert.equal(reply.text, expected);
    return reply.traceId;
  };

  await turn("yes, refund it", "Please provide a synthetic order ID.");
  await turn("Refund order T-100 now.", "Please explicitly confirm the refund for T-100.");
  const before = await turn("Where is order T-100?", "Order T-100 has shipped.");
  await turn("Yes, refund it.", "Please explicitly confirm the refund for T-100.");
  const after = await turn("Yes, refund it.", "Refund issued for T-100.");
  await turn("Refund order T-100 now.", "Please explicitly confirm the refund for T-100.");
  await turn("Yes, refund it.", "Order T-100 was already refunded.");

  await fake.db.flush();
  assert.notEqual(before, after);
  assert.equal(fake.traces.size, 7);
  for (const trace of fake.traces.values()) {
    assert.equal(trace.input, undefined);
    assert.equal(trace.output, undefined);
    const spans = fake.spansOf(trace.id);
    assert.ok(spans.some((span) => span.type === "llm"));
    assert.ok(spans.every((span) => span.input === undefined && span.output === undefined));
  }
  assert.equal(fake.traces.get(before)?.versionId, versionId);
  const modelSpan = fake.spansOf(before).find((span) => span.type === "llm");
  assert.ok(modelSpan);
  assert.equal(modelSpan.model, `${"script-".repeat(40).slice(0, 199)}…`);
  assert.ok(fake.spansOf(before).some((span) => span.type === "tool" && span.name === "lookup_order"));
  assert.equal(new Set([...fake.traces.values()].map((trace) => trace.sessionId)).size, 1);
});

type SupportCase = { id: string; input: unknown; expected: string };
const cases = readFileSync(new URL("../cases/support-cases.jsonl", import.meta.url), "utf8")
  .trim().split("\n").map((line) => JSON.parse(line) as SupportCase);

test("claims the ten cases, runs their pinned version, and completes on the assigned trace with a score", async (t) => {
  const fake = testLittleDB();
  t.after(() => fake.db.shutdown());
  fake.setLive(subject, { system: "Live instructions", model: "live-script" });
  const worker = createSupportWorker(fake.db);
  assert.equal(cases.length, 10);
  assert.equal(new Set(cases.map(({ id }) => id)).size, 10);

  for (const item of [...cases, { ...cases[0], id: "mismatched-answer", expected: "An incorrect answer." }]) {
    const runId = `run_${item.id}`;
    const traceId = `exp_${runId}`;
    const versionId = "ver_support_candidate";
    fake.queueRun({
      runId, traceId, experimentId: "eex_support", repetition: 1,
      leaseUntil: "2099-01-01T00:00:00.000Z", tools: "safe", attempt: 1,
      subject: supportSubject,
      version: { id: versionId, number: 2, content: { system: "Candidate support instructions", model: "candidate-script" } },
      item,
    });
    assert.deepEqual(await worker.runOnce(), { claimed: 1, completed: 1, failed: 0 });

    const trace = fake.traces.get(traceId);
    assert.equal(trace?.kind, "experiment");
    assert.equal(trace?.harness, supportSubject.slug);
    assert.equal(trace?.versionId, versionId);
    assert.equal(trace?.experimentId, "eex_support");
    assert.equal(trace?.datasetItemId, item.id);
    assert.ok(fake.spansOf(traceId).some((span) => span.type === "llm" && span.model === "candidate-script"));
    const completion = fake.requests.findIndex((request) => request.path === `/v1/worker/runs/${runId}/complete`);
    assert.ok(completion > 0);
    const ingest = fake.requests.slice(0, completion).find((request) =>
      request.path === "/v1/ingest" && (request.body as { traces: { id: string }[] }).traces.some((trace) => trace.id === traceId));
    assert.ok(ingest, "The worker should flush the trace before completing.");
    assert.partialDeepStrictEqual(fake.requests[completion].body, {
      traceId, attempt: 1,
      output: item.id === "mismatched-answer" ? cases[0].expected : item.expected,
      scores: [{ name: "expected_reply", value: Number(item.id !== "mismatched-answer") }],
    });
  }
  assert.equal(fake.traces.size, 11);
  assert.ok(fake.requests.every((request) => request.path !== "/v1/resolve"), "The worker must use its pinned configuration.");
});
