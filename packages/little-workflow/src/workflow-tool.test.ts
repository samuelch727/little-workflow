import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asSchema, jsonSchema, tool } from "ai";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { InMemoryFs } from "just-bash";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import type { HarnessWorkflowRunContext } from "@little-stack/harness";
import { defineWorkflow } from "./authoring.js";
import { littleWorkflowDynamicWorkflowFactory } from "./dynamic-workflow-factory.js";
import { validateAlphaJsonSchema } from "./lwir.js";
import { normalizeSchema } from "./schema.js";
import { workflowSchema, workflowTool } from "./workflow-tool.js";
import { virtualWorld } from "./world.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const orders = (execute = vi.fn(async (input: unknown): Promise<unknown> => input)) => ({
  execute,
  tool: tool({
    description: "Find orders.",
    inputSchema: z.object({
      from: z.iso.date(),
      kind: z.enum(["sale", "purchase"]).default("sale"),
      code: z.string().regex(/^[A-Z]+$/u).optional(),
      amount: z.number().positive().optional(),
    }),
    execute,
  }),
});

const findings = (schema: unknown) => validateAlphaJsonSchema(normalizeSchema(schema));

it("reads the JSON Schema that Zod makes for a tool", () => {
  expect(findings(asSchema(z.object({ v: z.string() })))).toEqual([]);
});

it("gives a workflow only the keywords it supports, and names the rest", () => {
  const copy = workflowTool(orders().tool);
  expect(findings(copy.inputSchema)).toEqual([]);
  const schema = normalizeSchema(copy.inputSchema) as { properties: Record<string, { description?: string }>; required: string[] };
  expect(schema.required).toEqual(["from"]);
  expect(schema.properties.from?.description).toContain('format: "date"');
  expect(schema.properties.kind).toEqual({ type: "string", enum: ["sale", "purchase"], description: '(default: "sale")' });
  expect(schema.properties.code?.description).toContain('pattern: "^[A-Z]+$"');
  expect(schema.properties.amount?.description).toContain("exclusiveMinimum: 0");
});

it("keeps a schema that a workflow can use as it is", () => {
  const inputSchema = jsonSchema({ type: "object", additionalProperties: true });
  expect(workflowTool(tool({ inputSchema, execute: async () => null })).inputSchema).toBe(inputSchema);
});

it("takes a schema that the agent's model wrote for its workflow", () => {
  expect(workflowSchema({ type: "object", properties: { from: { type: "string", format: "date" }, percent: { type: "number", default: 25 } } })).toEqual({
    type: "object",
    properties: { from: { type: "string", description: '(format: "date")' }, percent: { type: "number", description: "(default: 25)" } },
  });
  const plain = { type: "object", additionalProperties: true };
  expect(workflowSchema(plain)).toBe(plain);
  expect(workflowSchema(true)).toBe(true);
  expect(() => workflowSchema({ type: "object", properties: { v: { type: "nothing" } } })).toThrow(/properties\/v\/type/u);
});

it("lets the tool check a shape that no workflow can express", async () => {
  const either = tool({
    inputSchema: z.union([z.object({ id: z.string() }), z.object({ email: z.email() })]),
    execute: async (input) => input,
  });
  const copy = workflowTool(either);
  expect(findings(copy.inputSchema)).toEqual([]);
  await expect(copy.execute?.({ id: "a" }, {})).resolves.toEqual({ id: "a" });
  await expect(copy.execute?.({ email: "nobody" }, {})).rejects.toThrow(/email/iu);
});

async function run(input: unknown, execute?: ReturnType<typeof orders>["execute"]) {
  const dataDir = await mkdtemp(join(tmpdir(), "workflow-tool-"));
  dirs.push(dataDir);
  const find = orders(execute);
  const compiled = littleWorkflowDynamicWorkflowFactory().compile({
    purpose: "orders",
    plan: {
      steps: [{ id: "call", uses: "tool.call", tool: "find_orders", with: { from: "{{ input.from }}" }, output: { mode: "json", schema: true } }],
      output: { from: "call" },
    },
    input,
    outputSchema: true,
    allowed: { tools: ["find_orders"], models: ["default"], bash: false },
    limits: { maxSteps: 8 },
  });
  if (!compiled.ok) throw new Error(compiled.message);
  const result = await compiled.workflow.runForHarness(input, {
    protocolVersion: 1,
    workflowId: "adhoc",
    workflowHandle: "adhoc",
    definitionIdentity: "sha256:test",
    toolCallId: "call_1",
    disposition: "await",
    parentSessionId: "s",
    parentTurnId: "t",
    originTurnId: "t",
    reservedRunId: "run_adhoc_1",
    persistence: { dataDir },
    inheritance: {},
    capabilities: { tools: { find_orders: find.tool }, mcpTools: {}, bash: {}, code: {}, workflows: {}, skills: {}, mounts: [], permissions: { approvalPolicy: "reject_ask" } } as never,
    observation: { recordProgress: async () => {} },
  } satisfies HarnessWorkflowRunContext);
  return { result, execute: find.execute };
}

it("fills in a tool's defaults in a run", async () => {
  const { result, execute } = await run({ from: "2026-12-21" });
  expect(result).toMatchObject({ status: "completed", output: { from: "2026-12-21", kind: "sale" } });
  expect(execute).toHaveBeenCalledTimes(1);
});

