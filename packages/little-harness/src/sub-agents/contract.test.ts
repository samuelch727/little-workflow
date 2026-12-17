import { expect, expectTypeOf, it } from "vitest";
import type {
  AgentGenerateRequest,
  AgentOutputSpec,
  AgentRunner,
  AgentRunRequest,
  AgentRunResult,
  AgentSpec,
  AgentUsage,
  NamedAgent,
  ResolvedAgentRun,
} from "./contract.js";
import { journalKey, specHash } from "./hashes.js";

const spec = {
  instructions: "Sort bookmarks",
  tools: ["readLabels", "readBookmarks"],
  model: "fast",
  effort: "low",
} satisfies AgentSpec;

const namedAgent = { ...spec, name: "bookmarkSorter" } satisfies NamedAgent;
const inlineSpec = { instructions: "Count bookmarks" } satisfies AgentSpec;
const definitionHash = "sha256:1cc11388a05e87dfcacfec080f6f7e8c672b15d51c738cf1ffa51b2b1b5810c2";
const resolvedRun = {
  kind: "run",
  runId: "mock-child",
  parent: { kind: "harness", sessionId: "mock-session", turnId: "mock-turn" },
  depth: 1,
  callSite: { door: "developer", call: "c1/i0/c0" },
  agent: { name: namedAgent.name },
  specHash: definitionHash,
  instructions: spec.instructions,
  tools: spec.tools,
  output: { mode: "text" },
  model: {
    id: "mock/fast",
    bindingHash: "sha256:6d7d61a10e86c06907e0c923a1923799b19e66fc4d94f5574c7bd0a0e33e0c82",
    from: "role",
    role: "fast",
    selectedBy: "agent",
  },
  effort: { level: "low", from: "agent" },
  prompt: "Paper bookmarks",
  budgetUsd: null,
} satisfies ResolvedAgentRun;

const invocation = {
  scopeBinding: "mock-scope",
  parentExecutionId: "mock-turn",
  invocationId: "mock-entry",
};

it("types named references, defineAgent values, inline specs and tool-free generation", () => {
  expectTypeOf({ agent: namedAgent.name, prompt: "Paper bookmarks" }).toExtend<AgentRunRequest>();
  expectTypeOf({ agent: namedAgent, prompt: { category: "paper" } }).toExtend<AgentRunRequest>();
  expectTypeOf({ agent: inlineSpec, prompt: ["paper", "work"] }).toExtend<AgentRunRequest>();
  expectTypeOf({ system: "Count bookmarks", prompt: "Paper bookmarks" }).toExtend<AgentGenerateRequest>();
  expectTypeOf<Extract<keyof AgentGenerateRequest, "agent" | "tools">>().toEqualTypeOf<never>();
  expectTypeOf<{ mode: "json" }>().toExtend<AgentOutputSpec>();
  expectTypeOf<{ mode: "array"; schema: false }>().toExtend<AgentOutputSpec>();
  expectTypeOf<{ mode: "choice"; values: [] }>().not.toExtend<AgentOutputSpec>();
});

it("exposes output only after narrowing to a successful result", () => {
  const usage: AgentUsage = {
    inputTokens: 7, outputTokens: 2, costUsd: null, modelCalls: 1, toolCalls: 0, durationMs: 15,
  };
  type Result = AgentRunResult<{ count: number }>;
  const results: Result[] = [
    { status: "ok", output: { count: 2 }, text: "2", trace: "mock-ok", usage },
    { status: "stopped", reason: "budget", trace: "mock-stopped", usage },
    { status: "error", reason: "invalid_output", trace: "mock-error", usage },
  ];

  expectTypeOf<Result>().not.toHaveProperty("output");
  const output = results.map((result) => {
    if (result.status === "ok") {
      expectTypeOf(result.output).toEqualTypeOf<{ count: number }>();
      return result.output.count;
    }
    expectTypeOf(result).not.toHaveProperty("output");
    return result.reason;
  });
  expect(output).toEqual([2, "budget", "invalid_output"]);
  expectTypeOf<Awaited<ReturnType<AgentRunner["run"]>>["repairAttempts"]>().toEqualTypeOf<0>();
});

