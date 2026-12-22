import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateHarness } from "@little-stack/harness";
import { createDemoDesk } from "../world/demo.ts";
import { littleDBFromEnv } from "@little-stack/littledb";
import { testLittleDB } from "@little-stack/littledb/testing";
import { readScenarios, runPractice } from "@little-stack/littledb/practice";
import { offlinePracticeSender } from "../practice/offline.ts";

test("30 scripted sessions produce a keyless practice summary", async () => {
  const scenarios = await readScenarios(new URL("../practice/scenarios.jsonl", import.meta.url));
  const stateDir = await mkdtemp(join(tmpdir(), "pebble-practice-"));
  try {
    const db = littleDBFromEnv({}, {});
    const report = await runPractice({ db, scenarios, send: offlinePracticeSender(), stateDir });
    assert(report.offline);
    assert.equal(report.sessions, 30);
    assert.equal(report.turns, 30);
    assert.equal(report.thumbsUp, 18);
    assert.equal(report.thumbsDown, 12);
    assert.deepEqual(report.failed, scenarios.slice(0, 12).map(row => row.id));
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test("a synthetic feedback receipt reaches only the in-memory LittleDB", async () => {
  const service = testLittleDB();
  const tracer = service.db.harnessTracer({ harness: "desk", userId: "demo-ada" });
  const turn = await generateHarness({
    harness: createDemoDesk(), session: "pebble-test-chat", prompt: "Look up PB-3001.",
    extraBody: { params: { customerId: "demo-ada" } }, onEvent: tracer.onEvent,
  });
  assert.equal(turn.status, "completed");
  await tracer.flush();
  const receipt = await service.db.feedback({ sessionId: "pebble-test-chat", thumbs: "down", userId: "demo-ada" });
  assert(receipt);
  assert(service.requests.some(request => request.method === "POST" && request.path.endsWith("/feedback")));
});
