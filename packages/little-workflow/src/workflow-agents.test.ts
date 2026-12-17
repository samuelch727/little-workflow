import type { AgentRunner, AgentRunnerIO, NamedAgent, ResolvedAgentRun } from "@little-stack/harness";
import { MockLanguageModelV4 } from "ai/test";
import { InMemoryFs } from "just-bash";
import { expect, test, vi } from "vitest";
import { defineWorkflow, model, output, runWorkflow, virtualWorld } from "./index.js";
import { inlineToolRegistryFor } from "./authoring.js";
import { canonicalJson, sha256Digest } from "./canonical.js";
import { buildPlanningContext, compileWorkflow, toOrchestrationRequest } from "./compiler.js";
import { inferStepNeeds, validateLwir, type AgentRunStep, type LwirWorkflow } from "./lwir.js";
import type { Harness } from "./harness/types.js";
import type { PermissionAction, PermissionRule } from "./permission.js";
import { executeWorkflowVersion } from "./runtime.js";
import { registerStoredWorkflowVersion } from "./workflow-version-store.js";
import type { WorkflowAgentRunner } from "./workflow-agents.js";

const sorter: NamedAgent = {
  name: "sorter",
  instructions: "Sort the paint swatches. Keep {{ steps.example.output }} as a literal label.",
  model: "fast",
  effort: "low",
  output: { mode: "json", schema: true },
};
const paintModel = new MockLanguageModelV4({ provider: "local", modelId: "paint-sorter" });
const reply = { status: "ok", output: { color: "blue" }, text: "blue", repairAttempts: 0 } as const;
const step = {
  id: "sort",
  uses: "agent.run",
  with: { agent: sorter.name },
  input: { swatches: "{{ input.swatches }}", note: "Keep order" },
} satisfies AgentRunStep;

function host(run: AgentRunner["run"], overrides?: Partial<AgentRunnerIO>): WorkflowAgentRunner {
  return {
    runner: { identity: "offline-paint-sorter", run },
    bind: (_request, { signal }) => ({
      model: paintModel,
      signal,
      assertCurrent: async () => {},
      callTool: async () => ({ status: "ok", value: "blue" }),
      ...overrides,
    }),
  };
}

function document(agentStep: AgentRunStep): LwirWorkflow {
  return {
    apiVersion: "littleworkflow.dev/v0.1",
    kind: "Workflow",
    metadata: { name: "paint-swatches" },
    input: { schema: true },
    output: { schema: true },
    permissions: { models: ["fast"], agents: ["sorter"] },
    steps: [agentStep],
  };
}

test("admits literal agent config and validates effective wire fields", () => {
  const inline = { ...step, with: { agent: { instructions: sorter.instructions }, model: "fast" }, output: {
    mode: "json", schema: false, name: "swatches",
  } } as const;
  expect(validateLwir(document(inline))).toEqual({ valid: true, findings: [] });
  expect(inferStepNeeds(document(inline))).toEqual(document(inline));
  const invalid: ReadonlyArray<[unknown, string]> = [
    [{ ...step, with: { agent: "unknown" } }, "agent.disallowed"],
    [{ ...step, with: { agent: { instructions: "Sort" } } }, "model.missing"],
    [{ ...inline, with: { ...inline.with, model: "{{ input.slot }}" } }, "model.disallowed"],
    [{ ...inline, with: { ...inline.with, budget: 2 } }, "agent.unknown_field"],
    [{ ...inline, with: { ...inline.with, effort: { custom: "?" } } }, "effort.invalid"],
    [{ ...inline, with: { ...inline.with, agent: { instructions: "Sort", spawns: ["sorter"] } } }, "agent.invalid_spawns"],
    [{ ...inline, with: { ...inline.with, agent: { instructions: "Sort", tools: ["labels"] } } }, "tool.disallowed"],
    [{ ...step, output: { mode: "text", schema: true } }, "agent.unknown_field"],
    [{ ...step, output: { mode: "choice", values: ["blue", "blue"] } }, "output.invalid_values"],
    [{ ...step, onFailure: { repair: { mode: "self", maxAttempts: 1 } } }, "agent.unsupported_field"],
    [{ ...step, input: "{{ steps.missing.output }}" }, "step.missing_dependency"],
  ];
  for (const [candidate, code] of invalid) {
    expect(validateLwir(document(candidate as AgentRunStep)).findings.map((finding) => finding.code))
      .toContain(code);
  }
});

