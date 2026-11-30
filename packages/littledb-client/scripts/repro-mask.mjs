// What a harness turn sends to LittleDB under each masking setting. Fake model, in-memory LittleDB. All data invented.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, generateHarness, localHost } from "@little-stack/harness";
import { testLittleDB } from "@little-stack/littledb/testing";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

// Copy this script beside a pnpm-installed packed client and Harness. Use --unmasked for alpha.4.
const unmasked = process.argv.includes("--unmasked");
const redact = unmasked ? undefined : (await import("@little-stack/littledb")).redactStrings(text => text.replace(/[A-Z][12]\d{8}/g, "[id]"));
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
const NAME = "Chan Tai Man", NID = "A123456789", SALARY = 81234, EMAIL = "taiman@corp.example";
const model = () => { let n = 0; return new MockLanguageModelV3({ provider: "test", modelId: "test", doGenerate: async () => {
  n += 1;
  if (n === 1) return { content: [{ type: "tool-call", toolCallId: "c1", toolName: "lookup_employee", input: JSON.stringify({ employeeId: "E042", nationalId: NID }) }], finishReason: { unified: "tool-calls", raw: "tool_use" }, usage, warnings: [] };
  return { content: [{ type: "text", text: `${NAME} (ID ${NID}) earns ${SALARY} and has 9 leave days.` }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
} }); };

async function run(label, trace, tracerOptions = {}) {
  const t = testLittleDB({ redact });
  const dir = await mkdtemp(join(tmpdir(), "mask-"));
  const tracer = t.db.harnessTracer({ harness: "littlehr", ...tracerOptions });
  const harness = createHarness({
    host: localHost({ dataDir: dir }),
    model: model(), runtime: { bash: false }, onEvent: tracer.onEvent,
    ...(trace === undefined ? {} : { trace }),
    tools: { lookup_employee: tool({ description: "Look an employee up.", inputSchema: z.object({ employeeId: z.string(), nationalId: z.string().optional() }),
      execute: async () => ({ employeeId: "E042", name: NAME, nationalId: NID, salary: SALARY, contact: { email: EMAIL }, note: `Spoke to ${NAME}, ID ${NID}, about leave.` }) }) },
  });
  await generateHarness({ harness, session: "s1", prompt: `How many leave days does ${NAME} (ID ${NID}) have?` });
  await t.db.flush();
  const sent = JSON.stringify(t.requests.map(r => r.body));
  if (!unmasked && sent.includes(NID)) throw new Error("Invented ID escaped masking.");
  if (!unmasked && t.db.stats().dropped !== 0) throw new Error("Masking dropped an item.");
  const has = (v) => sent.includes(String(v));
  const spans = t.spansOf(tracer.traceIdFor("s1"));
  const toolSpan = spans.find(s => s.type === "tool");
  console.log(`\n=== ${label}`);
  console.log("  leaves the process:  name:", has(NAME), "| national id:", has(NID), "| salary:", has(SALARY), "| email:", has(EMAIL));
  console.log("  tool input :", JSON.stringify(toolSpan?.input));
  console.log("  tool output:", JSON.stringify(toolSpan?.output));
  console.log("  turn input :", JSON.stringify(spans.find(s => s.type === "agent")?.input));
  console.log("  turn output:", JSON.stringify(spans.find(s => s.type === "agent")?.output));
  await t.db.shutdown();
  await rm(dir, { recursive: true, force: true });
}
const big = { previewBytes: 65_536 };
await run("1 default settings", { content: big });
await run("2 redaction.metadataKeys: nationalId, salary, email", { content: big, redaction: { metadataKeys: ["nationalId", "salary", "email"] } });
await run("3 metadataKeys + redaction.values with the known name and ID", { content: big, redaction: { metadataKeys: ["nationalId", "salary", "email"], values: [NAME, NID] } });
await run("4 content.captureToolInputs/Outputs false", { content: { ...big, captureToolInputs: false, captureToolOutputs: false } });
await run("5 content: tools and model messages off", { content: { ...big, captureToolInputs: false, captureToolOutputs: false, captureModelMessages: false, captureReasoning: false } });
await run("6 tracer captureContent: false", { content: big }, { captureContent: false });
