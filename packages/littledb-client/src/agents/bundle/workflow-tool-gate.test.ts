import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createHarness, generateHarness, safeToolGate, virtualHost, withEffect,
  type HarnessEvent, type HarnessWorkflow,
} from "@little-stack/harness";
import { inMemorySessionLog } from "@little-stack/harness/remote-session";
import { asHarnessWorkflow, createToolRegistry, defineWorkflow, loadWorkflow } from "@little-stack/workflow";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { expect, it, vi } from "vitest";
import { z } from "zod";

const plan = {
  steps: [{
    id: "record",
    uses: "tool.call" as const,
    with: { tool: "record", args: {} },
    output: { mode: "json" as const, schema: true },
  }],
};
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function scriptedModel() {
  return new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => prompt.some(message => message.role === "tool")
      ? {
          content: [{ type: "text", text: "Done." }],
          finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
        }
      : {
          content: [{ type: "tool-call", toolCallId: "invoke_workflow", toolName: "counter", input: "{}" }],
          finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
        },
  });
}

async function verifyAdmission(workflow: HarnessWorkflow, readCounter: () => number) {
  const execute = vi.spyOn(workflow, "runForHarness");
  const events: HarnessEvent[] = [];
  const sessionLog = inMemorySessionLog();
  const harness = createHarness({
    host: virtualHost(),
    model: scriptedModel(),
    workflows: [workflow],
    sessionLog,
    runtime: { bash: false },
    onEvent: event => { events.push(event); },
  });
  const turn = { harness, prompt: "Count the labels." };
  await generateHarness({ ...turn, session: "guarded", toolGate: safeToolGate() });
  expect(execute).not.toHaveBeenCalled();
  expect(readCounter()).toBe(0);
  expect(events.find(event => event.type === "harness.tool_call.failed" && event.metadata?.toolName === "counter"))
    .toMatchObject({ metadata: {
      effect: "write",
      error: { message: "Guarded turns require an inline workflow that dispatches tools through inherited Harness capabilities." },
    } });

  const replayable = { ...turn, session: "ungated", runId: "workflow-run" };
  const ungated = await generateHarness(replayable);
  expect(ungated.status).toBe("completed");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await execute.mock.results[0]?.value).toMatchObject({ status: "completed" });
  expect(readCounter()).toBe(1);

  const replayed = await generateHarness({ ...replayable, toolGate: safeToolGate() });
  expect(replayed.status).toBe("completed");
  expect(execute).toHaveBeenCalledTimes(1);
  expect(readCounter()).toBe(1);
  expect(sessionLog.events.filter(event => event.runId === replayable.runId && event.type === "harness.tool_call.succeeded"))
    .toMatchObject([{ payload: { toolName: "counter", result: { status: "completed" } } }]);
}

it("refuses a guarded asHarnessWorkflow-owned registry before launch and runs it ungated", async () => {
  let count = 0;
  const workflow = defineWorkflow({
    id: "counter", input: z.object({}), tools: ["record"], plan,
  });
  const tools = createToolRegistry({
    record: withEffect(tool({ inputSchema: z.object({}), execute: () => ({ count: ++count }) }), "write"),
  });

  await verifyAdmission(asHarnessWorkflow(workflow, { definitionIdentity: "sha256:fixture", tools }), () => count);
});

it("refuses a guarded folder-owned registry before launch and runs it ungated", async () => {
  const folder = await mkdtemp(join(process.cwd(), ".fixture-guarded-workflow-"));
  const counterKey = Symbol.for(folder);
  const counters = globalThis as typeof globalThis & Record<symbol, number | undefined>;
  try {
    await mkdir(join(folder, "tools"));
    await Promise.all([
      writeFile(join(folder, "little-workflow.json"), "{}"),
      writeFile(join(folder, "workflow.ts"), `
        import { defineWorkflow } from "@little-stack/workflow";
        import { z } from "zod";
        export default defineWorkflow({
          id: "counter", input: z.object({}), tools: ["record"], plan: ${JSON.stringify(plan)},
        });
      `),
      writeFile(join(folder, "tools", "record.ts"), `
        import { withEffect } from "@little-stack/harness";
        import { tool } from "ai";
        import { z } from "zod";
        const key = Symbol.for(${JSON.stringify(folder)});
        export default withEffect(tool({
          inputSchema: z.object({}),
          execute: () => {
            const count = (globalThis[key] ?? 0) + 1;
            globalThis[key] = count;
            return { count };
          },
        }), "write");
      `),
    ]);
    await verifyAdmission(await loadWorkflow(folder), () => counters[counterKey] ?? 0);
  } finally {
    delete counters[counterKey];
    await rm(folder, { recursive: true, force: true });
  }
});
