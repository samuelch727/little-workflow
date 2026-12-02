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
