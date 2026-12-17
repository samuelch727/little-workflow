import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";
import type { AgentManifest } from "../agents/protocol.js";
import { shapeHash } from "../output-shape.js";
import { checkShapes } from "./check-shapes.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const shapeModule = new URL("../../dist/output-shape.js", import.meta.url).href;
const exec = promisify(execFile);
let folder: string;
let transport: string;

beforeAll(async () => {
  folder = await mkdtemp(join(process.cwd(), ".fixture-shape-check-"));
  transport = join(folder, "fake-fetch.mjs");
  await mkdir(join(folder, "workflows"));
  await Promise.all([
    writeFile(join(folder, "agent.ts"), `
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
    `),
    writeFile(join(folder, "workflows/on-disk.ts"), `
      import { asHarnessWorkflow, defineWorkflow } from "@little-stack/workflow";
      import { z } from "zod";
      const workflow = defineWorkflow({
        id: "reports.daily", input: z.object({ topic: z.string() }), output: z.object({ count: z.number() }),
        plan: { steps: [] },
      });
      export default asHarnessWorkflow(workflow, { definitionIdentity: "sha256:fixture" });
    `),
    writeFile(transport, `
      import assert from "node:assert/strict";
      import { shapeHash } from ${JSON.stringify(shapeModule)};
      globalThis.fetch = async (url, init) => {
        assert.equal(url, "http://littledb.test/v1/output-shapes/check");
        assert.equal(init.method, "POST");
        const headers = new Headers(init.headers);
        assert.equal(headers.get("authorization"), "Bearer ldbm_shape_fixture");
        assert.equal(headers.get("x-littledb-project"), "sandbox");
        const { subjects } = JSON.parse(init.body);
        assert.deepEqual(subjects.map(row => [row.subject, Object.keys(row.shapes)]), [
          ["harness:deployed-name", ["list"]], ["workflow:reports.daily", ["workflow"]],
        ]);
        assert.deepEqual(subjects[0].shapes.list.output, { type: "array", items: { type: "string" } });
        assert.deepEqual(subjects[1].shapes.workflow.input.properties.topic, { type: "string" });
        const breaking = process.env.S2A_SHAPE_FIXTURE === "breaking";
        const results = [];
        for (const { subject, shapes } of subjects) {
          for (const [key, pair] of Object.entries(shapes)) {
            for (const [side, schema] of Object.entries(pair)) {
              const localHash = shapeHash(schema);
              const result = { subject, key, side, localHash, productionHash: localHash,
                kind: "same", differences: [], affectedTests: [], affectedEvals: [] };
              if (key === "list" && side === "output") {
                Object.assign(result, { kind: "compatible", productionHash: shapeHash(true),
                  differences: [{ path: "/items", change: "description_changed" }] });
              }
              if (breaking && key === "list" && side === "input") {
                Object.assign(result, { kind: "breaking", productionHash: shapeHash(true),
                  differences: [{ path: "/query", change: "added_required" }],
                  affectedTests: [{ datasetId: "inbox", itemId: "old-query" }] });
              }
              if (key === "workflow" && side === "output") {
                if (breaking) Object.assign(result, { kind: "breaking", productionHash: shapeHash(true),
                  differences: [{ path: "/removed~1field", change: "removed" }],
                  affectedTests: [{ datasetId: "reports", itemId: "old-report" }],
                  affectedEvals: [{ evaluatorId: "report-rubric", removedPaths: ["/removed~1field"] }] });
                else Object.assign(result, { kind: "unknown", productionHash: null, reason: "subject_unknown" });
              }
              results.push(result);
            }
          }
        }
        return Response.json({ results });
      };
    `),
  ]);
});

afterAll(async () => {
  if (folder !== undefined) await rm(folder, { recursive: true, force: true });
});

it.each([
  { fixture: "breaking", strict: false, expectedCode: 0 },
  { fixture: "breaking", strict: true, expectedCode: 1 },
  { fixture: "nonbreaking", strict: true, expectedCode: 0 },
])("checks shapes with $fixture results and strict mode $strict", async ({ fixture, strict, expectedCode }) => {
  const result = await exec(process.execPath, [
    "--import", transport, cli, "check", folder, "--url", "http://littledb.test",
    "--key", "ldbm_shape_fixture", "--project", "sandbox", "--name", "deployed-name",
    ...(strict ? ["--fail-on-breaking"] : []),
  ], {
    env: { ...process.env, S2A_SHAPE_FIXTURE: fixture },
  }).then(
    output => ({ code: 0, ...output }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );
  expect(result.stderr).toBe("");
  expect(result.code).toBe(expectedCode);
  expect(result.stdout).toContain('harness:deployed-name "list" output: compatible');
  expect(result.stdout).toContain('workflow:reports.daily "workflow" input: same');
  expect(result.stdout).toContain('"/items": description_changed');
  if (fixture === "breaking") {
    expect(result.stdout).toContain('harness:deployed-name "list" input: breaking');
    expect(result.stdout).toContain('"/query": added_required');
    expect(result.stdout).toContain('Affected test: dataset "inbox", item "old-query"');
    expect(result.stdout).toContain('Affected test: dataset "reports", item "old-report"');
    expect(result.stdout).toContain('Affected eval: "report-rubric" ("/removed~1field")');
  } else {
    expect(result.stdout).toContain('workflow:reports.daily "workflow" output: unknown (subject_unknown)');
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

const manifest: AgentManifest = {
  format: 1, tools: [], skills: [], schedules: [], workflows: [], instructions: false, sdk: {}, files: {},
};
it("checks an empty folder without asking the service", async () => {
  const compare = vi.fn();
  const write = vi.fn();
  await expect(checkShapes({ name: "empty", manifest }, compare, write)).resolves.toBe(false);
  expect(compare).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledWith("No declared shapes to check.");
});

it("refuses an incomplete result rather than passing an unverified shape", async () => {
  const bundle = { name: "agent", manifest: { ...manifest, shapes: { harness: { chat: { input: true, output: false } } } } };
  const compare = async () => ({
    results: [{
      subject: "harness:agent", key: "chat", side: "input", localHash: shapeHash(true), productionHash: shapeHash(true),
      kind: "same", differences: [], affectedTests: [], affectedEvals: [],
    }],
  });
  await expect(checkShapes(bundle, compare, vi.fn())).rejects.toThrow("did not return every requested shape comparison");
});
