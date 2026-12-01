import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { addCommand } from "./workflow-commands.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "lw-cli-"));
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

it("little add workflow adds a workflow to the current project", async () => {
  const cwd = await tmp();
  await writeFile(join(cwd, "little-workflow.json"), JSON.stringify({ workflows: { alpha: "./workflows/alpha" } }));

  const code = await addCommand(["workflow", "beta"], { cwd, stdout: () => {} });

  expect(code).toBe(0);
  const manifest = JSON.parse(await readFile(join(cwd, "little-workflow.json"), "utf8"));
  expect(manifest.workflows).toMatchObject({
    alpha: "./workflows/alpha",
    beta: "./workflows/beta",
  });
});

it("little add workflow honors --dir for custom workflow roots", async () => {
  const cwd = await tmp();

  const code = await addCommand([
    "workflow",
    "beta",
    "--dir",
    "automation/workflows",
    "--provider",
    "deepseek",
    "--model",
    "deepseek-reasoner",
  ], { cwd, stdout: () => {} });

  expect(code).toBe(0);
  expect(await exists(join(cwd, "automation", "workflows", "beta", "workflow.ts"))).toBe(true);
  const workflowTs = await readFile(join(cwd, "automation", "workflows", "beta", "workflow.ts"), "utf8");
  expect(workflowTs).toContain('model: deepseek("deepseek-reasoner")');
  const manifest = JSON.parse(await readFile(join(cwd, "little-workflow.json"), "utf8"));
  expect(manifest.workflows.beta).toBe("./automation/workflows/beta");
});

it("little add harness --new-workflow creates both the new workflow and shim", async () => {
  const cwd = await tmp();

  const code = await addCommand([
    "harness",
    "--agent",
    "support",
    "--new-workflow",
    "beta",
    "--provider",
    "deepseek",
    "--model",
    "deepseek-reasoner",
  ], { cwd, stdout: () => {} });

  expect(code).toBe(0);
  expect(await exists(join(cwd, "workflows", "beta", "workflow.ts"))).toBe(true);
  expect(await exists(join(cwd, "agents", "support", "agent.ts"))).toBe(true);
  expect(await exists(join(cwd, "agents", "support", "workflows", "beta.ts"))).toBe(true);
});

it("little add harness rejects selecting and creating a workflow at the same time", async () => {
  const cwd = await tmp();
  let stderr = "";
  const code = await addCommand([
    "harness",
    "--workflow-name",
    "alpha",
    "--new-workflow",
    "beta",
  ], {
    cwd,
    stderr: (text) => { stderr += text; },
  });

  expect(code).toBe(1);
  expect(stderr).toMatch(/choose either --workflow-name or --new-workflow/i);
});

it("little add harness rejects --workflow <name> with a pointer to --workflow-name", async () => {
  const cwd = await tmp();
  let stderr = "";
  const code = await addCommand(["harness", "--workflow", "alpha"], { cwd, stderr: (text) => { stderr += text; } });

  expect(code).toBe(1);
  expect(stderr).toContain("--workflow-name <name>");
});
