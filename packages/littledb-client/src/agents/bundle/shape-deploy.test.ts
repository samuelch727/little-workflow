import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../../test/cli-bundle-timeout.js";
import { main } from "../../cli/main.js";

it("sends Harness input types and adapted workflows in the deploy manifest", async () => {
  const folder = await mkdtemp(join(process.cwd(), ".fixture-shape-deploy-"));
  const received = vi.fn(async (target: string, init: RequestInit) => {
    expect(new URL(target).pathname).toBe("/v1/agents/shaped/deployments");
    expect(init.method).toBe("POST");
    return Response.json({
      deployment: { number: 1 }, branch: { url: "http://agent.test/dev", production: false },
      productionUrl: "http://agent.test", agent: { productionBranch: "main", production: null },
    });
  });

  try {
    await mkdir(join(folder, "workflows"));
    await writeFile(join(folder, "agent.ts"), `
      import { createHarness, virtualHost } from "@little-stack/harness";
      import { Output } from "ai";
      import { z } from "zod";
      export default createHarness({
        host: virtualHost(), model: {} as never,
        inputTypes: { list: {
          description: "List answers.", inputSchema: z.object({ query: z.string() }),
          output: Output.array({ element: z.string() }),
        } },
      });
    `);
    await writeFile(join(folder, "workflows/report.ts"), `
      import { asHarnessWorkflow, defineWorkflow } from "@little-stack/workflow";
      import { z } from "zod";
      const workflow = defineWorkflow({
        id: "report", input: z.object({ topic: z.string() }), output: z.object({ count: z.number() }),
        plan: { steps: [] },
      });
      export default asHarnessWorkflow(workflow, { definitionIdentity: "sha256:fixture" });
    `);

    vi.stubEnv("LITTLEDB_AGENTS_URL", "http://agents.test");
    vi.stubGlobal("fetch", received);
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      await main(["deploy", folder, "--branch", "dev", "--name", "shaped", "--no-source", "--key", "ldb_fixture"]);
      expect(received).toHaveBeenCalledOnce();
      const [, init] = received.mock.calls[0]!;
      expect(JSON.parse(init.body as string)).toMatchObject({
        branch: "dev",
        manifest: {
          shapes: {
            harness: { list: { input: { properties: { query: { type: "string" } } }, output: { type: "array", items: { type: "string" } } } },
            workflows: { report: { input: { properties: { topic: { type: "string" } } }, output: { properties: { count: { type: "number" } } } } },
          },
        },
      });
    } finally {
      output.mockRestore();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
