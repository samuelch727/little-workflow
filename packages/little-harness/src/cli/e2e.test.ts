import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCli } from "../cli-core.js";
import { discoverTools, loadWorkspace } from "../workspace/index.js";
import { initWorkspace } from "./agent-scaffold.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp() {
  const d = await mkdtemp(join(tmpdir(), "lh-e2e-"));
  await symlink(
    join(process.cwd(), "node_modules"),
    join(d, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  dirs.push(d);
  return d;
}

it("initWorkspace creates an agent with a discoverable echo tool", async () => {
  const root = await tmp();
  await initWorkspace(root);
  const { agents } = await loadWorkspace(root);
  expect(agents.map((a) => a.name)).toContain("support");
  const support = agents.find((a) => a.name === "support")!;
  const tools = await discoverTools(support.dir);
  expect(Object.keys(tools)).toContain("echo");
});

it("runCli dispatches `new` and scaffolds the agent", async () => {
  const root = await tmp();
  const code = await runCli(["new", "billing"], { cwd: root, stdout: () => {} });
  expect(code).toBe(0);
  const { agents } = await loadWorkspace(root);
  expect(agents.map((a) => a.name)).toContain("billing");
});

it("runCli rejects the retired init command without creating a project", async () => {
  const root = await tmp();
  let error = "";
  const code = await runCli(["init", "support-agents"], {
    cwd: root,
    stderr: text => { error += text; },
  });
  expect(code).toBe(1);
  expect(error.trim()).toBe("Unknown command: init");
  expect(await readdir(root)).toEqual(["node_modules"]);
});

it("runCli --help lists the agent commands", async () => {
  let out = "";
  await runCli(["--help"], { stdout: (t) => { out += t; } });
  expect(out).not.toContain("init [name]");
  for (const cmd of ["new <name>", "test <name>", "connectors <name>"]) expect(out).toContain(cmd);
});
