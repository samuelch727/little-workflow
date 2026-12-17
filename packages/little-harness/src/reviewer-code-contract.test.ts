import { expect, expectTypeOf, test } from "vitest";
import { digest, textDigest } from "./harness-contract-v1/harness.js";
import type {
  CodeBundle,
  CodeFallbackDecision,
  LegacyCodeFlow,
  CodeFlowStep,
  CodeHookInputs,
  CodeOutputFiller,
  CodeOutputSelection,
  CodeRunner,
  CodeRunnerResult,
  CodeRunLimits,
  CodeSnapshotPins,
  CodeToolDefinition,
  DeclaredOutput,
  LegacyHarnessCodeBlock,
  LegacyHarnessCodeExecutionSnapshot,
  LegacyHarnessCodeVersionContent,
  LegacyHarnessCodeVersionRequest,
} from "./reviewer-code-contract.js";

test("format 2 contract vector pins a scoped flow, filler and required shaper", () => {
  const file = "shape.ts";
  const entry = { file, export: "shape" };
  const installedModels = {
    reply: "sample-provider/reply-v1",
    review: "sample-provider/review-v1",
  } as const;
  const declaredOutputs = {
    inventory_card: {
      name: "inventory_card",
      kind: "card",
      schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    },
    inventory_table: {
      name: "inventory_table",
      kind: "table",
      schema: { type: "array" },
    },
  } satisfies Record<string, DeclaredOutput>;
  const request = {
    harnessFormat: 2,
    files: {},
    code: {
      files: {
        [file]: [
          "export const shape = (input: { result: { name: string } }) => ({ name: input.result.name });",
          'export const fill = (input: { draftReply: { text: string } }) => ({ output: "inventory_card", value: { text: input.draftReply.text } });',
          "",
        ].join("\n"),
      },
      tools: [],
      shapers: [{ tool: "sample_inventory", ...entry }],
      outputs: [{ file, export: "fill", outputs: ["inventory_card", "inventory_table"] as const }],
      flow: {
        steps: [
          { kind: "model", model: "reply", prompt: "Draft an inventory summary.", tools: ["sample_inventory"] },
          { kind: "agent", agent: "checker" },
        ],
        agents: {
          checker: { model: "review", prompt: "Check the summary.", tools: [] },
        },
      },
    },
  } satisfies LegacyHarnessCodeVersionRequest<typeof installedModels>;
  const modules = {
    [file]: [
      "export const shape = (input) => ({ name: input.result.name });",
      'export const fill = (input) => ({ output: "inventory_card", value: { text: input.draftReply.text } });',
      "",
    ].join("\n"),
  };
  const files = {
    [file]: {
      sourceHash: textDigest(request.code.files[file]),
      artifactHash: textDigest(modules[file]),
    },
  };
  const bundleIdentity = {
    sourceHash: digest({ [file]: files[file].sourceHash }),
    artifactHash: digest({ [file]: files[file].artifactHash }),
    toolchainHash: digest({
      compilerHash: digest("synthetic-compiler"),
      compilerOptionsHash: digest("synthetic-compiler-options"),
      runnerAbiHash: digest("synthetic-code-abi"),
      typesModuleHash: digest("synthetic-types-module"),
    }),
  };
  const code = {
    ...bundleIdentity,
    files,
    bundleHash: digest(bundleIdentity),
    policyHash: digest({
      capabilityPolicyHash: digest("synthetic-capability-policy"),
      fallbackPolicyHash: digest({ requiredShapers: ["sample_inventory"] }),
      flowPolicyHash: digest("synthetic-flow-policy"),
      limitsPolicyHash: digest("synthetic-limits-policy"),
    }),
    declaredOutputsHash: digest(declaredOutputs),
  } satisfies CodeSnapshotPins;
  const bundle = { hash: code.bundleHash, modules } satisfies CodeBundle;
  const content = {
    ...request,
    tools: {
      sample_inventory: {
        enabled: true,
        description: "Read the sample inventory.",
        parameterDescriptions: {},
        implementationHash: digest("synthetic-inventory"),
        schemaHash: digest("synthetic-inventory-schema"),
      },
    },
    hooks: {},
  } satisfies LegacyHarnessCodeVersionContent<typeof installedModels>;
  const identity = {
    format: 2,
    content,
    registryHash: digest({ models: installedModels, tools: content.tools }),
    envelopeHash: digest("synthetic-envelope"),
    modelDecision: null,
    pins: {
      runtime: digest("synthetic-runtime"),
      renderer: digest("synthetic-renderer"),
      accounting: digest("synthetic-accounting"),
      model: digest("synthetic-model"),
      toolState: digest("synthetic-tool-state"),
      memorySnapshot: digest("synthetic-memory-policy"),
      code,
    },
  } as const;
  const snapshot = {
    ...identity,
    executionHash: digest(identity),
    warnings: [],
  } satisfies LegacyHarnessCodeExecutionSnapshot<typeof installedModels>;
  const limits = {
    cpuMs: 10,
    memoryBytes: 16 * 1024 * 1024,
    outputBytes: 4096,
    deadlineAtMs: 1_700_000_001_000,
  } satisfies CodeRunLimits;
  const input = {
    tool: "sample_inventory",
    result: { name: "Sample", privateNote: "synthetic private note" },
    turn: { userMessage: "Synthetic latest message: what is in stock?" },
  } satisfies CodeHookInputs["afterToolResult"];
  const finalStepOutput = { text: "One item in stock.", items: ["Sample"] };
  const fillerInput = { draftReply: finalStepOutput } satisfies CodeHookInputs["beforeReply"];
  type Selection = CodeOutputSelection<(typeof request.code.outputs)[0]["outputs"][number]>;
  const typedSelection = {
    output: "inventory_card",
    value: { text: fillerInput.draftReply.text },
  } satisfies Selection;
  const chatSelection = null satisfies Selection;
  const result = {
    status: "fallback",
    reason: "deadline_exceeded",
    cancellation: "unconfirmed",
  } satisfies CodeRunnerResult;
  const decision = {
    surface: "afterToolResult",
    path: "fail_closed",
    reason: result.reason,
  } satisfies CodeFallbackDecision;

  expectTypeOf<Parameters<CodeRunner["run"]>[3]>().toHaveProperty("callTool");
  expectTypeOf<CodeToolDefinition>().not.toHaveProperty("effect");
  expectTypeOf<Extract<CodeRunnerResult, { status: "fallback" }>>().not.toHaveProperty("value");
  type ModelStep = Extract<CodeFlowStep<typeof installedModels>, { kind: "model" }>;
  type Child = LegacyCodeFlow<typeof installedModels>["agents"][string];
  expectTypeOf<ModelStep["model"]>().toEqualTypeOf<keyof typeof installedModels>();
  expectTypeOf<Child["model"]>().toEqualTypeOf<keyof typeof installedModels>();
  expectTypeOf<readonly [CodeOutputFiller, CodeOutputFiller]>()
    .not.toExtend<LegacyHarnessCodeBlock<typeof installedModels>["outputs"]>();
  expectTypeOf<{ output: "undeclared"; value: null }>().not.toExtend<Selection>();
  expect(snapshot.executionHash).toBe(
    "sha256:8e0ce39ae690accf0c38ccce44fcf97e5334dc08961b1f2175de47790f57cbe6",
  );
  expect(JSON.stringify(snapshot)).not.toContain(input.turn.userMessage);
  expect(bundle.hash).toBe(snapshot.pins.code.bundleHash);
  expect(limits.deadlineAtMs - 1_700_000_000_000).toBe(1000);
  expect(request.code.shapers).toEqual([{ tool: input.tool, ...entry }]);
  expect(JSON.stringify({ fillerInput, typedSelection, chatSelection })).toBe(
    '{"fillerInput":{"draftReply":{"text":"One item in stock.","items":["Sample"]}},' +
      '"typedSelection":{"output":"inventory_card","value":{"text":"One item in stock."}},"chatSelection":null}',
  );
  expect(JSON.stringify({ result, decision })).toBe(
    '{"result":{"status":"fallback","reason":"deadline_exceeded","cancellation":"unconfirmed"},' +
      '"decision":{"surface":"afterToolResult","path":"fail_closed","reason":"deadline_exceeded"}}',
  );
});
