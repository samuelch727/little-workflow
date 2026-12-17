import { MockLanguageModelV3 } from "ai/test";
import { InMemoryFs } from "just-bash";
import { expect, test, vi } from "vitest";
import { compileWorkflow } from "./compiler.js";
import {
  createToolRegistry, defineWorkflow, model, runWorkflow, virtualWorld, workflowFromContent,
  type KeptWorkflowPlan, type LwirStep, type WorkflowContent,
} from "./entries/workerd.js";

const fixtureShape = `sha256:${"a".repeat(64)}` as const;
const output = { type: "object" } as const;
const modelId = "fixture/default";
const goal = "Record one synthetic input.";
const instructions = "Use only the supplied fixture.";
const steps = [
  { id: "copy", uses: "tool.call", with: { tool: "copy" }, input: "{{ input }}", output: { mode: "object", schema: output } },
  { id: "finish", uses: "tool.call", with: { tool: "finish" }, needs: ["copy"], input: "{{ steps.copy.output }}", output: { mode: "object", schema: output } },
] as const satisfies readonly LwirStep[];

async function fixture(
  input: WorkflowContent["input"] = {},
  planningInput: KeptWorkflowPlan["planningInput"] = { sample: "planning" },
  planSteps: readonly LwirStep[] = steps,
) {
  const copy = vi.fn(async (value: unknown) => ({ value }));
  const finish = vi.fn(async (value: unknown) => value);
  const tools = createToolRegistry({ copy: { execute: copy }, finish: { execute: finish } });
  const planner = { run: vi.fn(async (): Promise<never> => { throw new Error("A kept run must not invoke this planner."); }) };
  const definition = {
    id: "kept-fixture", description: goal, policy: instructions, input, output,
    models: [model(modelId, { id: "default" })],
    tools,
  };
  const compiled = await compileWorkflow(defineWorkflow({ ...definition, plan: { steps: planSteps } }), {
    input: planningInput, tools,
  });
  const workflow = defineWorkflow({ ...definition, planner: { model: modelId, harness: planner } });
  const plan = keptPlan(compiled, planningInput);
  return { workflow, plan, copy, finish, planner, tools, input };
}

function keptPlan(
  compiled: Awaited<ReturnType<typeof compileWorkflow>>,
  planningInput: KeptWorkflowPlan["planningInput"],
): KeptWorkflowPlan {
  return JSON.parse(JSON.stringify({
    format: 1,
    lwir: compiled.workflowVersion.lwir,
    hash: compiled.workflowVersion.lwirHash,
    lock: compiled.lock,
    planningInput,
    inputShape: fixtureShape,
    outputShape: fixtureShape,
  }));
}

test("a kept plan accepts different valid input structures and never invokes the planner", async () => {
  const { workflow, plan, planner, copy } = await fixture();
  const observeWorkflowDefinition = vi.fn();
  const world = Object.assign(virtualWorld({ fs: new InMemoryFs() }), { observeWorkflowDefinition });

  const a = await runWorkflow(workflow, { actual: 1 }, { world, plan });
  const b = await workflow.run(["fixture"], { world, plan });
  const c = await workflow.run(null, { world, plan });

  expect(a.output).toEqual({ value: { actual: 1 } });
  expect(b.output).toEqual({ value: ["fixture"] });
  expect(c.output).toEqual({ value: null });
  expect(a.plan).toMatchObject({ kind: "kept", plannerCalled: false });
  expect(a.workflowVersionId).toBe(plan.lock.workflowVersionId);
  expect(b.workflowVersionId).toBe(a.workflowVersionId);
  expect(a.events.find(event => event.type === "RunStarted")?.payload.input).toEqual({ actual: 1 });
  expect(a.events.some(event => event.type === "PlannerStarted")).toBe(false);
  expect(planner.run).not.toHaveBeenCalled();
  expect(copy).toHaveBeenCalledTimes(3);
  const declaration = expect.objectContaining({ id: workflow.id, inputSchema: workflow.inputSchema, output: workflow.output });
  expect(observeWorkflowDefinition.mock.calls).toEqual([[a.runId, declaration], [b.runId, declaration], [c.runId, declaration]]);
});

test("resume and terminal replay check the actual input kept for the run ID", async () => {
  const { workflow, plan, copy, finish } = await fixture();
  const fs = new InMemoryFs();
  const world = virtualWorld({ fs });
  const runId = "run_kept_pause_fixture";
  const result = await workflow.run({ actual: 1 }, {
    world, runId, plan, beforeStep: ({ stepPath }) => stepPath === "finish" ? "pause" : "continue",
  });
  expect(result.status).toBe("paused");
  const reopened = virtualWorld({ fs });
  await expect(workflow.run({ actual: 2 }, { world: reopened, runId, plan })).rejects.toThrow("Run input mismatch");
  expect(finish).not.toHaveBeenCalled();

  const resumed = await workflow.run({ actual: 1 }, { world: reopened, runId });
  expect(resumed.plan).toMatchObject({ kind: "kept", plannerCalled: false });
  expect(resumed.output).toEqual({ value: { actual: 1 } });
  await expect(workflow.run({ actual: 2 }, { world: reopened, runId, plan })).rejects.toThrow("Run input mismatch");
  const replayed = await workflow.run({ actual: 1 }, { world: reopened, runId, plan });
  expect(replayed.output).toEqual(resumed.output);
  expect(copy).toHaveBeenCalledTimes(1);
  expect(finish).toHaveBeenCalledTimes(1);
});

