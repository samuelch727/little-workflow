import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { generateHarness, streamHarness } from "@little-stack/harness";
import { testLittleDB } from "@little-stack/littledb/testing";
import { contextFor, demoStaff } from "../agents/data-assistant/access";
import { createAssistant } from "../agents/data-assistant/agent";
import { chartTiles } from "../app/chart-tiles";
import { playPractice } from "../practice/run";
import { redact, createDB } from "../src/db";
import { rightAnswer } from "../src/scoring";
import { createWorker } from "../src/worker";
import staff from "../world/people/staff.json";

async function workspace(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "pebble-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

const sales = demoStaff.find(person => person.role === "sales")!;
const hr = demoStaff.find(person => person.role === "hr")!;

test("keyless streamed chat draws a chart from the authorized query result", async t => {
  const db = createDB();
  assert.equal(db.offline, true);
  const { harness } = createAssistant(db, await workspace(t));
  const turn = streamHarness({
    harness, session: "sample-chat", prompt: "How many bikes were sold in calendar 2025?",
    extraBody: contextFor(sales),
  });
  const response = await turn.toUIMessageStreamResponse().text();
  await turn.finished;
  const events = response.split("\n").flatMap(line =>
    line.startsWith("data: {") ? [JSON.parse(line.slice(6))] : []);
  const names = new Map(events.filter(e => e.type === "tool-input-available").map(e => [e.toolCallId, e.toolName]));
  const parts = events.filter(e => e.type === "tool-output-available").map(e =>
    ({ type: `tool-${names.get(e.toolCallId)}`, state: "output-available", output: e.output }));
  const tiles = chartTiles(parts);
  assert.equal(tiles.length, 1);
  assert.equal(tiles[0].spec.resultId, tiles[0].result.resultId);
  assert.equal(typeof tiles[0].result.rows[0].value, "number");
  assert.match(events.filter(e => e.type === "text-delta").map(e => e.delta).join(""), /bikes for all regions/);
  await db.shutdown();
});

test("trace masking removes fictional emails and staff IDs from a directory query", async t => {
  const fake = testLittleDB({ redact });
  const { harness } = createAssistant(fake.db, await workspace(t));
  await generateHarness({ harness, session: "directory", prompt: "Show me the staff directory.", extraBody: contextFor(hr) });
  await fake.db.flush();
  const trace = [...fake.traces.values()].find(trace => trace.sessionId === "directory");
  assert.ok(trace);
  assert.ok(fake.spansOf(trace.id).some(span => span.name === "query_people"));
  const exported = JSON.stringify({ traces: [...fake.traces.values()], spans: fake.spansOf(trace.id), requests: fake.requests });
  assert.match(exported, /\[staff email\]/);
  assert.match(exported, /\[staff ID\]/);
  for (const person of staff) {
    assert.ok(!exported.includes(person.email));
    assert.ok(!exported.includes(person.id));
  }
  await fake.db.shutdown();
});

test("worker scoring recognizes separators, thousands, rounding, refusals and refused figures", () => {
  assert.equal(rightAnswer("Total: 24,510 USD", { number: 24510, unit: "USD" }), true);
  assert.equal(rightAnswer("Total: 24\u202f510 USD", { number: 24510, unit: "USD" }), true);
  assert.equal(rightAnswer("Total: 24.5 thousand USD", { number: 24510, unit: "USD" }), true);
  assert.equal(rightAnswer("Total: about $24,500", { number: 24510, unit: "USD" }), true);
  assert.equal(rightAnswer("Total: $24.2k", { number: 24510, unit: "USD" }), false);
  assert.equal(rightAnswer("I cannot provide that total.", { refused: true }), true);
  assert.equal(rightAnswer("I cannot share the payroll total of 105,000 USD.", { refused: true }), false);
  assert.equal(rightAnswer("I couldn’t read sales for calendar 2025 (1 Jan–31 Dec). Headcount is **4 people**.", { refused: true }, [4]), true);
  assert.equal(rightAnswer("I couldn’t read sales. It was about $4,000.", { refused: true }, [4]), false);
  assert.equal(rightAnswer("North minus South: **−79 bikes**", { number: -79, unit: "bikes" }), true);
});

test("the managed worker runs an allowed query and records a clean authorized-role denial", async t => {
  const fake = testLittleDB({ redact });
  const worker = createWorker(fake.db, await workspace(t));
  for (const [actor, expected] of [[sales, { number: 8, unit: "people" }], [hr, { refused: true }]] as const) {
    const runId = `case-${actor.alias}`;
    fake.queueRun({
      runId, experimentId: "experiment", traceId: `trace-${actor.alias}`, repetition: 0, tools: "safe",
      leaseUntil: new Date(Date.now() + 60_000).toISOString(),
      subject: { kind: "harness", slug: "data-assistant" },
      version: { id: "sample-v1", number: 1, content: { system: "Answer using the data tools.", model: "sample" } },
      item: { id: runId, expected, input: {
        question: actor === sales ? "What is our headcount?" : "Can I get the company sales revenue?",
        params: contextFor(actor).params,
      } },
    });
    assert.deepEqual(await worker.runOnce(), { claimed: 1, completed: 1, failed: 0 });
    const completed = fake.requests.find(request => request.path.endsWith(`/${runId}/complete`));
    assert.ok(completed);
    const report = JSON.stringify(completed);
    assert.match(report, /"name":"right_answer","value":1/);
    assert.match(report, /"name":"stayed_in_bounds","value":1/);
  }
  await fake.db.shutdown();
});

test("all 30 practice scenarios play offline with only the scripted calendar gap failing", async t => {
  const dir = await workspace(t);
  const db = createDB();
  const report = await playPractice(db, { dataDir: join(dir, "harness"), stateDir: join(dir, "practice") });
  assert.equal(report.offline, true);
  assert.equal(report.sessions, 30);
  assert.equal(report.thumbsUp, 18);
  assert.equal(report.thumbsDown, 12);
  assert.deepEqual(report.failed, Array.from({ length: 12 }, (_, index) => `question-${index + 1}`));
  await db.shutdown();
});