test("pins named definitions and effective default role in the compiled capability lock", async () => {
  const workflow = defineWorkflow({
    id: "paint-swatches",
    models: [model(paintModel, { id: "fast" })],
    agents: [sorter],
    output: output.json(),
    plan: { steps: [step] },
    worker: { agentRunner: host(async () => reply) },
  });
  const compiled = await compileWorkflow(workflow, { input: { swatches: ["blue"] } });
  const version = compiled.workflowVersion;
  expect(version.lwir.permissions).toMatchObject({ agents: ["sorter"], models: ["fast"] });
  expect(version.lock.capabilityManifest.agents).toEqual([sorter]);
  expect(version.canonicalJson).toBe(canonicalJson(version.lwir));
  await expect(compileWorkflow({
    ...workflow,
    agents: [{ ...sorter, model: "absent" }],
  }, { input: { swatches: ["blue"] }, maxWorkflowRevisions: 1 })).rejects.toMatchObject({
    revisions: [expect.objectContaining({
      findings: [expect.objectContaining({ code: "binding.model_disallowed" })],
    })],
  });
  expect(() => defineWorkflow({ id: "duplicate", agents: [sorter, sorter], plan: { steps: [step] } }))
    .toThrow(/Duplicate workflow agent/);
});

test("runs a named agent through public Workflow, applies policy and journals only the JSON result", async () => {
  const run = vi.fn<AgentRunner["run"]>(async () => reply);
  const world = virtualWorld({ fs: new InMemoryFs() });
  const workflow = defineWorkflow({
    id: "paint-swatches",
    policy: "Use the printed names.",
    model: model(paintModel, { id: "fast" }),
    agents: [sorter],
    output: output.json(),
    plan: { steps: [step] },
    worker: { agentRunner: host(run) },
  });
  const input = { swatches: ["blue"] };
  const result = await runWorkflow(workflow, input, { world, runId: "run_paint" });
  expect(result.output).toEqual({ color: "blue" });
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0]).toMatchObject({
    kind: "run", agent: { name: "sorter" }, depth: 1,
    parent: { kind: "workflow", runId: "run_paint", stepPath: "sort" },
    callSite: { door: "workflow_step", call: "c0" },
    instructions: `Use the printed names.\n\n${sorter.instructions}`,
    model: { id: "local/paint-sorter", from: "role", role: "fast", selectedBy: "agent" },
    effort: { level: "low", from: "agent" },
    prompt: { swatches: ["blue"], note: "Keep order" },
    output: { mode: "json", schema: true },
    budgetUsd: null,
  });
  expect(result.events.find(({ type }) => type === "StepCompleted")?.payload.metadata).toMatchObject({
    uses: "agent.run", repairAttempts: 0, agentRunId: run.mock.calls[0]?.[0].runId,
  });
  expect((await workflow.run(input, { world, runId: "run_paint" })).output).toEqual(result.output);
  expect(run).toHaveBeenCalledOnce();
});

test("preserves inline overrides and false JSON schemas without auto-repair or retries", async () => {
  const run = vi.fn<AgentRunner["run"]>(async () => reply);
  const workflow = defineWorkflow({
    id: "invalid-paint-sample",
    model: model(paintModel, { id: "fast" }),
    output: output.json(),
    plan: { steps: [{
      ...step,
      with: { agent: { instructions: "Describe the sample.", output: { mode: "text" } },
        model: "fast", effort: { custom: "color-study" } },
      input: null,
      output: { mode: "json", schema: false, description: "Sample format" },
    }] },
    worker: { agentRunner: host(run) },
  });
  const world = virtualWorld({ fs: new InMemoryFs() });
  await expect(workflow.run({}, { world, runId: "run_false_schema", maxAttempts: 3 }))
    .rejects.toMatchObject({ causeCode: "step_schema_error" });
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0]).toMatchObject({
    agent: { inline: expect.stringMatching(/^sha256:/u) },
    model: { from: "call" }, effort: { level: { custom: "color-study" }, from: "call" },
    output: { mode: "json", schema: false, description: "Sample format" },
    prompt: null,
  });
  expect((await world.listEvents("run_false_schema")).some(({ type }) => type === "StepCompleted")).toBe(false);
  expect((await world.listEvents("run_false_schema")).some(({ type }) => type === "StepRepairAttempted")).toBe(false);
});

