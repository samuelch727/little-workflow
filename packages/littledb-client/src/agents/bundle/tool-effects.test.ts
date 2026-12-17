import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../../test/cli-bundle-timeout.js";
import { main } from "../../cli/main.js";
import type { AgentManifest } from "../protocol.js";
import { bundleAgent } from "./index.js";

it("lists declared effects and warns once for undeclared server tools on build and deploy dry-run", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".fixture-tool-effects-"));
  try {
    await writeFile(join(directory, "agent.ts"), `
      import { createHarness, virtualHost } from "@little-stack/harness";
      export default createHarness({ host: virtualHost(), model: {} as never });
    `);
    await mkdir(join(directory, "tools"));
    const fixtureTool = (effect: "read" | "write" | "once" | undefined) => `
      import { tool, jsonSchema } from "ai";
      import { once, withEffect } from "@little-stack/harness";
      const fixture = tool({ inputSchema: jsonSchema({ type: "object" }), execute: () => "fixture" });
      export default ${effect === undefined ? "fixture" : effect === "once" ? "once(fixture)" : `withEffect(fixture, ${JSON.stringify(effect)})`};
    `;
    await Promise.all([
      writeFile(join(directory, "tools/catalog.ts"), fixtureTool("read")),
      writeFile(join(directory, "tools/record.ts"), fixtureTool("write")),
      writeFile(join(directory, "tools/replay.ts"), fixtureTool("once")),
      writeFile(join(directory, "tools/show.ts"), `
        import { tool, jsonSchema } from "ai";
        export default tool({ inputSchema: jsonSchema({ type: "object" }) });
      `),
      writeFile(join(directory, "tools/undeclared.ts"), fixtureTool(undefined)),
    ]);

    const { manifest } = await bundleAgent(directory);
    expect(manifest.tools.map(({ inputSchema: _schema, ...entry }) => entry)).toEqual([
      { name: "catalog", kind: "server", effect: "read" },
      { name: "record", kind: "server", effect: "write" },
      { name: "replay", kind: "server", effect: "write" },
      { name: "show", kind: "client" },
      { name: "undeclared", kind: "server" },
    ]);
    expect(manifest.tools.at(-1)).not.toHaveProperty("effect");

    const run = async (...args: string[]) => {
      const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      try {
        await main(args);
        return output.mock.calls.map(([chunk]) => String(chunk)).join("");
      } finally {
        output.mockRestore();
      }
    };
    const stdout = await run("build", directory);
    expect(stdout.split("\n")).toContain("tools: catalog (read), record (write), replay (write), show (client), undeclared");
    const warn = (output: string) => output.split("\n").filter((line) => line.includes("Server tools with no declared effect"));
    expect(warn(stdout)).toEqual([
      "warning: Server tools with no declared effect: undeclared. Guarded experiments will not run them until marked with withEffect.",
    ]);
    const dryRun = await run("deploy", directory, "--dry-run", "--branch", "fixture");
    expect(warn(dryRun)).toEqual(warn(stdout));

    await writeFile(join(directory, "tools/undeclared.ts"), fixtureTool("read"));
    expect(warn(await run("build", directory))).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

it("decodes a format-1 manifest written without effects", () => {
  const oldManifest: AgentManifest = {
    format: 1,
    tools: [{ name: "catalog", kind: "server" }, { name: "show", kind: "client" }],
    skills: [], schedules: [], workflows: [], instructions: false, sdk: {}, files: {},
  };
  const decoded: AgentManifest = JSON.parse(JSON.stringify(oldManifest));
  expect(decoded).toEqual(oldManifest);
  expect(decoded.tools.map((tool) => tool.effect ?? "unknown")).toEqual(["unknown", "unknown"]);
});
