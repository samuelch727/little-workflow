import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { expect, expectTypeOf, it } from "vitest";
import type {
  AgentRunRequest,
  AgentRunResult,
  AgentRunner,
  AgentRunnerIO,
  Agents,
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
