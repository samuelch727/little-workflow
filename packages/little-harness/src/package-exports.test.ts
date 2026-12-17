import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, expectTypeOf, it } from "vitest";
import type { CodeRunner } from "@little-stack/harness/code-types";
import type {
  AgentRunRequest,
  AgentRunResult,
  AgentRunner,
  AgentRunnerIO,
  Agents,
  CodeToolInstallation,
  HarnessTriggerStore,
  ResolvedAgentRun,
  SetTriggerResult,
  TriggerCheck,
  TriggerCheckContext,
  TriggerCheckResult,
  TriggerManifestEntry,
  TriggerSpec,
  TriggerWhen,
} from "@little-stack/harness";

const require = createRequire(import.meta.url);

for (const subpath of ["sandbox", "host", "internals", "agents", "events", "remote-session", "remote-tools", "server"]) {
  it(`resolves ${subpath} for both import and require consumers`, () => {
    // Exercise Node's conditional export resolution, rather than inspecting JSON keys.
    expect(require.resolve(`@little-stack/harness/${subpath}`))
      .toBe(fileURLToPath(import.meta.resolve(`@little-stack/harness/${subpath}`)));
  });
}

it("exports the pinned flow runner and typed refusal from the package root", async () => {
  const { CodeFlowError, createInlineCodeFlowChildRunner, runPinnedCodeFlow } = await import("@little-stack/harness");
  expect(CodeFlowError.prototype).toBeInstanceOf(Error);
  expect(runPinnedCodeFlow).toBeTypeOf("function");
  expect(createInlineCodeFlowChildRunner).toBeTypeOf("function");
});

it("exports the sub-agent request, result and runner contracts from the package root", () => {
  expectTypeOf<Parameters<Agents["run"]>[0]>().toEqualTypeOf<AgentRunRequest>();
  expectTypeOf<ReturnType<Agents["run"]>>().toEqualTypeOf<Promise<AgentRunResult>>();
  expectTypeOf<Parameters<AgentRunner["run"]>>().toEqualTypeOf<[ResolvedAgentRun, AgentRunnerIO]>();
});

it("exposes the trigger contract types from the package root", () => {
  expectTypeOf<TriggerSpec["when"]>().toEqualTypeOf<TriggerWhen>();
  expectTypeOf<Parameters<TriggerCheck>[0]>().toEqualTypeOf<TriggerCheckContext>();
  expectTypeOf<Awaited<ReturnType<TriggerCheck>>>().toEqualTypeOf<TriggerCheckResult>();
  expectTypeOf<ReturnType<HarnessTriggerStore["set"]>>().toEqualTypeOf<Promise<SetTriggerResult>>();
  expectTypeOf<TriggerManifestEntry["when"]>().toEqualTypeOf<TriggerWhen>();
});

it("exports the two CodeRunner adapters and port types from the sandbox subpath", async () => {
  const sandbox = await import("@little-stack/harness/sandbox");
  const local: import("@little-stack/harness/sandbox").CodeRunner = sandbox.createSubprocessCodeRunner();
  expect(local.run).toBeTypeOf("function");
  expect(sandbox.createInProcessCodeRunnerForTests).toBeTypeOf("function");
});

it("exports the snapshot registry alongside the fixed type-only code module", async () => {
  const harness = await import("@little-stack/harness");
  expect(typeof harness.createHarnessSnapshotRegistry).toBe("function");
  const manifest = require("@little-stack/harness/package.json");
  expect(manifest.exports["./code-types"]).toEqual({ types: "./dist/reviewer-code-contract.d.ts" });
  expectTypeOf<CodeToolInstallation["runner"]>().toEqualTypeOf<CodeRunner>();
});

it("resolves the code hook factory and typed error from the package root", async () => {
  expect(require.resolve("@little-stack/harness"))
    .toBe(fileURLToPath(import.meta.resolve("@little-stack/harness")));
  const { createHarnessCodeHooks, HarnessCodeHookError, LittleHarnessError } = await import("@little-stack/harness");
  expect(createHarnessCodeHooks).toBeTypeOf("function");
  const error = new HarnessCodeHookError({ surface: "beforeReply", path: "fail_closed", reason: "invalid_output" });
  expect(error).toBeInstanceOf(LittleHarnessError);
  expect(error.decision).toEqual({ surface: "beforeReply", path: "fail_closed", reason: "invalid_output" });
});
