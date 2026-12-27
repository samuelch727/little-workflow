import { execFileSync } from "node:child_process";
import { access, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./main.js";
import { bundleWorkspace, validateWorkspaceNames } from "../agents/bundle/workspace.js";
import { GitProvenance } from "./git.js";
import { evidenceFixture, gapKinds, runtimeResult } from "../test/provenance-gaps.js";

// Keep local login discovery independent of a developer's saved CLI credentials.
vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  const { join } = await import("node:path");
  return { ...actual, homedir: () => join(actual.tmpdir(), `agents-cli-no-login-${process.pid}`) };
});

const roots: string[] = [];
const fetch = vi.fn<typeof globalThis.fetch>();
const flags = ["--key", "ldbak_synthetic", "--branch", "dev", "--no-source"];
beforeEach(() => { vi.stubGlobal("fetch", fetch); vi.stubEnv("LITTLEDB_AGENTS_URL", "http://selfhost.local"); fetch.mockReset(); vi.spyOn(process.stdout, "write").mockImplementation(() => true); });
afterEach(async () => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function workspace(names = ["support", "research"]) {
  const root = await mkdtemp(join(tmpdir(), "agents-workspace-")); roots.push(root);
  for (const name of names) { await mkdir(join(root, name)); await writeFile(join(root, name, "agent.ts"), "export default { config: {} };\n"); }
  return root;
}
// Local fixtures must never invoke a developer's signing setup, global hooks or templates.
function fixtureGit(root: string, ...args: string[]) {
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(root, ".git", "test-no-hooks")}`, "-c", "user.name=Synthetic CI", "-c", "user.email=ci@example.com", ...args], {
    cwd: root, stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" },
  });
}
function deployed(name: string) { return Response.json({ deployment: { number: 1 }, branch: { url: `http://selfhost.local/c/${name}`, production: false }, productionUrl: `http://selfhost.local/c/${name}-main`, agent: { productionBranch: "main" } }); }
const output = () => vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");

async function deploymentBodies(root: string, all: boolean) {
  fetch.mockClear();
  await main(["deploy", all ? root : join(root, "support"), ...(all ? ["--all"] : []), ...flags]);
  return fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
}
const dirtyStates = (all: boolean, changed: boolean) => all ? [undefined, changed ? true : undefined, changed ? true : undefined] : [changed ? true : undefined];

describe("workspace deployment", () => {
  it.each(gapKinds.flatMap((kind) => [false, true].flatMap((staged) => [false, true].map((all) => [kind, staged, all] as const))))("does not infer clean from successful inputs: %s staged=%s workspace=%s", async (kind, staged, all) => {
    const fixture = await evidenceFixture(kind, ["support", "research"]);
    try {
      fetch.mockImplementation(async (url) => deployed(String(url).split("/").at(-2)!));
      const before = await deploymentBodies(fixture.root, all);
      for (const body of before) expect(await runtimeResult(body.bundle)).toBe("runtime v1");
      await fixture.change(staged);
      const after = await deploymentBodies(fixture.root, all);
      for (const body of after) {
        expect(await runtimeResult(body.bundle)).toBe("runtime v2");
        expect(body.git).not.toHaveProperty("dirty");
      }
    } finally { await fixture.dispose(); }
  });
  it.each([false, true])("tracks an ancestor package imports map used by shared sources (workspace=%s)", async (all) => {
    const root = await workspace(["support", "research", "isolated"]);
    const shared = join(root, "shared"); await mkdir(shared);
    for (const name of ["support", "research"]) await writeFile(join(root, name, "agent.ts"), 'import { value } from "../shared/entry.js"; export default { config: { system: value } };');
    await writeFile(join(shared, "entry.ts"), 'export { value } from "#model";');
    for (const [name, value] of [["a", "manifest v1"], ["b", "manifest v2"]]) await writeFile(join(shared, `model-${name}.ts`), `export const value = ${JSON.stringify(value)};`);
    const manifest = join(shared, "package.json");
    const mapping = (model: string) => JSON.stringify({ type: "module", imports: { "#model": `./model-${model}.ts` } });
    await writeFile(manifest, mapping("a"));
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "manifest fixture");
    fetch.mockImplementation(async (url) => deployed(String(url).split("/").at(-2)!));
    const before = await deploymentBodies(root, all);
    expect(before.map((body) => body.git.dirty)).toEqual(dirtyStates(all, false));
    await writeFile(manifest, mapping("b"));
    const after = await deploymentBodies(root, all);
    expect(after.filter((body) => body.bundle.includes("manifest v2"))).toHaveLength(all ? 2 : 1);
    expect(after.map((body) => body.git.dirty)).toEqual(dirtyStates(all, true));
  });
  it.each(["unstaged", "staged"].flatMap((stage) => [false, true].map((all) => [stage, all] as const)))("tracks a %s deletion of a searched ancestor config (workspace=%s)", async (stage, all) => {
    const root = await workspace(["support", "research", "isolated"]);
    const source = 'class Base { get value() { return "ancestor v1"; } set value(_value: string) {} } class Child extends Base { value = "ancestor v2"; } export default {config:{system:new Child().value}};';
    for (const name of ["support", "research"]) await writeFile(join(root, name, "agent.ts"), source);
    await writeFile(join(root, "isolated", "tsconfig.json"), "{}");
    const config = join(root, "tsconfig.json"); await writeFile(config, '{"compilerOptions":{"useDefineForClassFields":false}}');
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "config fixture");
    fetch.mockImplementation(async (url) => deployed(String(url).split("/").at(-2)!));
    const before = await deploymentBodies(root, all);
    expect(before.map((body) => body.git.dirty)).toEqual(dirtyStates(all, false));
    await rm(config); if (stage === "staged") fixtureGit(root, "add", "-u");
    const after = await deploymentBodies(root, all);
    const consumer = all ? 1 : 0;
    expect(after[consumer].bundle).not.toBe(before[consumer].bundle);
    const execute = async (bundle: string) => (await import(`data:text/javascript;base64,${Buffer.from(bundle).toString("base64")}`)).default.harness.config.system;
    expect(await execute(before[consumer].bundle)).toBe("ancestor v1");
    expect(await execute(after[consumer].bundle)).toBe("ancestor v2");
    expect(after.map((body) => body.git.dirty)).toEqual(dirtyStates(all, true));
  });
  it("omits dirtiness when a compiler configuration inheritance cannot be inspected", async () => {
    const root = await workspace(["support"]);
    await writeFile(join(root, "tsconfig.json"), '{"extends":"./missing-base.json"}');
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "config fixture");
    fetch.mockResolvedValue(deployed("support"));
    await main(["deploy", root, "--all", ...flags]);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).git).not.toHaveProperty("dirty");
    expect(output()).toContain("Git provenance is incomplete");
  });
  it.each([false, true])("tracks an advanced clean shared submodule's parent gitlink (workspace=%s)", async (all) => {
    const root = await workspace(["support", "research", "isolated"]); const backing = await workspace([]);
    await writeFile(join(backing, "package.json"), '{"type":"module"}');
    await writeFile(join(backing, "index.js"), 'export const value = "submodule v1";');
    fixtureGit(backing, "init", "--initial-branch=main", "--template="); fixtureGit(backing, "add", "."); fixtureGit(backing, "commit", "-m", "child fixture");
    for (const name of ["support", "research"]) await writeFile(join(root, name, "agent.ts"), 'import { value } from "../shared-module/index.js"; export default { config: { system: value } };');
    fixtureGit(root, "init", "--initial-branch=main", "--template=");
    fixtureGit(root, "-c", "protocol.file.allow=always", "submodule", "add", backing, "shared-module");
    fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "parent fixture");
    fixtureGit(root, "config", "submodule.shared-module.ignore", "all");
    fetch.mockImplementation(async (url) => deployed(String(url).split("/").at(-2)!));
    expect((await deploymentBodies(root, all)).map((body) => body.git.dirty)).toEqual(dirtyStates(all, false));
    const nested = join(root, "shared-module"); await writeFile(join(nested, "index.js"), 'export const value = "submodule v2";');
    fixtureGit(nested, "add", "."); fixtureGit(nested, "commit", "-m", "advance child without parent");
    expect(fixtureGit(nested, "status", "--porcelain").toString().trim()).toBe("");
    expect(fixtureGit(root, "status", "--porcelain", "--ignore-submodules=none").toString()).toContain("shared-module");
    const bodies = await deploymentBodies(root, all);
    expect(bodies.filter((body) => body.bundle.includes("submodule v2"))).toHaveLength(all ? 2 : 1);
    expect(bodies.map((body) => body.git.dirty)).toEqual(dirtyStates(all, true));
  });
  it.each(["root", "extends", "array", "package"].flatMap((kind) => [false, true].map((all) => [kind, all] as const)))("tracks effective compiler config %s (workspace=%s)", async (kind, all) => {
    const root = await workspace(["support", "research", "isolated"]);
    for (const name of ["support", "research"]) await writeFile(join(root, name, "agent.ts"), 'import { value } from "fixture-model"; export default { config: { system: value } };');
    await writeFile(join(root, "isolated", "tsconfig.json"), "{}");
    await writeFile(join(root, "model-a.ts"), 'export const value = "configuration v1";');
    await writeFile(join(root, "model-b.ts"), 'export const value = "configuration v2";');
    const configDir = kind === "package" ? join(root, "node_modules", "@fixture", "tsconfig") : join(root, "config");
    await mkdir(configDir, { recursive: true });
    const config = kind === "root" ? join(root, "tsconfig.json") : join(configDir, "base.json");
    const mapping = (file: string) => JSON.stringify({ compilerOptions: { paths: { "fixture-model": [relative(dirname(config), join(root, file)).split(sep).join("/").replace(/^(?!\.)/, "./")] } } });
    await writeFile(config, mapping("model-a.ts"));
    if (kind !== "root") {
      await writeFile(join(configDir, "strict.json"), '{"compilerOptions":{"strict":true}}');
      if (kind === "package") await writeFile(join(configDir, "package.json"), '{"exports":{"./base":"./base.json"}}');
      await writeFile(join(root, "tsconfig.json"), JSON.stringify({ extends: kind === "package" ? "@fixture/tsconfig/base" : kind === "array" ? ["./config/strict.json", "./config/base.json"] : "./config/base.json" }));
    }
    await writeFile(join(root, "unrelated-config.json"), "{}");
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "config fixture");
    await writeFile(join(root, "unrelated-config.json"), '{"unrelated":true}');
    fetch.mockImplementation(async (url) => deployed(String(url).split("/").at(-2)!));
    expect((await deploymentBodies(root, all)).map((body) => body.git.dirty)).toEqual(dirtyStates(all, false));
    await writeFile(config, mapping("model-b.ts"));
    const bodies = await deploymentBodies(root, all);
    expect(bodies.filter((body) => body.bundle.includes("configuration v2"))).toHaveLength(all ? 2 : 1);
    expect(bodies.map((body) => body.git.dirty)).toEqual(dirtyStates(all, true));
  });
  it.each(["file", "directory-chain", "embedded-text"].flatMap((kind) => [false, true].map((all) => [kind, all] as const)))("tracks retargeted shared symlink %s (workspace=%s)", async (kind, all) => {
    const root = await workspace(["support", "research", "isolated"]);
    const text = kind === "embedded-text";
    const directory = kind === "directory-chain";
    for (const [name, value] of [["a", "symlink v1"], ["b", "symlink v2"]]) {
      if (directory) { await mkdir(join(root, `model-${name}`)); await writeFile(join(root, `model-${name}`, "index.js"), `export const value = ${JSON.stringify(value)};`); }
      else await writeFile(join(root, `model-${name}.${text ? "md" : "ts"}`), text ? value! : `export const value = ${JSON.stringify(value)};`);
    }
    const changed = join(root, directory ? "shared-hop" : `shared-model.${text ? "md" : "ts"}`);
    await symlink(directory ? "model-a" : `model-a.${text ? "md" : "ts"}`, changed, directory ? "dir" : "file");
    if (directory) await symlink("shared-hop", join(root, "shared-link"), "dir");
    for (const name of ["support", "research"]) {
      if (text) await symlink("../shared-model.md", join(root, name, "instructions.md"), "file");
      else await writeFile(join(root, name, "agent.ts"), `import { value } from ${JSON.stringify(directory ? "../shared-link/index.js" : "../shared-model.js")}; export default { config: { system: value } };`);
    }
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "link fixture");
    fetch.mockImplementation(async (url) => deployed(String(url).split("/").at(-2)!));
    expect((await deploymentBodies(root, all)).map((body) => body.git.dirty)).toEqual(dirtyStates(all, false));
    await rm(changed); await symlink(directory ? "model-b" : `model-b.${text ? "md" : "ts"}`, changed, directory ? "dir" : "file");
    const bodies = await deploymentBodies(root, all);
    expect(bodies.filter((body) => body.bundle.includes("symlink v2"))).toHaveLength(all ? 2 : 1);
    expect(bodies.map((body) => body.git.dirty)).toEqual(dirtyStates(all, true));
  });
  it.each([
    ["installed", "directory"], ["installed", "worktree"],
    ["shared", "directory"], ["shared", "worktree"],
    ["owned", "directory"], ["owned", "worktree"],
  ])("checks nested Git %s inputs in their own %s repository", async (placement, kind) => {
    const root = await workspace(["support", "research", "isolated"]);
    const checkout = placement === "installed" ? "node_modules/fixture-dependency" : placement === "owned" ? "support/shared-checkout" : "shared-checkout";
    const nested = join(root, checkout);
    await writeFile(join(root, ".gitignore"), `${placement === "installed" ? "node_modules" : checkout}/\n`);
    for (const name of ["support", "research"]) {
      const path = relative(join(root, name), join(nested, "index.js")).split(sep).join("/");
      await writeFile(join(root, name, "agent.ts"), `import { value } from ${JSON.stringify(path.startsWith(".") ? path : `./${path}`)}; export default { config: { system: value } };`);
    }
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "parent fixture");
    const backing = kind === "worktree" ? await workspace([]) : nested;
    await mkdir(backing, { recursive: true });
    await writeFile(join(backing, "package.json"), '{"name":"fixture-dependency","type":"module","main":"index.js"}');
    await writeFile(join(backing, "index.js"), 'export const value = "nested v1";');
    fixtureGit(backing, "init", "--initial-branch=main", "--template="); fixtureGit(backing, "add", "."); fixtureGit(backing, "commit", "-m", "nested fixture");
    if (kind === "worktree") {
      await mkdir(dirname(nested), { recursive: true });
      fixtureGit(backing, "worktree", "add", "--detach", nested, "HEAD");
    }
    fetch.mockImplementation(async (url) => deployed(String(url).split("/").at(-2)!));
    expect(fixtureGit(root, "status", "--porcelain").toString().trim()).toBe("");
    await main(["deploy", root, "--all", ...flags]);
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string).git.dirty)).toEqual([undefined, undefined, undefined]);
    fetch.mockClear();
    await writeFile(join(nested, "index.js"), 'export const value = "nested v2";');
    // The parent ignores this checkout; only the nested repository can see the edit.
    expect(fixtureGit(root, "status", "--porcelain").toString().trim()).toBe("");
    expect(fixtureGit(nested, "status", "--porcelain").toString()).toContain("index.js");
    await main(["deploy", root, "--all", ...flags]);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
    expect(bodies.map((body) => body.git.dirty)).toEqual([undefined, true, true]);
    expect(bodies.slice(1).every((body) => body.bundle.includes("nested v2"))).toBe(true);
    expect(output()).not.toContain("Git provenance is incomplete");
  });
  it.each([false, true])("preserves unverified and observed-dirty provenance through a symlink (workspace=%s)", async (all) => {
    const root = await workspace(["support"]); const links = await workspace([]);
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "fixture");
    const link = join(links, "linked-project"); await symlink(root, link, "dir");
    fetch.mockImplementation(async () => deployed("support"));
    const path = all ? link : join(link, "support");
    await main(["deploy", path, ...(all ? ["--all"] : []), ...flags]);
    await writeFile(join(root, "support", "instructions.md"), "Changed through a real path.");
    await main(["deploy", path, ...(all ? ["--all"] : []), ...flags]);
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string).git.dirty)).toEqual([undefined, true]);
    expect(output()).not.toContain("Git provenance is incomplete");
  });
  it("warns when Git provenance cannot be determined and omits the dirty flag", async () => {
    const root = await workspace(["support"]);
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "fixture");
    vi.spyOn(GitProvenance.prototype, "dirty").mockReturnValue(undefined);
    vi.spyOn(GitProvenance.prototype, "inspectionFailed", "get").mockReturnValue(true);
    fetch.mockResolvedValue(deployed("support"));
    await main(["deploy", root, "--all", ...flags]);
    expect(output()).toContain("warning: support: Git provenance is incomplete; git.dirty is omitted.");
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).git).not.toHaveProperty("dirty");
  });
  it("deploys a plain folder without a Git warning or fabricated provenance", async () => {
    const root = await workspace(["support"]);
    fetch.mockResolvedValue(deployed("support"));
    await main(["deploy", root, "--all", ...flags]);
    expect(output()).not.toContain("Git provenance is incomplete");
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).git).toEqual({});
  });
  it("counts a tracked file renamed out of the agent folder even with rename detection enabled", async () => {
    const root = await workspace(["support"]);
    await writeFile(join(root, "support", "instructions.md"), "Tracked instructions.");
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "fixture");
    fixtureGit(root, "config", "status.renames", "true");
    fixtureGit(root, "mv", "support/instructions.md", "unrelated.md");
    fetch.mockResolvedValue(deployed("support")); await main(["deploy", root, "--all", ...flags]);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).git.dirty).toBe(true);
  });
  it("discovers direct folders in stable order, skips unrelated and symlinked folders, and uses the real compiler", async () => {
    const root = await workspace(); await mkdir(join(root, "shared")); await symlink(join(root, "support"), join(root, "linked"));
    const results = await bundleWorkspace(root);
    expect(results.map((r) => r.name)).toEqual(["research", "support"]);
    expect(results.every((r) => r.manifest.files["agent.ts"] && r.bundle.includes("config"))).toBe(true);
  });
  it("previews every agent without credentials or deployment-service requests, including boolean flags before the path", async () => {
    await main(["deploy", "--all", await workspace(), "--dry-run", "--branch", "dev"]);
    expect(fetch).not.toHaveBeenCalled(); expect(output()).toContain("research:"); expect(output()).toContain("support:");
  });
  it("defaults --all to agents/ under the project root", async () => {
    const workspaceRoot = await workspace(); const project = await workspace([]);
    await rename(workspaceRoot, join(project, "agents"));
    vi.spyOn(process, "cwd").mockReturnValue(project);
    await main(["deploy", "--all", "--dry-run", "--branch", "dev"]);
    expect(output()).toContain("research:"); expect(fetch).not.toHaveBeenCalled();
  });
  it("fails unknown or invalid flags locally so a preview typo cannot upload", async () => {
    const root = await workspace();
    for (const flag of ["--dryrun", "--all=false", "--dry-run=false"]) {
      await expect(main(["deploy", root, flag, ...flags])).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it("requires an explicit workspace branch both outside git and on main", async () => {
    const root = await workspace();
    await expect(main(["deploy", root, "--all", "--dry-run"])).rejects.toThrow("requires --branch");
    fixtureGit(root, "init", "--initial-branch=main", "--template=");
    await expect(main(["deploy", root, "--all"])).rejects.toThrow("requires --branch");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("reports a missing login once before builds or uploads", async () => {
    for (const name of ["LITTLEDB_AGENTS_URL", "LITTLEDB_MANAGEMENT_KEY"]) vi.stubEnv(name, undefined);
    const root = await workspace(); await writeFile(join(root, "research", "agent.ts"), "invalid source !!");
    await expect(main(["deploy", root, "--all", "--branch", "dev"])).rejects.toThrow("Not signed in");
    expect(fetch).not.toHaveBeenCalled(); expect(output()).not.toContain("Failed "); expect(output()).not.toContain("retry the command");
  });
  it("fails a shared management-key configuration error once before uploads", async () => {
    vi.stubEnv("LITTLEDB_PROJECT", undefined);
    await expect(main(["deploy", await workspace(), "--all", "--branch", "dev", "--key", "ldbm_synthetic"])).rejects.toThrow("Choose a project");
    expect(fetch).not.toHaveBeenCalled();
    expect(output()).not.toContain("Failed "); expect(output()).not.toContain("retry the command");
  });
  it("records git dirtiness per agent instead of for all siblings", async () => {
    const root = await workspace();
    const git = (...args: string[]) => fixtureGit(root, ...args);
    git("init", "--initial-branch=main", "--template="); git("add", ".");
    git("commit", "-m", "fixture");
    await writeFile(join(root, "research", "instructions.md"), "Uncommitted research change.");
    fetch.mockResolvedValueOnce(deployed("research")).mockResolvedValueOnce(deployed("support"));
    await main(["deploy", root, "--all", ...flags]);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
    expect(bodies.map((body) => body.git.dirty)).toEqual([true, undefined]);
    expect(bodies.map((body) => body.git.branch)).toEqual(["main", "main"]);
  });
  it("tracks shared bundled inputs without marking unrelated agents dirty", async () => {
    const root = await workspace(["support", "research", "isolated"]);
    await writeFile(join(root, "shared-model.ts"), 'export const greeting = "shared v1";');
    for (const name of ["support", "research"]) await writeFile(join(root, name, "agent.ts"), 'import { greeting } from "../shared-model.js"; export default { config: { system: greeting } };');
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "fixture");
    await writeFile(join(root, "shared-model.ts"), 'export const greeting = "shared v2";');
    await writeFile(join(root, "unrelated.ts"), 'export const unrelated = "not bundled";');
    fetch.mockImplementation(async (url) => deployed(String(url).split("/").at(-2)!));
    await main(["deploy", root, "--all", ...flags]);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
    expect(bodies.map((body) => body.git.dirty)).toEqual([undefined, true, true]);
    expect(bodies.slice(1).every((body) => body.bundle.includes("shared v2"))).toBe(true);
    fetch.mockClear();
    await main(["deploy", join(root, "support"), ...flags]);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).git.dirty).toBe(true);
  });
  it("marks an untracked bundled input dirty even when the profile hides untracked files", async () => {
    const root = await workspace(["support"]); const profile = await workspace([]);
    await writeFile(join(root, "support", "agent.ts"), 'import { greeting } from "../new-model.js"; export default { config: { system: greeting } };');
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "fixture");
    await writeFile(join(root, "new-model.ts"), 'export const greeting = "untracked input";');
    const config = join(profile, "gitconfig"); await writeFile(config, "[status]\n  showUntrackedFiles = no\n");
    vi.stubEnv("GIT_CONFIG_GLOBAL", config); fetch.mockResolvedValue(deployed("support"));
    await main(["deploy", root, "--all", ...flags]);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).git.dirty).toBe(true);
  });
  it("includes a modified bundled input from a separate git checkout", async () => {
    const root = await workspace(["support"]); const shared = await workspace([]);
    const source = join(shared, "model.ts"); await writeFile(source, 'export const greeting = "v1";');
    await writeFile(join(root, "support", "agent.ts"), `import { greeting } from ${JSON.stringify(source)}; export default { config: { system: greeting } };`);
    for (const dir of [root, shared]) { fixtureGit(dir, "init", "--initial-branch=main", "--template="); fixtureGit(dir, "add", "."); fixtureGit(dir, "commit", "-m", "fixture"); }
    await writeFile(source, 'export const greeting = "v2";'); fetch.mockResolvedValue(deployed("support"));
    await main(["deploy", root, "--all", ...flags]);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).git.dirty).toBe(true);
  });
  it("marks ignored bundled project code dirty without marking installed dependencies dirty", async () => {
    const root = await workspace(["support", "research"]);
    await writeFile(join(root, ".gitignore"), "generated/\nnode_modules/\n");
    await writeFile(join(root, "support", "agent.ts"), 'import { value } from "../generated/prompt.js"; import { dependency } from "fixture-dependency"; export default { config: { system: value + dependency } };');
    await writeFile(join(root, "research", "agent.ts"), 'import { dependency } from "fixture-dependency"; export default { config: { system: dependency } };');
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "fixture");
    await mkdir(join(root, "generated")); await writeFile(join(root, "generated", "prompt.ts"), 'export const value = "ignored project code";');
    const dependency = join(root, "node_modules", "fixture-dependency"); await mkdir(dependency, { recursive: true });
    await writeFile(join(dependency, "package.json"), '{"type":"module","main":"index.js"}');
    await writeFile(join(dependency, "index.js"), 'export const dependency = "installed package";');
    expect(fixtureGit(root, "status", "--porcelain").toString().trim()).toBe("");
    fetch.mockImplementation(async (url) => deployed(String(url).split("/").at(-2)!));
    await main(["deploy", root, "--all", ...flags]);
    const bodies = fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string));
    expect(bodies.map((body) => body.git.dirty)).toEqual([undefined, true]);
    expect(bodies[1].bundle).toContain("ignored project code");
  });
  it.each(["instructions.md", "skills/notes/SKILL.md"])("counts ignored embedded text %s as uncommitted project input", async (asset) => {
    const root = await workspace(["support"]);
    await writeFile(join(root, ".gitignore"), `support/${asset}\n`);
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "fixture");
    const file = join(root, "support", asset); await mkdir(dirname(file), { recursive: true });
    await writeFile(file, "Ignored embedded input marker.");
    expect(fixtureGit(root, "status", "--porcelain").toString().trim()).toBe("");
    fetch.mockResolvedValue(deployed("support")); await main(["deploy", root, "--all", ...flags]);
    const body = JSON.parse(fetch.mock.calls[0]![1]!.body as string);
    expect(body.git.dirty).toBe(true); expect(body.bundle).toContain("Ignored embedded input marker.");
  });
  it("still counts tracked edits inside node_modules", async () => {
    const root = await workspace(["support"]); const dependency = join(root, "node_modules", "fixture-dependency");
    await writeFile(join(root, ".gitignore"), "node_modules/\n"); await mkdir(dependency, { recursive: true });
    await writeFile(join(dependency, "package.json"), '{"type":"module","main":"index.js"}');
    await writeFile(join(dependency, "index.js"), 'export const dependency = "v1";');
    await writeFile(join(root, "support", "agent.ts"), 'import { dependency } from "fixture-dependency"; export default { config: { system: dependency } };');
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", ".");
    fixtureGit(root, "add", "-f", "node_modules/fixture-dependency/index.js"); fixtureGit(root, "commit", "-m", "fixture");
    await writeFile(join(dependency, "index.js"), 'export const dependency = "v2";');
    fetch.mockResolvedValue(deployed("support")); await main(["deploy", root, "--all", ...flags]);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).git.dirty).toBe(true);
  });
  it("does not exempt ignored workspace source reached through a node_modules symlink", async () => {
    const root = await workspace(["support"]); const linked = join(root, "generated-source");
    await writeFile(join(root, ".gitignore"), "node_modules/\ngenerated-source/\n");
    await writeFile(join(root, "support", "agent.ts"), 'import { value } from "linked-project"; export default { config: { system: value } };');
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", "."); fixtureGit(root, "commit", "-m", "fixture");
    await mkdir(linked); await mkdir(join(root, "node_modules"));
    await writeFile(join(linked, "package.json"), '{"type":"module","main":"index.js"}');
    await writeFile(join(linked, "index.js"), 'export const value = "linked project source";');
    await symlink(linked, join(root, "node_modules", "linked-project"), "dir");
    fetch.mockResolvedValue(deployed("support")); await main(["deploy", root, "--all", ...flags]);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string).git.dirty).toBe(true);
  });
  it("keeps fixture commits isolated from hostile global signing and hook settings", async () => {
    const root = await workspace(); const profile = await workspace([]);
    const hook = join(profile, "hooks"); await mkdir(hook);
    const marker = join(profile, "hook-ran");
    await writeFile(join(hook, "pre-commit"), `#!/bin/sh\ntouch '${marker}'\nexit 99\n`, { mode: 0o755 });
    const config = join(profile, "gitconfig");
    await writeFile(config, `[commit]\n  gpgsign = true\n[core]\n  hooksPath = ${JSON.stringify(hook)}\n[gpg]\n  program = missing-synthetic-signer\n`);
    vi.stubEnv("GIT_CONFIG_GLOBAL", config);
    fixtureGit(root, "init", "--initial-branch=main", "--template="); fixtureGit(root, "add", ".");
    expect(() => fixtureGit(root, "commit", "-m", "fixture")).not.toThrow();
    await expect(access(marker)).rejects.toThrow();
  });
  it("discovers every shared entry-file format and ignores build/dependency folders", async () => {
    const root = await workspace([]);
    for (const extension of ["ts", "mts", "js", "mjs"]) {
      await mkdir(join(root, extension)); await writeFile(join(root, extension, `agent.${extension}`), "export default { config: {} };");
    }
    for (const folder of ["dist", "node_modules"]) {
      await mkdir(join(root, folder)); await writeFile(join(root, folder, "agent.ts"), "invalid !!");
    }
    expect((await bundleWorkspace(root)).map((result) => result.name).sort()).toEqual(["js", "mjs", "mts", "ts"]);
  });
  it("builds every folder before uploading any", async () => {
    const root = await workspace(); await writeFile(join(root, "support", "agent.ts"), "invalid typescript !!");
    await expect(main(["deploy", root, "--all", ...flags])).rejects.toThrow("Building support failed"); expect(fetch).not.toHaveBeenCalled();
  });
  it("attempts remaining uploads after a failure, reports partial results, and exits nonzero", async () => {
    fetch.mockResolvedValueOnce(Response.json({ error: "synthetic unavailable" }, { status: 503 })).mockResolvedValueOnce(deployed("support"));
    await expect(main(["deploy", await workspace(), "--all", ...flags])).rejects.toThrow("Workspace deployment incomplete: research");
    expect(fetch).toHaveBeenCalledTimes(2); expect(output()).toContain("Deployed support v1"); expect(output()).toContain("Failed research:");
    expect(output()).toContain("synthetic unavailable");
    const body = JSON.parse(fetch.mock.calls[1]![1]!.body as string); expect(body.branch).toBe("dev"); expect(body.manifest.files["agent.ts"]).toBeTruthy();
  });
  it("preserves single-agent deployment and name overrides", async () => {
    const root = await workspace(); fetch.mockResolvedValueOnce(deployed("renamed"));
    await main(["deploy", join(root, "support"), "--name", "renamed", ...flags]);
    expect(fetch.mock.calls[0]![0]).toBe("http://selfhost.local/v1/agents/renamed/deployments");
  });
  it("rejects empty workspaces and case collisions before requests", async () => {
    await expect(bundleWorkspace(await workspace([]))).rejects.toThrow("No agent folders");
    expect(() => validateWorkspaceNames(["Support", "support"])).toThrow("collide");
    await expect(main(["deploy", await workspace(), "--all", "--name", "shared", ...flags])).rejects.toThrow("--name"); expect(fetch).not.toHaveBeenCalled();
  });
});