test("rejects plan and lock tampering, invalid run input, and changed tools before invoking them", async () => {
  const input = { type: "object", properties: { required: { type: "string" } }, required: ["required"] } as const;
  const { workflow, plan, copy } = await fixture(input, { required: "planning" });
  const world = virtualWorld({ fs: new InMemoryFs() });
  const actual = { required: "actual" };
  const run = (kept: KeptWorkflowPlan) => workflow.run(actual, { world, plan: kept });

  await expect(run({ ...plan, hash: fixtureShape })).rejects.toThrow("LWIR hash mismatch");
  await expect(run({ ...plan, planningInput: { required: "changed" } })).rejects.toThrow("planning input");
  await expect(run({ ...plan, lock: { ...plan.lock, capabilityManifestHash: fixtureShape } })).rejects.toThrow("lock mismatch");
  await expect(workflow.run({}, { world, plan })).rejects.toThrow("required");
  await expect(workflow.run(actual, {
    world, plan, tools: createToolRegistry({
      copy: { execute: copy },
      finish: { description: "different capability", execute: vi.fn() },
    }),
  })).rejects.toThrow("does not match WorkflowVersion lock");
  expect(copy).not.toHaveBeenCalled();
});

test("workflowFromContent binds local implementations and uses the content plan automatically", async () => {
  const { plan, tools, input } = await fixture();
  const content: WorkflowContent = {
    goal, instructions, input, output, plan,
    models: { default: modelId, planner: "fixture/planning" },
    tools: [{ kind: "workflow", slug: "fixture" }],
    limits: { maxSteps: 3, maxUsd: 0 },
    layout: { output: { "": ["value"] } },
  };
  const resolveModel = vi.fn((id: string) => id);
  const workflow = workflowFromContent(content, { resolveModel, tools });
  const result = await runWorkflow(workflow, ["actual"], { world: virtualWorld({ fs: new InMemoryFs() }) });

  expect(workflow.content).toBe(content);
  expect(workflow.id).toBe("kept-fixture");
  expect(workflow.description).toBe(goal);
  expect(workflow).toMatchObject({ policy: instructions });
  expect(resolveModel.mock.calls).toEqual([[modelId, "default"], ["fixture/planning", "planner"]]);
  expect(result.plan).toMatchObject({ kind: "kept", plannerCalled: false });
  expect(result.output).toEqual({ value: ["actual"] });
});

test("a supplied legacy plan cannot read an unpromised field", async () => {
  const { workflow, plan, copy, planner } = await fixture(true, { sample: "planning" }, [
    { ...steps[0], input: "{{ input.sample }}" }, steps[1],
  ]);
  await expect(workflow.run({ sample: "actual" }, {
    world: virtualWorld({ fs: new InMemoryFs() }), plan,
  })).rejects.toThrow(/copy.*sample/i);
  expect(copy).not.toHaveBeenCalled();
  expect(planner.run).not.toHaveBeenCalled();
});

test("workflowFromContent retains the compiled model slot metadata", async () => {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const writer = new MockLanguageModelV3({
    provider: "synthetic",
    modelId: "writer",
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          controller.enqueue({ type: "text-start", id: "text" });
          controller.enqueue({ type: "text-delta", id: "text", delta: "fixture" });
          controller.enqueue({ type: "text-end", id: "text" });
          controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
          controller.close();
        },
      }),
    }),
  });
  const draft = defineWorkflow({
    id: "kept-model-fixture",
    description: goal,
    input: {},
    output: { type: "string" },
    models: [model(writer, { id: "writer", description: "Synthetic writer." })],
    plan: { steps: [{ id: "write", uses: "ai.generate", with: { model: "writer" }, output: { mode: "text" } }] },
  });
  const compiled = await compileWorkflow(draft, { input: null });
  const plan = keptPlan(compiled, null);
  const content: WorkflowContent = {
    goal, input: {}, output: { type: "string" }, plan,
    models: { default: "synthetic/writer" },
    tools: [],
    limits: { maxSteps: 1, maxUsd: 0 },
  };
  const resolveModel = vi.fn(() => writer);
  const workflow = workflowFromContent(content, { resolveModel });
  const result = await workflow.run("a different input", { world: virtualWorld({ fs: new InMemoryFs() }) });

  expect(result.output).toBe("fixture");
  expect(result.plan).toMatchObject({ kind: "kept", plannerCalled: false });
  expect(resolveModel).toHaveBeenCalledWith("synthetic/writer", "writer");
  expect(writer.doStreamCalls).toHaveLength(1);
});
