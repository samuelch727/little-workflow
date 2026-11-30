import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, generateHarness, localHost } from "@little-stack/harness";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { redactStrings } from "./redact.js";
import { testLittleDB } from "./testing.js";
import type { WorldEventLike } from "./workflow/tracing-world.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const name = "Chan Tai Man", id = "A123456789", salary = 81234, email = "taiman@corp.example";
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
const big = { previewBytes: 65_536 };
const settings = [
  { label: "defaults", trace: { content: big } },
  { label: "metadataKeys", trace: { content: big, redaction: { metadataKeys: ["nationalId", "salary", "email"] } } },
  { label: "metadataKeys and values", trace: { content: big, redaction: { metadataKeys: ["nationalId", "salary", "email"], values: [name, id] } } },
  { label: "tools off", trace: { content: { ...big, captureToolInputs: false, captureToolOutputs: false } } },
  { label: "tools and model messages off", trace: { content: { ...big, captureToolInputs: false, captureToolOutputs: false, captureModelMessages: false, captureReasoning: false } } },
  { label: "tracer content off", trace: { content: big }, captureContent: false },
  { label: "trigger fields masked in Harness", trace: { content: big, redaction: { metadataKeys: ["triggerFrom", "triggerLabel"] } } },
];
it.each(settings)("masks the invented-ID repro through $label", async setting => {
  const onError = vi.fn();
  const t = testLittleDB({ redact: redactStrings(text => text.replace(/[A-Z][12]\d{8}/g, "[id]")), onError });
  const tracer = t.db.harnessTracer({ harness: "synthetic-hr", ...(setting.captureContent === undefined ? {} : { captureContent: setting.captureContent }) });
  let calls = 0;
  const model = new MockLanguageModelV3({ doGenerate: async () => {
    calls++;
    return calls === 1 ? { content: [{ type: "tool-call", toolCallId: "c1", toolName: "lookup_employee", input: JSON.stringify({ employeeId: "E042", nationalId: id }) }], finishReason: { unified: "tool-calls", raw: "tool_use" }, usage, warnings: [] }
      : { content: [{ type: "text", text: `${name} (ID ${id}) earns ${salary} and has 9 leave days.` }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
  } });
  const dir = await mkdtemp(join(tmpdir(), "t2-harness-")); dirs.push(dir);
  const harness = createHarness({ host: localHost({ dataDir: dir }), model, runtime: { bash: false }, onEvent: tracer.onEvent, trace: setting.trace,
    tools: { lookup_employee: tool({ description: "Look an invented employee up.", inputSchema: z.object({ employeeId: z.string(), nationalId: z.string().optional() }), execute: async () => ({ employeeId: "E042", name, nationalId: id, salary, contact: { email }, note: `Spoke to ${name}, ID ${id}, about leave.` }) }) },
  });
  await generateHarness({ harness, session: "s1", prompt: `How many leave days does ${name} (ID ${id}) have?` });
  await t.db.shutdown();
  expect(t.requests.some(request => request.path.endsWith("/ingest"))).toBe(true);
  expect(t.traces.size).toBe(1); expect(t.spansOf(tracer.traceIdFor("s1")!).length).toBeGreaterThan(0);
  expect(JSON.stringify(t.requests)).not.toContain(id); expect(JSON.stringify([...t.traces.values()])).not.toContain(id);
  expect(onError).not.toHaveBeenCalled(); expect(t.db.stats().dropped).toBe(0);
});

it("masks tracingWorld traces/spans and worker traces alongside completion", async () => {
  const onError = vi.fn(); const t = testLittleDB({ redact: redactStrings(text => text.replaceAll(id, "[id]")), onError });
  const inner = { appendEvent: async (runId: string, event: { type: string; payload: Readonly<Record<string, unknown>> }): Promise<WorldEventLike> => ({ runId, ...event, recordedAt: "2026-11-16T00:00:00.000Z" }) };
  const world = t.db.tracingWorld(inner, { workflow: "synthetic", metadata: { note: id } });
  await world.appendEvent("workflow-run", { type: "RunStarted", payload: { input: { note: id } } });
  await world.appendEvent("workflow-run", { type: "RunCompleted", payload: { output: { note: id } } });
  t.queueRun({ runId: "eval", traceId: "eval-trace", experimentId: "experiment", repetition: 0, attempt: 1, leaseUntil: "2026-11-16T00:10:00.000Z", subject: null, version: null, item: null });
  expect(await t.db.evalWorker({ subjects: ["workflow:synthetic"], workerId: "worker", run: async run => {
    const traced = t.db.tracingWorld(inner, { workflow: "synthetic", traceId: run.traceId });
    await traced.appendEvent("eval-inner", { type: "RunStarted", payload: { input: id } });
    await traced.appendEvent("eval-inner", { type: "RunCompleted", payload: { output: id } });
    t.db.score({ traceId: run.traceId, name: "quality", value: 1, comment: id });
    return { output: id, scores: [{ name: "quality", value: 1, comment: id }] };
  } }).runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
  await t.db.shutdown();
  expect(t.requests.some(request => request.path.endsWith("/complete"))).toBe(true);
  expect(t.traces.size).toBe(2); expect(t.spansOf("eval-trace").length).toBeGreaterThan(0);
  expect(JSON.stringify(t.requests)).not.toContain(id); expect(onError).not.toHaveBeenCalled();
});