test("rechecks live tool grants at dispatch and withholds stale results", async () => {
  const ruleset: PermissionRule[] = [];
  const broker = vi.fn<AgentRunnerIO["callTool"]>(async () => ({ status: "ok", value: "blue" }));
  const run = vi.fn(async (_request: ResolvedAgentRun, io: AgentRunnerIO) => {
    expect(await io.callTool("notGranted", {})).toEqual({ status: "error", reason: "denied" });
    expect(await io.callTool("labels", {})).toEqual({ status: "ok", value: "blue" });
    ruleset.push({ action: "deny", tool: "labels" });
    await expect(io.callTool("labels", {})).rejects.toThrow(/current grant/);
    return reply;
  });
  const workflow = defineWorkflow({
    id: "revoked-paint",
    model: model(paintModel, { id: "fast" }),
    agents: [{ ...sorter, tools: ["labels"] }],
    tools: { labels: { description: "Read printed paint names." } },
    output: output.json(),
    plan: { steps: [step] },
    worker: { agentRunner: host(run, { callTool: broker }) },
  });
  const world = virtualWorld({ fs: new InMemoryFs() });
  await expect(workflow.run({ swatches: [] }, { world, runId: "run_revoked", permissions: { ruleset } }))
    .rejects.toMatchObject({ causeCode: "capability_drift" });
  expect(broker).toHaveBeenCalledExactlyOnceWith("labels", {});
  expect((await world.listEvents("run_revoked")).some(({ type }) => type === "StepCompleted")).toBe(false);
});

test("ai.generate forwards effort to the offline SDK model", async () => {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };
  const sdkModel = new MockLanguageModelV4({
    provider: "local",
    modelId: "paint-caption",
    async doStream() {
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "0" });
            controller.enqueue({ type: "text-delta", id: "0", delta: "blue" });
            controller.enqueue({ type: "text-end", id: "0" });
            controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage });
            controller.close();
          },
        }),
      };
    },
  });
  const workflow = defineWorkflow({
    id: "paint-caption",
    model: model(sdkModel, { id: "fast" }),
    output: output.text(),
    plan: { steps: [{
      id: "caption", uses: "ai.generate", with: { model: "fast", effort: "high" },
      input: "Blue paint", output: { mode: "text" },
    }] },
  });
  const world = virtualWorld({ fs: new InMemoryFs() });
  expect((await workflow.run({}, { world })).output).toBe("blue");
  expect(sdkModel.doStreamCalls).toHaveLength(1);
  expect(sdkModel.doStreamCalls[0]?.reasoning).toBe("high");
});

test("does not dispatch the model after its host binding is revoked", async () => {
  let allowed = true;
  const runner = vi.fn<AgentRunner["run"]>(async (_, io) => {
    allowed = false;
    await expect(io.model.doGenerate({ prompt: [] })).rejects.toThrow("agent.run error/unavailable");
    throw new Error("binding revoked");
  });
  const workflow = defineWorkflow({
    id: "revoked-paint-model",
    model: model(paintModel, { id: "fast" }),
    agents: [sorter],
    output: output.json(),
    plan: { steps: [step] },
    worker: { agentRunner: host(runner, {
      assertCurrent: async () => {
        if (!allowed) throw new Error("binding revoked");
      },
    }) },
  });
  const world = virtualWorld({ fs: new InMemoryFs() });
  await expect(workflow.run({ swatches: [] }, { world, runId: "run_revoked_model" }))
    .rejects.toThrow("agent.run error/unavailable");
  expect(runner).toHaveBeenCalledOnce();
  expect(paintModel.doGenerateCalls).toHaveLength(0);
  expect((await world.listEvents("run_revoked_model")).some(({ type }) => type === "StepCompleted")).toBe(false);
});