it("lets a workflow written as code use the agent's own tools", async () => {
  const world = virtualWorld({ fs: new InMemoryFs() });
  const find = orders();
  const workflow = defineWorkflow({
    id: "friday_check",
    input: { type: "object", properties: { from: { type: "string" } }, required: ["from"] },
    tools: { find_orders: find.tool },
    plan: { steps: [{ id: "waiting", uses: "tool.call", with: { tool: "find_orders", args: { from: "{{ input.from }}" } }, output: { mode: "json", schema: true } }] },
  });
  await expect(workflow.run({ from: "2026-12-21" }, { world })).resolves.toMatchObject({ status: "completed", output: { from: "2026-12-21", kind: "sale" } });
  await expect(workflow.run({ from: "last Monday" }, { world })).rejects.toThrow(/Invalid ISO date/u);
  expect(find.execute).toHaveBeenCalledTimes(1);
});

it("never calls a tool with an input that its own schema refuses", async () => {
  const { result, execute } = await run({ from: "last Monday" });
  expect(result.status).toBe("failed");
  expect(execute).not.toHaveBeenCalled();
});

it("gets from a tool what the model would read", async () => {
  const found = Object.defineProperty({ at: new Date(0), none: undefined }, "default", { value: "hidden" });
  const { result } = await run({ from: "2026-12-21" }, vi.fn(async () => found));
  expect(result).toMatchObject({ status: "completed", output: { at: "1970-01-01T00:00:00.000Z" } });
});

/** Runs a made workflow whose plan asks its tool, then writes with a model that gives these answers. */
async function runMade(answers: string[], outputSchema: Record<string, unknown>) {
  const dataDir = await mkdtemp(join(tmpdir(), "made-workflow-"));
  dirs.push(dataDir);
  const calls: { system: string; providerOptions?: unknown; schema?: unknown }[] = [];
  const reply = (text: string) => ({
    stream: convertArrayToReadableStream([
      { type: "stream-start" as const, warnings: [] },
      { type: "text-start" as const, id: "0" },
      ...(text === "" ? [] : [{ type: "text-delta" as const, id: "0", delta: text }]),
      { type: "text-end" as const, id: "0" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: "stop" }, usage },
    ]),
  });
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt, providerOptions, responseFormat }) => {
      const system = prompt.flatMap((message) => message.role === "system" ? [message.content] : []).join("\n");
      const example = system.indexOf("\n{", system.indexOf("Return ONLY the LWIR JSON"));
      // The planner's prompt has a plan that asks the first tool and then writes.
      if (system.includes("Return ONLY the LWIR JSON")) return reply(system.slice(example, system.indexOf("\n}", example) + 2));
      calls.push({ system, providerOptions, schema: responseFormat?.type === "json" ? responseFormat.schema : undefined });
      return reply(answers[calls.length - 1]!);
    },
  });
  const built = littleWorkflowDynamicWorkflowFactory().define!(
    { id: "weekly.report", description: "Reports.", policy: "Ask find_orders first.", inputSchema: { type: "object", properties: { from: { type: "string" } }, required: ["from"] }, outputSchema, tools: ["find_orders"] },
    { tools: { find_orders: tool({ inputSchema: z.object({ from: z.string() }), execute: async () => ({ sold: 3 }) }) }, models: { default: model }, planner: model },
  );
  if (!built.ok) throw new Error(built.message);
  const result = await built.workflow.runForHarness({ from: "2026-12-21" }, {
    protocolVersion: 1, workflowId: "weekly.report", workflowHandle: "weekly_report", definitionIdentity: "sha256:test", toolCallId: "call_1",
    disposition: "await", parentSessionId: "s", parentTurnId: "t", originTurnId: "t", reservedRunId: "run_weekly_report_1", persistence: { dataDir }, inheritance: {},
    capabilities: { tools: {}, mcpTools: {}, bash: {}, code: {}, workflows: {}, skills: {}, mounts: [], permissions: { approvalPolicy: "reject_ask" } },
    observation: { recordProgress: async () => {} },
  });
  return { result, calls };
}

const report = { type: "object", properties: { sold: { type: "number" }, rows: { type: "array", items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } } }, required: ["sold", "rows"] };

it("asks OpenAI for a strict output when the schema allows it, and else for one that is not", async () => {
  const closed = await runMade(['{"sold":3,"rows":[]}'], report);
  expect(closed.result).toMatchObject({ status: "completed", output: { sold: 3 } });
  expect(closed.calls[0]!.providerOptions).toBeUndefined();
  expect(closed.calls[0]!.schema).toMatchObject({ additionalProperties: false, properties: { rows: { items: { additionalProperties: false } } } });

  const optional = await runMade(['{"sold":3}'], { ...report, required: ["sold"] });
  expect(optional.result.status).toBe("completed");
  expect(optional.calls[0]!.providerOptions).toEqual({ openai: { strictJsonSchema: false } });
});

it("goes on when a model gives the same wrong output twice", async () => {
  const { result, calls } = await runMade(["{}", "", "", '{"sold":3,"rows":[]}'], report);
  expect(result).toMatchObject({ status: "completed", output: { sold: 3 } });
  expect(calls).toHaveLength(4);
});

it("tells a model step that the tools in the policy were already called", async () => {
  const { calls } = await runMade(['{"sold":3,"rows":[]}'], report);
  expect(calls[0]!.system).toMatch(/Ask find_orders first\.\n\nYou do one step of a workflow\. Its earlier steps called/u);
});
