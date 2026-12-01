import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  addHarnessToWorkflowProject,
  addWorkflowToProject,
} from "./workflow-scaffold.js";
import { scaffoldDependencyVersions } from "@little-stack/harness/scaffold";
import packageManifest from "../../package.json" with { type: "json" };

const littleWorkflowVersion = packageManifest.version;

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "lw-scaffold-"));
  dirs.push(dir);
  return dir;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

it("addWorkflowToProject writes a workflow folder and updates little-workflow.json", async () => {
  const root = await tmp();
  await writeFile(join(root, "package.json"), `${JSON.stringify({ type: "module", private: true })}\n`);

  await addWorkflowToProject(root, {
    workflowName: "ticket-triage",
    provider: "openai",
    model: "gpt-5.2",
  });

  expect(await exists(join(root, "workflows", "ticket-triage", "workflow.ts"))).toBe(true);
  const manifest = JSON.parse(await readFile(join(root, "little-workflow.json"), "utf8"));
  expect(manifest.workflows["ticket-triage"]).toBe("./workflows/ticket-triage");
});

it("addWorkflowToProject refuses to clobber an existing workflow without force", async () => {
  const root = await tmp();
  await mkdir(join(root, "workflows", "ticket-triage"), { recursive: true });
  await writeFile(join(root, "workflows", "ticket-triage", "README.md"), "# existing\n");

  await expect(addWorkflowToProject(root, { workflowName: "ticket-triage" }))
    .rejects.toThrow(/already exists/i);
});

it("addWorkflowToProject refuses to clobber a manifest entry at a different path without force", async () => {
  const root = await tmp();
  await addWorkflowToProject(root, { workflowName: "foo", dir: "custom" });
  const before = JSON.parse(await readFile(join(root, "little-workflow.json"), "utf8"));
  expect(before.workflows.foo).toBe("./custom/foo");

  await expect(addWorkflowToProject(root, { workflowName: "foo" }))
    .rejects.toThrow(/already registered|already exists/i);

  const after = JSON.parse(await readFile(join(root, "little-workflow.json"), "utf8"));
  expect(after.workflows.foo).toBe("./custom/foo");
});

it("addHarnessToWorkflowProject can create a new workflow and shim in the current project", async () => {
  const root = await tmp();
  await writeFile(join(root, "package.json"), `${JSON.stringify({ type: "module", private: true })}\n`);

  await addHarnessToWorkflowProject(root, {
    agentName: "support",
    newWorkflowName: "candidate-review",
    provider: "deepseek",
    model: "deepseek-reasoner",
  });

  expect(await exists(join(root, "workflows", "candidate-review", "workflow.ts"))).toBe(true);
  expect(await exists(join(root, "agents", "support", "workflows", "candidate-review.ts"))).toBe(true);
});

it("addHarnessToWorkflowProject uses manifest paths for existing workflow shims", async () => {
  const root = await tmp();
  await writeFile(join(root, "package.json"), `${JSON.stringify({ type: "module", private: true })}\n`);
  await addWorkflowToProject(root, {
    workflowName: "beta",
    dir: "automation/workflows",
    provider: "deepseek",
    model: "deepseek-reasoner",
  });

  await addHarnessToWorkflowProject(root, {
    agentName: "support",
    workflowName: "beta",
    provider: "deepseek",
    model: "deepseek-reasoner",
  });

  const shim = await readFile(join(root, "agents", "support", "workflows", "beta.ts"), "utf8");
  expect(shim).toContain('new URL("../../../automation/workflows/beta", import.meta.url)');
});

it("addHarnessToWorkflowProject does not clobber an existing agent without force", async () => {
  const root = await tmp();
  await addWorkflowToProject(root, { workflowName: "alpha" });
  await mkdir(join(root, "agents", "support"), { recursive: true });
  await writeFile(join(root, "agents", "support", "agent.ts"), "// keep me\n");

  await addHarnessToWorkflowProject(root, {
    agentName: "support",
    workflowName: "alpha",
  });

  expect(await readFile(join(root, "agents", "support", "agent.ts"), "utf8")).toBe("// keep me\n");
});

it("addHarnessToWorkflowProject honors an existing custom harness agents root", async () => {
  const root = await tmp();
  await addWorkflowToProject(root, { workflowName: "alpha" });
  await writeFile(join(root, "little-harness.json"), `${JSON.stringify({ agents: "custom-agents" })}\n`);

  await addHarnessToWorkflowProject(root, {
    agentName: "support",
    workflowName: "alpha",
  });

  expect(await exists(join(root, "custom-agents", "support", "agent.ts"))).toBe(true);
  expect(await exists(join(root, "custom-agents", "support", "workflows", "alpha.ts"))).toBe(true);
  expect(await exists(join(root, "agents", "support", "agent.ts"))).toBe(false);
});

it("addWorkflowToProject rejects workflow directories outside the project root", async () => {
  const root = await tmp();

  await expect(addWorkflowToProject(root, {
    workflowName: "outside",
    dir: "../outside",
  })).rejects.toThrow(/escapes/i);
});

it("addHarnessToWorkflowProject fails for an unknown existing workflow", async () => {
  const root = await tmp();
  await writeFile(join(root, "little-workflow.json"), `${JSON.stringify({ workflows: {} })}\n`);

  await expect(addHarnessToWorkflowProject(root, {
    agentName: "support",
    workflowName: "missing",
  })).rejects.toThrow(/unknown workflow/i);
});