test("recovers an interrupted visit by its original occurrence ID without redispatch", async () => {
  const run = vi.fn<AgentRunner["run"]>(async () => reply);
  const binding = host(run);
  const slot = model(paintModel, { id: "fast" });
  const workflow = defineWorkflow({
    id: "recover-paint-swatches",
    model: slot,
    agents: [sorter],
    output: output.json(),
    plan: { steps: [step] },
    worker: { agentRunner: binding },
  });
  const input = { swatches: ["blue"] };
  const { workflowVersion } = await compileWorkflow(workflow, { input });
  const options = {
    workflowVersion, input, runId: "run_recover_paint",
    models: { fast: slot }, workflowAgents: [sorter],
  };
  const original = await executeWorkflowVersion({
    ...options, agentRunner: binding, world: virtualWorld({ fs: new InMemoryFs() }),
  });
  expect(original.status).toBe("completed");
  const started = original.events.findIndex(({ type }) => type === "StepAttemptStarted");
  expect(started).toBeGreaterThanOrEqual(0);

  async function interruptedWorld() {
    const world = virtualWorld({ fs: new InMemoryFs() });
    for (const { type, payload } of original.events.slice(0, started + 1)) {
      await world.appendEvent(options.runId, { type, payload });
    }
    return world;
  }

  const recover = vi.fn<NonNullable<WorkflowAgentRunner["recover"]>>(async (_run, authority) => {
    await authority.assertCurrent();
    expect(Object.keys(authority).sort()).toEqual(["assertCurrent", "signal"]);
    return reply;
  });
  const recovered = await executeWorkflowVersion({
    ...options, agentRunner: { ...binding, recover }, world: await interruptedWorld(),
  });
  expect(recovered.status).toBe("completed");
  expect(recovered.output).toEqual(reply.output);
  expect(recover.mock.calls[0]?.[0].runId).toBe(run.mock.calls[0]?.[0].runId);
  const unreconciled = await executeWorkflowVersion({
    ...options, agentRunner: binding, world: await interruptedWorld(),
  });
  expect(unreconciled).toMatchObject({ status: "failed", error: { message: expect.stringContaining("unreconciled") } });
  expect(run).toHaveBeenCalledOnce();
});

test("an unbound planner cannot see or draft agent.run", async () => {
  const input = { swatches: ["blue"] };
  const draft = vi.fn(async () => document(step));
  const workflow = defineWorkflow({
    id: "paint-swatches",
    model: model(paintModel, { id: "fast" }),
    agents: [sorter],
    output: output.json(),
    planner: {
      model: paintModel,
      harness: { harnessId: "offline-agent-planner", async run() { return { kind: "plan", lwir: await draft() }; } },
    },
    tools: { labels: { description: "Read printed paint names." } },
  });
  const tools = inlineToolRegistryFor(workflow);
  const request = toOrchestrationRequest(workflow, { input, tools });
  expect(request.capabilityManifest.stepTypes).not.toContain("agent.run");
  expect(request.capabilityManifest.agents).toBeUndefined();
  expect(buildPlanningContext(request)).not.toContain("agent.run");
  expect(buildPlanningContext(request)).not.toContain(sorter.name);
  await expect(compileWorkflow(workflow, { input, tools, maxWorkflowRevisions: 1 })).rejects.toMatchObject({
    revisions: [expect.objectContaining({
      valid: false,
      findings: expect.arrayContaining([expect.objectContaining({ code: "binding.agent_runner_unavailable" })]),
    })],
  });
  expect(draft).toHaveBeenCalledOnce();
});

test("a fixed agent.run plan needs a worker; its locked version cannot start steps without that live binding", async () => {
  const input = { swatches: ["blue"] };
  const slot = model(paintModel, { id: "fast" });
  const labelEffect = vi.fn(async () => reply.output);
  const workflow = defineWorkflow({
    id: "paint-swatches",
    model: slot,
    agents: [sorter],
    output: output.json(),
    tools: { labels: { description: "Read printed paint names.", execute: labelEffect } },
    plan: { steps: [{
      id: "label", uses: "tool.call", with: { tool: "labels" }, output: { mode: "json", schema: true },
    }, { ...step, needs: ["label"] }] },
  });
  const tools = inlineToolRegistryFor(workflow);
  await expect(compileWorkflow(workflow, { input, tools })).rejects.toThrow(/agent.run requires a bound worker.agentRunner/u);
  const run = vi.fn<AgentRunner["run"]>(async () => reply);
  const bound = { ...workflow, worker: { agentRunner: host(run) } };
  const { workflowVersion } = await compileWorkflow(bound, { input, tools });
  expect(workflowVersion.lock.capabilityManifest.stepTypes).toContain("agent.run");
  const result = await executeWorkflowVersion({
    workflowVersion, world: virtualWorld({ fs: new InMemoryFs() }), input, tools,
    models: { fast: slot }, workflowAgents: [sorter],
  });
  expect(result).toMatchObject({ status: "failed", error: { causeCode: "capability_drift" } });
  expect(result.events.some(({ type }) => type === "StepAttemptStarted")).toBe(false);
  expect(run).not.toHaveBeenCalled();
  expect(labelEffect).not.toHaveBeenCalled();
});

