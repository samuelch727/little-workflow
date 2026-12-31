import { Output, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { expect, it } from "vitest";
import { z } from "zod";
import { createHarness } from "../create-harness.js";
import { localHost } from "../local-host/index.js";
import { withTempDir } from "../test/temp.js";
import { generateHarness } from "./generate-harness.js";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
const anything = z.object({ kind: z.literal("v2"), data: z.json() });

/** What a turn sends to a model with this name: a tool's schema, and the answer's when it asks for one. */
async function sent(modelId: string, how: { shaped?: boolean; budget?: boolean } = {}) {
  let schemas = "";
  await withTempDir(async dataDir => {
    const model = new MockLanguageModelV3({
      provider: "test", modelId,
      doGenerate: async params => {
        const save = params.tools?.find(item => item.name === "save");
        schemas = JSON.stringify([save?.type === "function" && save.inputSchema, params.responseFormat?.type === "json" && params.responseFormat.schema]);
        return { content: [{ type: "text", text: '{"kind":"v2","data":{}}' }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
      },
    });
    const harness = createHarness({
      host: localHost({ dataDir, sandbox: "in-process" }), model,
      tools: { save: tool({ description: "Save", inputSchema: anything, execute: async () => "ok" }) },
      ...(how.budget ? { turnLimits: { accounting: "logical-turn" as const, maxSteps: 2 } } : {}),
    });
    const result = await generateHarness({ harness, session: "s", prompt: "Save it.", ...(how.shaped ? { output: Output.object({ schema: anything }) } : {}) });
    expect(result.status).toBe("completed");
  });
  return schemas;
}
/** A part that takes any value and refers to itself, which Google refuses. */
const loop = /"additionalProperties":\{"\$ref":"[^"]+__schema\d+"\}/u;

it("gives Gemini a tool that takes any value without the loop it refuses, whoever serves it", async () => {
  expect(await sent("claude-sonnet-5-6")).toMatch(loop);
  for (const modelId of ["gemini-3.8-flash", "google/gemini-3.8-flash", "vertex/google/gemini-4-hydrogen"]) {
    const schemas = await sent(modelId);
    expect(schemas).not.toMatch(loop);
    expect(schemas).toContain('"kind":{"type":"string","enum":["v2"]}');
  }
});

it("does the same for an answer's schema and in a turn with a saved budget", async () => {
  const shaped = await sent("gemini-3.8-flash", { shaped: true });
  expect(shaped).not.toMatch(loop);
  expect(shaped).toContain("__schema0__3");
  expect(await sent("gemini-3.8-flash", { budget: true })).not.toMatch(loop);
});
