import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHarness, generateHarness, safeToolGate, virtualHost } from "@little-stack/harness";
import type { ToolSet } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, expect, it } from "vitest";
import { bundleAgent } from "./index.js";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map(folder => rm(folder, { recursive: true, force: true })));
});

async function fixture() {
  const folder = await mkdtemp(join(process.cwd(), ".fixture-tool-mocks-"));
  folders.push(folder);
  await mkdir(join(folder, "tools"));
  await writeFile(join(folder, "agent.ts"), `
    import { createHarness, virtualHost } from "@little-stack/harness";
    export const network = { hosts: [] };
    export default createHarness({ host: virtualHost(), model: {} as never });
  `);
  return folder;
}

const refund = `
  import { withEffect, withMock } from "@little-stack/harness";
  import { jsonSchema, tool } from "ai";
  const refund = tool({ inputSchema: jsonSchema({ type: "object" }), execute: () => "live" });
  export default withMock(withEffect(refund, "write"), () => "inline");
`;

it.each(["ts", "cjs", "cts"])("inspects one tool and uses its .mock.%s in the emitted deployment bundle", async ext => {
  const folder = await fixture();
  const sibling = join(folder, `tools/refund.mock.${ext}`);
  await writeFile(join(folder, "tools/refund.ts"), refund);
  const declaration = ext === "ts" ? "export default" : "module.exports =";
  await writeFile(sibling, `${declaration} (_, { world }) => { world.refunded = true; return "mock-refund"; };`);
  const { manifest, bundle, inputs } = await bundleAgent(folder);
  expect(manifest.tools).toMatchObject([{ name: "refund", kind: "server", effect: "write" }]);
  expect(manifest.network).toEqual({ hosts: [] });
  expect(inputs).toContain(sibling);

  // Supply the shared modules locally, as the deployment runtime would.
  await writeFile(join(folder, "lib-harness.js"), 'export * from "@little-stack/harness";');
  await writeFile(join(folder, "lib-ai.js"), 'export * from "ai";');
  const file = join(folder, "agent.mjs");
  await writeFile(file, bundle);
  const { tools } = (await import(pathToFileURL(file).href)).default as { tools: ToolSet };
  expect(Object.keys(tools)).toEqual(["refund"]);
  const model = new MockLanguageModelV3({
    provider: "synthetic", modelId: "fixture",
    doGenerate: async ({ prompt }) => {
      const done = prompt.some(message => message.role === "tool");
      return {
        finishReason: { unified: done ? "stop" : "tool-calls", raw: undefined }, warnings: [],
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        content: done ? [{ type: "text", text: "Done." }]
          : [{ type: "tool-call", toolCallId: "fixture", toolName: "refund", input: "{}" }],
      };
    },
  });
  const world = {};
  const harness = createHarness({ host: virtualHost(), runtime: { bash: false }, model, tools });
  await generateHarness({ harness, prompt: "Refund.", toolGate: safeToolGate({ world }) });
  expect(world).toEqual({ refunded: true });
  expect(JSON.stringify(model.doGenerateCalls[1]?.prompt)).toContain("mock-refund");
});

it("rejects orphaned and invalid mock files during bundling", async () => {
  const folder = await fixture();
  await writeFile(join(folder, "tools/refund.mock.mts"), "export default 42;");
  await expect(bundleAgent(folder)).rejects.toThrow("refund.mock.mts");
  await writeFile(join(folder, "tools/refund.ts"), refund);
  await expect(bundleAgent(folder)).rejects.toThrow("refund.mock.mts");
});