it("records provenance for every model and effort source", () => {
  const { id, bindingHash } = resolvedRun.model;
  const modelSelections = [
    { id, bindingHash, from: "call" },
    { id, bindingHash, from: "agent" },
    resolvedRun.model,
    { id, bindingHash, from: "inherit" },
  ] as const satisfies readonly ResolvedAgentRun["model"][];
  const effortSelections = [
    { level: { custom: "fast-review" }, from: "call" },
    resolvedRun.effort,
    { level: "default", from: "default" },
  ] as const satisfies readonly ResolvedAgentRun["effort"][];

  expectTypeOf<(typeof modelSelections)[number]["from"]>().toEqualTypeOf<ResolvedAgentRun["model"]["from"]>();
  expectTypeOf<(typeof effortSelections)[number]["from"]>().toEqualTypeOf<ResolvedAgentRun["effort"]["from"]>();
  expectTypeOf<{ id: string; bindingHash: typeof bindingHash; from: "role"; role: string }>()
    .not.toExtend<ResolvedAgentRun["model"]>();

  for (const model of modelSelections) {
    for (const effort of effortSelections) {
      expectTypeOf({ ...resolvedRun, model, effort }).toExtend<ResolvedAgentRun>();
    }
  }
});

it("hashes a definition independently of its model and effort", () => {
  expect(specHash(spec)).toBe(definitionHash);
  expect(specHash({ ...spec, model: "strong", effort: "high" })).toBe(definitionHash);
  expect(specHash({ ...spec, tools: ["readBookmarks", "readLabels", "readLabels"], output: { mode: "text" } }))
    .toBe(definitionHash);

  expect(specHash({ ...spec, instructions: "Count bookmarks" })).not.toBe(definitionHash);
  expect(specHash({ ...spec, tools: ["readLabels"] })).not.toBe(definitionHash);
  expect(specHash({ ...spec, output: { mode: "json" } })).not.toBe(definitionHash);
});

it("preserves canonical schema and choice semantics in the definition hash", () => {
  const schema = { type: "object", properties: { count: { type: "number" } }, required: ["count"] };
  const reordered = { required: ["count"], properties: { count: { type: "number" } }, type: "object" };
  expect(specHash({ ...spec, output: { mode: "object", schema } }))
    .toBe(specHash({ ...spec, output: { mode: "object", schema: reordered } }));
  expect(specHash({ ...spec, output: { mode: "json", schema: false } }))
    .not.toBe(specHash({ ...spec, output: { mode: "json" } }));
  expect(specHash({ ...spec, output: { mode: "choice", values: ["paper", "work"] } }))
    .not.toBe(specHash({ ...spec, output: { mode: "choice", values: ["work", "paper"] } }));
});

it("pins separate journal keys for two items of the same parallel call", () => {
  const first = journalKey(resolvedRun, invocation);
  const second = journalKey({
    ...resolvedRun,
    runId: "mock-sibling",
    callSite: { ...resolvedRun.callSite, call: "c1/i1/c0" },
  }, invocation);

  expect(first.requestHash).toBe("sha256:354d158ade129203c3833a42f12a86d36adfbcdecdc69b3e71bacca799ba37a6");
  expect(second.requestHash).toBe(first.requestHash);
  expect(first.positionKey).not.toBe(second.positionKey);
  expect(first.journalKey).toBe("sha256:865bc8186feec488e178cb1a38ca36f9a784fc50727f9656788c3273bc87af13");
  expect(second.journalKey).toBe("sha256:cef3405a079ae864bd24376a39e0206e79ef0cd8fc9b9e6bea6d5efa3f5e91f7");
});

it("separates request divergence from occurrence and authority identities", () => {
  const original = journalKey(resolvedRun, invocation);
  const divergent = journalKey({ ...resolvedRun, budgetUsd: 0.05 }, invocation);
  expect(divergent.positionKey).toBe(original.positionKey);
  expect(divergent.requestHash).not.toBe(original.requestHash);
  expect(divergent.journalKey).not.toBe(original.journalKey);

  const otherScope = journalKey(resolvedRun, { ...invocation, scopeBinding: "other-mock-scope" });
  expect(otherScope.positionKey).not.toBe(original.positionKey);
  expect(otherScope.requestHash).toBe(original.requestHash);
  expect(journalKey({ ...resolvedRun, runId: "new-local-id" }, invocation)).toEqual(original);
});

it("refuses malformed JSON and Unicode in canonical hash inputs", () => {
  expect(() => specHash({ ...spec, instructions: "\ud800" })).toThrow(/Invalid Unicode/u);
  expect(() => journalKey({ ...resolvedRun, prompt: Number.NaN }, invocation)).toThrow();
  expect(() => specHash({
    ...spec,
    output: { mode: "object", schema: { get title(): string { throw new Error("accessor ran"); } } },
  })).toThrow(/Unsupported field/u);
});
