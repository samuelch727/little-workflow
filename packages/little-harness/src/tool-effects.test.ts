import { generateText, tool, type ToolSet } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { InMemoryFs } from "just-bash";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  asTool, createHarness, defineAgent, generateHarness, HarnessInputError, once, toolEffect, virtualHost, withEffect,
} from "./index.js";
import { createInTurnShellTaskScope } from "./runtime/shell-tasks.js";
import { withStepToolContext } from "./runtime/step-tools.js";
import { createWorkspaceFileTools } from "./sandbox.js";

vi.mock("ai", async (importOriginal) => {
  const original = await importOriginal<typeof import("ai")>();
  return { ...original, generateText: vi.fn(original.generateText) };
});

function testTool() {
  return tool({ inputSchema: z.object({}), execute: async () => "fixture" });
}

function model() {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text", text: "fixture" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    }),
  });
}

function effects(tools: ToolSet) {
  return Object.fromEntries(Object.keys(tools).map((name) => [name, toolEffect(tools, name)]));
}

function modelTools(): ToolSet {
  const tools = vi.mocked(generateText).mock.lastCall?.[0].tools;
  if (tools === undefined) throw new Error("Expected a model tool set.");
  return tools;
}

it("preserves read, write and unknown through actual turn and workflow step wrappers", async () => {
  const unmarked = testTool();
  const tools = { reader: withEffect(unmarked, "read"), writer: withEffect(unmarked, "write"), unmarked };
  const harness = createHarness({ host: virtualHost(), model: model(), tools, runtime: { bash: false } });
  await generateHarness({ harness, type: "job", input: {} });
  const wrapped = modelTools();
  expect(wrapped.reader!.execute).not.toBe(tools.reader.execute);
  expect(effects(wrapped)).toEqual({ reader: "read", writer: "write", unmarked: "unknown" });
  const stepTools = withStepToolContext(tools, { sessionId: "fixture", onceDir: "/unused" });
  expect(effects(stepTools)).toEqual(effects(wrapped));
  expect(tools.reader).not.toBe(unmarked);
  expect(toolEffect(wrapped, "constructor")).toBe("unknown");
  expect(toolEffect(wrapped, "absent")).toBe("unknown");
});

it("reads the shared effect marker across module copies", () => {
  const markerFromAnotherCopy = Symbol.for("little-harness.tool-effect");
  const tools = { fromAnotherCopy: { ...testTool(), [markerFromAnotherCopy]: "read" }, local: withEffect(testTool(), "write") };
  expect(toolEffect(tools, "fromAnotherCopy")).toBe("read");
  expect(Object.getOwnPropertyDescriptor(tools.local, markerFromAnotherCopy)?.value).toBe("write");
});

it("treats once as a write and rejects a read mark in either order", () => {
  const plain = testTool();
  expect(toolEffect({ plain: once(plain) }, "plain")).toBe("write");
  expect(toolEffect({ plain: withEffect(once(plain), "write") }, "plain")).toBe("write");
  expect(toolEffect({ plain: once(withEffect(plain, "write")) }, "plain")).toBe("write");
  expect(() => withEffect(once(plain), "read")).toThrow(HarnessInputError);
  expect(() => once(withEffect(plain, "read"))).toThrow(HarnessInputError);
});

it("lists every built-in effect in an assembled turn and the in-turn shell task variants", async () => {
  const notCalled = () => { throw new Error("The fixture only inspects tools."); };
  const subAgent = defineAgent("fixture", { instructions: "Fixture." });
  const workspaceTools = createWorkspaceFileTools({ fs: new InMemoryFs(), workingDir: "/session" });
  const config = {
    model: model(),
    tools: { ...workspaceTools, run_fixture: asTool(subAgent) },
    subAgents: [subAgent],
    memory: { sourceDir: "fixture-memory" },
    workflows: [{
      id: "fixture.workflow", definitionIdentity: "sha256:fixture", executionMode: "inline" as const,
      inputSchema: { kind: "json-schema" as const, schema: { type: "object" as const } },
      runForHarness: notCalled,
    }],
    dynamicWorkflows: { enabled: true as const, define: true, factory: { compile: notCalled, define: notCalled } },
    checkpoints: { writer: { checkpoint: notCalled } },
    humanInput: { deliver: notCalled },
    agentGroups: {
      launcher: { startAgentGroup: notCalled, watchAgentGroup: notCalled, joinAgentGroup: notCalled, cancelAgentGroup: notCalled },
      profiles: [{ handle: "fixture", resourcesHandle: "resources", secretsHandle: "secrets", toolsHandle: "tools", networkHandle: "network", priorityHandle: "priority" }],
      joinPolicies: [{ handle: "all", policy: { kind: "all_success" as const } }],
      defaultJoinPolicyHandle: "all",
      reductionPolicies: [{ handle: "fixture", maxMemberSummaryBytes: 128, maxGroupSummaryBytes: 256, maxResultRefs: 4 }],
      defaultReductionPolicyHandle: "fixture",
    },
    mcp: {
      servers: [{
        id: "fixture", description: "Synthetic tools",
        transport: { type: "http" as const, url: "https://fixture.invalid", fetch: notCalled },
        auth: { user: "oauth" as const }, tools: { effects: { connect_fixture: "read" as const } },
      }],
      auth: () => ({ status: "connect" as const }),
    },
  };
  const common = {
    ask_person: "write", await_tasks: "write", cancel_agent_group: "write", checkpoint: "write", connect_fixture: "write", define_workflow: "write",
    edit: "write", fixture_workflow: "write", get_task: "read", get_workflow: "read", get_workflow_run: "read",
    get_workflow_task: "read", join_agent_group: "write", list_tasks: "read", list_workflows: "read",
    mcp_call_tool: "unknown", mcp_list_tools: "read", read: "read",
    run_ad_hoc_plan: "write", run_fixture: "write", search_authored_plans: "read", search_files: "read",
    set_task_wakeup: "write", spawn_agent: "write", start_agent_group: "write", task_result: "read",
    watch_agent_group: "write", write: "write",
  };

  const withBash = createHarness({ ...config, host: virtualHost() });
  await generateHarness({ harness: withBash, type: "job", input: {} });
  expect(effects(modelTools())).toEqual({ ...common, bash: "write", cancel_task: "write", check_task: "read" });
  expect(toolEffect(modelTools(), "mcp_call_tool", { server: "fixture", tool: "connect_fixture" })).toBe("write");

  const withoutBash = createHarness({ ...config, host: virtualHost(), runtime: { bash: false } });
  await generateHarness({ harness: withoutBash, type: "job", input: {} });
  expect(effects(modelTools())).toEqual({ ...common, delete_file: "write", list_files: "read", load_skill: "read", read_file: "read", write_file: "write" });

  const shellTasks = createInTurnShellTaskScope();
  expect(effects(shellTasks.tools())).toEqual({ await_tasks: "read", cancel_task: "write", check_task: "read" });
  expect(effects(shellTasks.tools(testTool()))).toEqual({ await_tasks: "write", cancel_task: "write", check_task: "read" });
});
