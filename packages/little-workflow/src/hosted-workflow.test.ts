import { InMemoryFs } from "just-bash";
import { expect, test, vi } from "vitest";
import { defineWorkflow, runWorkflow, virtualWorld } from "./entries/workerd.js";
import type { LwirStep } from "./lwir.js";

const steps = [
  { id: "first", uses: "tool.call", with: { tool: "first" }, input: "{{ input }}", output: { mode: "json", schema: true } },
  { id: "last", uses: "tool.call", with: { tool: "last" }, input: "{{ steps.first.output }}", needs: ["first"], output: { mode: "json", schema: true } },
] as const satisfies readonly LwirStep[];

test("pauses between steps and resumes a compiled workflow from a reopened World", async () => {
  const first = vi.fn(async (value: unknown) => value);
  const last = vi.fn(async (value: unknown) => value);
  const workflow = defineWorkflow({ id: "fixture", input: {}, tools: { first: { execute: first }, last: { execute: last } }, plan: { steps } });
  const fs = new InMemoryFs();
  const world = virtualWorld({ fs, dataDir: "/runs" });
  const runId = "run_pause_fixture";
  const beforeStep = vi.fn(({ stepPath }: { stepPath: string }) => stepPath === "last" ? "pause" as const : "continue" as const);
  const paused = await runWorkflow(workflow, ["sample"], { world, runId, beforeStep });
  expect(paused).toMatchObject({ status: "paused", nextStepPath: "last" });
  expect(paused.events.at(-1)?.type).toBe("RunPaused");
  expect(paused.events.some(event => event.type === "RunFailed" || event.type === "RunCompleted")).toBe(false);
  expect(first).toHaveBeenCalledTimes(1);
  expect(last).not.toHaveBeenCalled();

  const result = await workflow.run(["sample"], { world: virtualWorld({ fs, dataDir: "/runs" }), runId });
  expect(result).toMatchObject({ status: "completed", output: ["sample"], workflowVersionId: paused.workflowVersionId });
  expect(result.events.filter(event => event.type === "PlannerStarted")).toHaveLength(1);
  expect(first).toHaveBeenCalledTimes(1);
  expect(last).toHaveBeenCalledTimes(1);
});

test("uses the same idempotency key when a tool step is retried", async () => {
  const keys: string[] = [];
  const workflow = defineWorkflow({
    id: "fixture",
    input: {},
    tools: {
      first: { execute: async (value: unknown, options: { idempotencyKey: string }) => {
        keys.push(options.idempotencyKey);
        if (keys.length === 1) throw new Error("Synthetic transient failure");
        return value;
      } },
      last: { execute: async (value: unknown) => value },
    },
    plan: { steps },
  });
  const runId = "run_retry_fixture";
  const result = await workflow.run({ sample: true }, {
    world: virtualWorld({ fs: new InMemoryFs() }), runId, maxAttempts: 2,
  });
  expect(result.output).toEqual({ sample: true });
  expect(keys).toEqual([`${runId}:first`, `${runId}:first`]);
});

test("rejects fixed plans that read optional or undeclared input fields", async () => {
  const fs = new InMemoryFs();
  for (const [field, input] of [
    ["optional", '{{ input["optional"] }}'],
    ["required.missing", "{{ input.required.missing }}"],
    ["nope", "{{ sha256(input.nope) }}"],
  ]) {
    const definition = {
      id: "fixture",
      input: {
        type: "object", required: ["required"],
        properties: { required: { type: "object" }, optional: { type: "string" } },
        additionalProperties: true,
      },
      tools: { first: { execute: vi.fn() } },
    } as const;
    const badSteps = [{ ...steps[0], input }];
    const fixed = defineWorkflow({ ...definition, plan: { steps: badSteps } });
    const world = virtualWorld({ fs });
    await expect(fixed.run({ required: {} }, { world })).rejects.toThrow(field);
    expect(definition.tools.first.execute).not.toHaveBeenCalled();
  }
});

