import { expect, it } from "vitest";
import { ResolvedModelSchema } from "./contract.js";
it("preserves optional context metadata and explicit disable across the SDK boundary", () => {
  const base = { id: "scripted", paidBy: "key", source: "project" };
  expect(ResolvedModelSchema.parse(base)).toEqual(base);
  const configured = { ...base, contextWindow: { tokens: 100000, source: "https://example.com/model", checkedAt: "2026-11-13" }, contextPolicy: { triggerTokens: 80000, keepLastTurns: 4, summaryModel: false, maxCompactionCostUsdPerSession: 0 } };
  expect(ResolvedModelSchema.parse(configured)).toEqual(configured);
  expect(ResolvedModelSchema.parse({ ...base, contextPolicy: false }).contextPolicy).toBe(false);
  expect(() => ResolvedModelSchema.parse({ ...base, contextPolicy: { triggerTokens: 20, maxCompactionCostUsdPerSession: -1 } })).toThrow();
});

it("accepts the v2 resolve context alongside legacy keys", () => {
  const limit = { tokens: 32768, source: "provider", url: "https://example.com/model", checkedAt: "2026-12-01T07:00:00Z" };
  const model = {
    id: "scripted", paidBy: "key", source: "project",
    contextPolicy: false,
    context: {
      limits: { context: limit, output: { tokens: 2048, source: "builtin", checkedAt: limit.checkedAt } },
      agent: null,
      project: { compressAt: "100%", keepRecentTokens: 0, summaries: true, maxSummaryCostUsdPerChat: 0.05 },
      maxOutputTokens: { agent: null, project: 1024 },
    },
  };
  expect(ResolvedModelSchema.parse(model)).toEqual(model);
  expect(ResolvedModelSchema.parse({ ...model, context: { ...model.context, agent: false, project: null } }).context)
    .toMatchObject({ agent: false, project: null });
  for (const compressAt of ["0%", "101%", 0, -1, 1.5]) {
    expect(ResolvedModelSchema.safeParse({ ...model, context: { ...model.context, project: { compressAt } } }).success).toBe(false);
  }
  expect(ResolvedModelSchema.safeParse({ ...model, context: { ...model.context, project: { triggerTokens: 1000 } } }).success).toBe(false);
});

it("preserves per-level summary resolution with the agent-model connection, price, and limits shapes", () => {
  const agent = {
    id: "fixture/agent-summary", paidBy: "key",
    connection: { name: "fixture", level: "project", api: "openai", version: 1 },
    price: { input: 0.5, output: 1, cacheRead: 0.2 },
    limits: { output: { tokens: 512, source: "you", checkedAt: "2026-12-06" } },
  };
  const project = { id: "fixture/project-summary", paidBy: "credits", limits: {} };
  const model = {
    id: "fixture/agent", paidBy: "key", source: "agent",
    context: {
      limits: {}, maxOutputTokens: {},
      agent: { compressAt: "90%", prepareAt: 5000, summaryModel: agent.id, summaryInstructions: "Keep fixture labels." },
      project: { prepareAt: false, summaryModel: project.id },
      summaryModels: { agent, project },
    },
  };
  expect(ResolvedModelSchema.parse({ ...model, summaryModel: agent })).toEqual(model);
  expect(ResolvedModelSchema.safeParse({ ...model, context: { ...model.context, summaryModels: { agent: { id: agent.id } } } }).success).toBe(false);
  for (const policy of [{ prepareAt: "90%" }, { compressAt: 200, prepareAt: 210 }, { prepareAt: 0 },
    { summaryModel: " " }, { summaryInstructions: "x".repeat(4001) }]) {
    expect(ResolvedModelSchema.safeParse({ ...model, context: { ...model.context, agent: policy } }).success).toBe(false);
  }
});

it("preserves advertised model input capabilities and accepts an answer where they are unknown", () => {
  const base = { id: "scripted", paidBy: "key", source: "project" };
  expect(ResolvedModelSchema.parse(base)).toEqual(base);
  expect(ResolvedModelSchema.parse({ ...base, input: { image: true, pdf: false } }).input)
    .toEqual({ image: true, pdf: false });
});
