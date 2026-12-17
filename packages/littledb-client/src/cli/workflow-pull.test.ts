import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadWorkflow } from "@little-stack/workflow";
import { getWorkflowDefinitionSnapshot } from "@little-stack/workflow/internals";
import { afterEach, expect, test, vi } from "vitest";
import { main } from "./main.js";

const directoryPrefix = join(tmpdir(), "littledb-workflow-pull-");
const flags = ["--url", "https://workflow.invalid", "--key", "ldbm_fixture", "--project", "fixture"];
const plan = {
  lwir: { steps: [{ id: "example", uses: "tool.call" }] },
  hash: "synthetic-fixture",
};
const output = {
  type: "object",
  required: ["summary"],
  properties: { summary: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
  additionalProperties: false,
};
const snapshot = { format: 1, slug: "fixture", versionId: "ver_fixture", plan };

afterEach(() => vi.unstubAllGlobals());

test("pulls a hosted workflow and its output type using a fake transport", async () => {
  const folder = await mkdtemp(directoryPrefix);
  const fetch = vi.fn(async () => Response.json({
    ...snapshot,
    source: "hosted",
    goal: "Summarize one sample.",
    instructions: "Use the sample.\nKeep it short.",
    input: {},
    output,
    models: { default: "synthetic/default", planner: "synthetic/planner" },
  }));
  vi.stubGlobal("fetch", fetch);
  try {
    await main(["pull", "fixture", folder, "--types", ...flags]);
    expect(fetch).toHaveBeenCalledWith("https://workflow.invalid/v1/workflows/fixture/pull", expect.objectContaining({ method: "GET" }));
    expect((await readdir(folder)).sort()).toEqual(["plan.json", "workflow-output.d.ts", "workflow.ts"]);
    expect(JSON.parse(await readFile(join(folder, "plan.json"), "utf8"))).toEqual(plan);
    const source = await readFile(join(folder, "workflow.ts"), "utf8");
    expect(source).toContain("const input = {} as const;");
    expect(source).toContain('description: "Summarize one sample."');
    expect(source).toContain('policy: "Use the sample.\\nKeep it short."');
    expect(source).not.toContain("tool.call");
    const types = await readFile(join(folder, "workflow-output.d.ts"), "utf8");
    expect(types).toContain('export type WorkflowRunOutput = { "summary": string; "tags"?: Array<string> };');
    expect(types).toContain('readonly "fixture": WorkflowRunOutput;');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("adds the live plan and guidance beside coded workflow source", async () => {
  const folder = await mkdtemp(directoryPrefix);
  vi.stubGlobal("fetch", async () => Response.json({
    ...snapshot,
    source: "code",
    instructions: "Use the version's guidance.",
  }));
  try {
    await writeFile(join(folder, "workflow.ts"), "// User-authored source\n");
    await main(["pull", "fixture", folder, "--workflow", ...flags]);
    expect(await readFile(join(folder, "workflow.ts"), "utf8")).toBe("// User-authored source\n");
    expect(await readFile(join(folder, "instructions.md"), "utf8")).toBe("Use the version's guidance.");
    expect(JSON.parse(await readFile(join(folder, "plan.json"), "utf8"))).toEqual(plan);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("pull follows JSON Pointer field order in source and generated types", async () => {
  const folder = await mkdtemp(directoryPrefix);
  const string = { type: "string" };
  vi.stubGlobal("fetch", async () => Response.json({
    ...snapshot,
    source: "hosted",
    goal: "Show named fields.",
    models: { default: "synthetic/default" },
    input: { type: "object", properties: { other: string, selected: string } },
    output: {
      type: "object",
      properties: {
        "group/~": { type: "object", properties: { zero: string, last: string, first: string } },
        left: string,
        right: string,
      },
    },
    layout: {
      input: { "": ["selected"] },
      output: { "": ["right", "unknown", "group/~", "right"], "/properties/group~1~0": ["first"] },
    },
  }));
  try {
    await main(["pull", "fixture", folder, "--types", ...flags]);
    const source = await readFile(join(folder, "workflow.ts"), "utf8");
    const types = await readFile(join(folder, "workflow-output.d.ts"), "utf8");
    expect(source.indexOf('"selected"')).toBeLessThan(source.indexOf('"other"'));
    for (const text of [source, types]) {
      expect(text.indexOf('"right"')).toBeLessThan(text.indexOf('"group/~"'));
      expect(text.indexOf('"first"')).toBeLessThan(text.indexOf('"zero"'));
      expect(text.indexOf('"zero"')).toBeLessThan(text.indexOf('"last"'));
      expect(text.indexOf('"last"')).toBeLessThan(text.indexOf('"left"'));
      expect(text.match(/"right"/g)).toHaveLength(1);
    }
    expect(JSON.parse(await readFile(join(folder, "plan.json"), "utf8"))).toEqual(plan);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("an unedited hosted workflow pull preserves the declared input and output shapes", async () => {
  // Resolve the generated workflow's package imports the same way as an authored workflow.
  const folder = await mkdtemp(fileURLToPath(new URL("../../.workflow-pull-", import.meta.url)));
  const input = {
    type: "object",
    description: "Classify a support ticket.",
    properties: {
      category: { type: "string", enum: ["billing", "technical"] },
      ticket: {
        type: "object",
        properties: { subject: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
        required: ["subject"],
      },
    },
    required: ["ticket", "category"],
  };
  const output = {
    type: "object",
    description: "Routing details and evidence.",
    properties: {
      priority: { type: "string", enum: ["normal", "urgent"] },
      evidence: { type: "object", additionalProperties: { type: "string", description: "Evidence for this key." } },
      routing: {
        type: "object",
        properties: {
          team: { type: "string" },
          alternatives: { type: "array", items: { type: "string" } },
        },
        required: ["team"],
      },
    },
    required: ["routing", "priority"],
    additionalProperties: false,
  };
  vi.stubGlobal("fetch", async () => Response.json({
    ...snapshot,
    source: "hosted",
    goal: "Route a support ticket.",
    models: { default: "synthetic/default" },
    input,
    output,
    layout: { input: { "": ["ticket"] }, output: { "/properties/routing": ["alternatives"] } },
  }));
  try {
    await main(["pull", "fixture", folder, "--workflow", ...flags]);
    const { workflow } = await loadWorkflow(folder);
    const original = getWorkflowDefinitionSnapshot({
      id: snapshot.slug,
      inputSchema: input,
      output: { kind: "json", schema: output },
    });
    const pulled = getWorkflowDefinitionSnapshot(workflow);
    expect({ input: pulled.inputSchemaHash, output: pulled.outputSchemaHash }).toEqual({
      input: original.inputSchemaHash,
      output: original.outputSchemaHash,
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
