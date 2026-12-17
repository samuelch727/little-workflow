import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { build } from "esbuild";
import { expect, test } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";
import { workerdBuildOptions, workerdBuiltins, workerdJustBash } from "../agents/bundle/plugins.js";

test("the published workflow entry bundles and runs a synthetic workflow on workerd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workflow-workerd-"));
  try {
    const require = createRequire(import.meta.url);
    const { metafile } = await build({
      ...workerdBuildOptions(),
      stdin: {
        resolveDir: dirname(require.resolve("@little-stack/workflow/package.json")),
        contents: `
          import { InMemoryFs } from "just-bash/browser";
          import { defineWorkflow, runWorkflow, virtualWorld } from "@little-stack/workflow/workerd";
          export default { async test() {
            const fs = new InMemoryFs();
            const workflow = defineWorkflow({
              id: "fixture",
              input: {},
              tools: { echo: { execute: async (input, options) => {
                if (options.idempotencyKey !== "run_worker_fixture:echo") throw new Error("Unexpected tool key");
                return input;
              } } },
              plan: { steps: [{
                id: "echo", uses: "tool.call", with: { tool: "echo" },
                output: { mode: "json", schema: true },
              }] },
            });
            const world = virtualWorld({ fs });
            const runId = "run_worker_fixture";
            const paused = await runWorkflow(workflow, ["fixture"], { world, runId, beforeStep: () => "pause" });
            if (paused.status !== "paused") throw new Error("Expected a paused result");
            const result = await runWorkflow(workflow, ["fixture"], { world: virtualWorld({ fs }), runId });
            if (result.output?.[0] !== "fixture") throw new Error("Unexpected workflow output");
          } };`,
      },
      outfile: join(dir, "worker.js"),
      plugins: [workerdBuiltins(), workerdJustBash()],
      metafile: true,
    });
    const bundled = [
      ...Object.keys(metafile?.inputs ?? {}),
      ...Object.values(metafile?.outputs ?? {}).flatMap(output => output.imports.map(entry => entry.path)),
    ];
    expect(bundled.join("\n")).not.toMatch(/better-sqlite3|event-storage-sqlite|node:child_process|\/jiti\//u);
    await writeFile(join(dir, "test.capnp"), `
      using Workerd = import "/workerd/workerd.capnp";
      const config :Workerd.Config = (
        services = [(name = "workflow", worker = (
          modules = [(name = "worker.js", esModule = embed "worker.js")],
          compatibilityDate = "2026-10-01",
        ))],
      );
    `);
    const workerd = require("workerd").default as string;
    execFileSync(workerd, ["test", join(dir, "test.capnp")], { stdio: "pipe", timeout: 15_000 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
