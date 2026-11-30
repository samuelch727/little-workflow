import { expect, it, vi } from "vitest";
import type { HarnessWorkflowRunContext, PinnedCodeFlow } from "@little-stack/harness";
import { createPinnedCodeFlowPlan, runPinnedCodeWorkflow } from "./pinned-code-flow.js";

const { sampleFlow } = await import(new URL("../../little-harness/docs/code-flow.example.mts", import.meta.url).href) as {
  sampleFlow(): PinnedCodeFlow;
};
const input = { item: "paper bookmarks", count: 3 };
const output = { text: "Three paper bookmarks." };

it("executes a pinned code step through a fixed Little Workflow worker", async () => {
  const flow = sampleFlow();
  const run = vi.fn(flow.runner.run);
  await expect(runPinnedCodeWorkflow({ ...flow, runner: { run } }, input)).resolves.toEqual(output);
  expect(run).toHaveBeenCalledExactlyOnceWith(
    flow.bundle, { file: "summary.ts", export: "summarize" }, { previous: input },
    { callTool: expect.any(Function) }, expect.objectContaining({ deadlineAtMs: expect.any(Number) }),
  );
});

it("runs a host-admitted one-shot plan inline and refuses other dispositions", async () => {
  const flow = sampleFlow();
  const run = vi.fn(flow.runner.run);
  const plan = createPinnedCodeFlowPlan({ ...flow, runner: { run } });
  const ctx: HarnessWorkflowRunContext = {
    protocolVersion: 1, workflowId: plan.id, workflowHandle: plan.id, definitionIdentity: plan.definitionIdentity,
    toolCallId: "call-sample", parentSessionId: "sample-session", parentTurnId: "sample-turn",
    originTurnId: "sample-turn", reservedRunId: "sample-run", disposition: "await", inheritance: {},
    persistence: { dataDir: "/sample" }, observation: { async recordProgress() {} },
  };
  await expect(plan.runForHarness(input, { ...ctx, disposition: "start" })).resolves.toMatchObject({ status: "failed" });
  await expect(plan.runForHarness(input, { ...ctx, continuationId: "previous" })).resolves.toMatchObject({ status: "failed" });
  await expect(plan.runForHarness(input, { ...ctx, definitionIdentity: "latest" })).resolves.toMatchObject({ status: "failed" });
  expect(run).not.toHaveBeenCalled();
  await expect(plan.runForHarness(input, ctx)).resolves.toEqual({
    protocolVersion: 1, status: "completed", runId: ctx.reservedRunId, output,
  });
});

it("refuses a missing bundle before runner dispatch", async () => {
  const flow = sampleFlow();
  const run = vi.fn(flow.runner.run);
  await expect(runPinnedCodeWorkflow({
    ...flow, bundle: { ...flow.bundle, modules: {} }, runner: { run },
  }, input)).rejects.toThrow(/file maps differ/);
  expect(run).not.toHaveBeenCalled();
});