test("pauses inside a parallel group and resumes from the completed branch records", async () => {
  const echo = vi.fn(async (value: unknown) => value);
  const workflow = defineWorkflow({
    id: "parallel-fixture",
    input: { type: "array", items: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
    tools: { echo: { execute: echo } },
    plan: { steps: [{
      id: "items",
      uses: "parallel",
      with: {
        items: "{{ input }}",
        itemKey: "{{ item.id }}",
        cardinality: { kind: "matches_items" },
        maxBranches: 3,
        maxConcurrency: 1,
        failureMode: "fail_fast",
        fanIn: { order: "input", output: "array" },
      },
      steps: [{
        id: "echo",
        uses: "tool.call",
        with: { tool: "echo" },
        input: "{{ item }}",
        output: { mode: "object", schema: { type: "object" } },
      }],
      output: { mode: "array", schema: {
        type: "array",
        items: {
          type: "object", required: ["itemKey", "status", "artifacts"],
          properties: { itemKey: { type: "string" }, status: { type: "string" }, output: true, artifacts: { type: "array" } },
        },
      } },
    }] },
  });
  const input = [{ id: "a" }, { id: "b" }];
  const fs = new InMemoryFs();
  const runId = "run_parallel_fixture";
  const paused = await workflow.run(input, {
    world: virtualWorld({ fs }),
    runId,
    beforeStep: ({ stepPath }) => stepPath === "items[b].echo" ? "pause" : "continue",
  });
  expect(paused).toMatchObject({ status: "paused", nextStepPath: "items[b].echo" });
  expect(echo).toHaveBeenCalledTimes(1);
  const result = await workflow.run(input, { world: virtualWorld({ fs }), runId });
  expect(echo).toHaveBeenCalledTimes(2);
  expect(result.output).toMatchObject([
    { itemKey: "a", status: "completed", output: { id: "a" } },
    { itemKey: "b", status: "completed", output: { id: "b" } },
  ]);
});

test("resuming before a decision target keeps the other target skipped", async () => {
  const selected = vi.fn(async () => ({ chosen: true }));
  const alternative = vi.fn(async () => ({ chosen: false }));
  const objectOutput = { mode: "object", schema: { type: "object" } } as const;
  const workflow = defineWorkflow({
    id: "decision-fixture",
    input: {},
    output: { type: "object" },
    tools: {
      start: { execute: async () => ({ ok: true }) },
      selected: { execute: selected },
      alternative: { execute: alternative },
    },
    plan: { steps: [
      { id: "start", uses: "tool.call", with: { tool: "start" }, output: objectOutput },
      { id: "route", uses: "decision", needs: ["start"],
        with: { cases: [{ when: "{{ steps.start.output.ok }}", to: "selected" }], default: "alternative" } },
      { id: "selected", uses: "tool.call", needs: ["start"], with: { tool: "selected" }, output: objectOutput },
      { id: "alternative", uses: "tool.call", needs: ["start"], with: { tool: "alternative" }, output: objectOutput },
    ] },
  });
  const world = virtualWorld({ fs: new InMemoryFs() });
  const runId = "run_decision_fixture";
  const paused = await workflow.run({}, {
    world, runId,
    beforeStep: ({ stepPath }) => stepPath === "selected" ? "pause" : "continue",
  });
  expect(paused.status).toBe("paused");
  const result = await workflow.run({}, { world, runId });
  expect(result.output).toEqual({ chosen: true });
  expect(selected).toHaveBeenCalledTimes(1);
  expect(alternative).not.toHaveBeenCalled();
});

test("wait and approval steps suspend at their occurrence and resume without repeating tools", async () => {
  const first = vi.fn(async () => ({ proposal: "fixture proposal", unrelated: true }));
  const last = vi.fn(async () => ({ finished: true }));
  const workflow = defineWorkflow({
    id: "approval-fixture", input: true, output: true,
    tools: { first: { execute: first }, last: { execute: last } },
    plan: { steps: [
      steps[0],
      { id: "cooldown", uses: "wait", with: { durationMs: 5000 }, needs: ["first"] },
      { id: "until", uses: "wait", with: { until: "2030-01-01T00:00:00Z" }, needs: ["cooldown"] },
      { id: "decision", uses: "approval", needs: ["until", "first"],
        with: { message: "Review the draft", show: "{{ steps.first.output.proposal }}" } },
      { ...steps[1], needs: ["decision", "first"] },
    ] },
  });
  const fs = new InMemoryFs();
  const runId = "run_wait_fixture";
  const released = new Set<string>();
  for (const [path, expected] of [
    ["cooldown", { kind: "time", durationMs: 5000 }],
    ["until", { kind: "time", until: Date.parse("2030-01-01T00:00:00Z") }],
    ["decision", { kind: "approval", message: "Review the draft", show: "fixture proposal" }],
  ] as const) {
    const seen: unknown[] = [];
    const paused = await workflow.run(null, {
      world: virtualWorld({ fs }), runId,
      beforeStep: ({ stepPath, suspension }) => {
        if (!suspension) return "continue";
        if (released.has(stepPath)) return "release";
        seen.push(suspension);
        return "continue";
      },
    });
    expect(paused).toMatchObject({ status: "paused", nextStepPath: path });
    expect(seen).toEqual([expected]);
    expect(paused.events.at(-1)?.payload).toEqual({ stepPath: path });
    expect(first).toHaveBeenCalledTimes(1);
    expect(last).not.toHaveBeenCalled();
    released.add(path);
  }

  const completed = await workflow.run(null, { world: virtualWorld({ fs }), runId,
    beforeStep: ({ suspension }) => suspension ? "release" : "continue" });
  expect(completed).toMatchObject({ status: "completed", output: { finished: true } });
  expect(first).toHaveBeenCalledTimes(1);
  expect(last).toHaveBeenCalledTimes(1);
});

test.each([
  { uses: "wait", with: { durationMs: 1, until: "2030-01-01T00:00:00Z" } },
  { uses: "wait", with: { durationMs: -1 } },
  { uses: "wait", with: { until: "2030-01-01T00:00:00" } },
  { uses: "approval", with: { show: "{{ input }}" } },
  { uses: "approval", with: { show: "{{ workflow.permissions.secrets }}" } },
] as const)("refuses unsupported wait or approval configurations: %o", async step => {
  const workflow = defineWorkflow({
    id: "bad-suspension", input: true, output: true, plan: { steps: [{ id: "pause", ...step }] },
  });
  await expect(workflow.run(null, { world: virtualWorld({ fs: new InMemoryFs() }), beforeStep: () => "pause" })).rejects.toThrow();
});