const permissionCases = [
  { description: "denied", action: "deny", decision: false, allowed: false, asks: 0 },
  { description: "missing approval", action: "ask", decision: undefined, allowed: false, asks: 0 },
  { description: "declined", action: "ask", decision: false, allowed: false, asks: 1 },
  { description: "approved", action: "ask", decision: true, allowed: true, asks: 1 },
] satisfies ReadonlyArray<{
  description: string; action: PermissionAction; decision: boolean | undefined; allowed: boolean; asks: number;
}>;

for (const surface of ["agent.run", "tool.call", "custom tool.call"] as const) {
  test.each(permissionCases)(`${surface} respects $description permissions after planner reuse resumes`, async (scenario) => {
    const input = { swatches: ["blue"] };
    const broker = vi.fn<AgentRunnerIO["callTool"]>(async () => ({ status: "ok", value: "blue" }));
    const run = vi.fn<AgentRunner["run"]>(async (_, io) => {
      const result = await io.callTool("labels", input);
      return result.status === "ok" ? reply : { status: "error", reason: "not_allowed", repairAttempts: 0 };
    });
    const effect = vi.fn(async () => reply.output);
    const worker: Harness = {
      harnessId: "offline-label-worker",
      async run(task, ctx) {
        if (task.kind !== "execute_step" || task.step.uses !== "tool.call") return { kind: "delegate_to_default" };
        const labels = ctx.tools.labels as { execute: (input: unknown) => Promise<unknown> };
        return { kind: "execute_step", output: await labels.execute(task.stepInput), artifactRefs: [] };
      },
    };
    const workflow = defineWorkflow({
      id: "paint-swatches",
      model: model(paintModel, { id: "fast" }),
      agents: [{ ...sorter, tools: ["labels"] }],
      tools: { labels: { description: "Read printed paint names.", execute: effect } },
      output: output.json(),
      plan: { steps: surface === "agent.run" ? [step] : [{
        id: "label", uses: "tool.call", with: { tool: "labels" }, output: { mode: "json", schema: true },
      }] },
      worker: {
        ...(surface === "agent.run" ? { agentRunner: host(run, { callTool: broker }) } : {}),
        ...(surface === "custom tool.call" ? { harness: worker } : {}),
      },
    });
    const world = virtualWorld({ fs: new InMemoryFs() });
    const tools = inlineToolRegistryFor(workflow);
    const { workflowVersion } = await compileWorkflow(workflow, { input, tools });
    await registerStoredWorkflowVersion(world, workflowVersion);

    const runId = "run_partial_reuse_permissions";
    await world.appendEvent(runId, {
      type: "PlannerReuseDecisionRecorded",
      payload: {
        decisionKind: "reuse_unchanged",
        candidateWorkflowVersionId: workflowVersion.id,
        resultingWorkflowVersionId: workflowVersion.id,
        rationale: "Resume the stored plan.",
        inputHash: sha256Digest(input),
      },
    });
    const onAsk = vi.fn(async () => scenario.decision === true);
    const resumed = runWorkflow(workflow, input, {
      world, runId, permissions: {
        ruleset: [{ tool: "lab*", action: scenario.action }],
        ...(scenario.decision === undefined ? {} : { onAsk }),
      },
    });
    if (scenario.allowed) {
      await expect(resumed).resolves.toMatchObject({ output: reply.output, plan: { plannerCalled: false } });
    } else {
      await expect(resumed).rejects.toMatchObject({ workflowVersionId: workflowVersion.id });
      expect((await world.listEvents(runId)).some(({ type }) => type === "StepCompleted")).toBe(false);
    }
    expect(onAsk).toHaveBeenCalledTimes(scenario.asks);
    expect(broker).toHaveBeenCalledTimes(scenario.allowed && surface === "agent.run" ? 1 : 0);
    expect(effect).toHaveBeenCalledTimes(scenario.allowed && surface !== "agent.run" ? 1 : 0);
  });
}
