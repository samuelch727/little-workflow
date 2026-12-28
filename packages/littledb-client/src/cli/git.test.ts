import { execFileSync } from "node:child_process";
import { join, relative, sep } from "node:path";
import { devNull, tmpdir } from "node:os";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { git, GitProvenance } from "./git.js";

const root = join(tmpdir(), "provenance-fixture");
const gitPath = (file: string) => relative(root, file).split(sep).join("/");
// Virtual fixtures below represent standalone repositories, without a superproject.
const standalone = (run: typeof git): typeof git => (dir, args, trim) => args.includes("--show-superproject-working-tree") ? "" : run(dir, args, trim);
const nul = (paths: string[]) => paths.length ? `${paths.join("\0")}\0` : "";

describe("Git provenance snapshots", () => {
  it("keeps failed containing-repository discovery unknown", () => {
    const run: typeof git = (_, args) => args.includes("--show-superproject-working-tree") ? undefined
      : args[0] === "rev-parse" ? root : args[0] === "status" ? "" : "source.ts\0";
    expect(new GitProvenance(run).dirty(join(root, "agents", "support"), [join(root, "source.ts")])).toBeUndefined();
  });
  it("checks 25,000 inputs with two fixed-size queries per repository shared across agents", () => {
    const inputs = Array.from({ length: 25_000 }, (_, i) => join(root,
      i % 2 ? "node_modules/.pnpm/fixture" : "shared", `package-${i}-${"字".repeat(25)}`, "dist", "source.ts"));
    expect(Buffer.byteLength(inputs.join("\0"))).toBeGreaterThan(2_700_000);
    const run = vi.fn<typeof git>((dir, args) => {
      expect(Buffer.byteLength(args.join("\0"))).toBeLessThan(1024);
      if (args[0] === "rev-parse") return root;
      expect(dir).toBe(root);
      // Large output and unrelated changes must not contaminate either agent.
      return args[0] === "status" ? " M unrelated.ts\0" : nul(inputs.map(gitPath));
    });
    const provenance = new GitProvenance(standalone(run));
    for (const agent of ["support", "research"]) expect(provenance.dirty(join(root, "agents", agent), inputs)).toBeUndefined();
    expect(run.mock.calls.filter(([, args]) => args[0] === "status")).toHaveLength(1);
    expect(run.mock.calls.filter(([, args]) => args[0] === "ls-files")).toHaveLength(1);
    expect(run.mock.calls.filter(([, args]) => args[0] !== "rev-parse").every(([, , trim]) => trim === false)).toBe(true);
    // A tracked installed dependency near the end of the graph still matters.
    run.mockImplementation((_, args) => args[0] === "rev-parse" ? root
      : args[0] === "status" ? ` M ${gitPath(inputs.at(-1)!)}\0` : nul(inputs.map(gitPath)));
    expect(new GitProvenance(standalone(run)).dirty(join(root, "agents", "support"), inputs)).toBe(true);
    // 75,000 paths take almost 5 seconds on a busy CI machine. The number of queries is what counts here.
  }, 60_000);

  it("reuses external repository discovery and snapshots across hundreds of directories and multiple agents", () => {
    const external = join(tmpdir(), "provenance-external");
    const inputs = Array.from({ length: 500 }, (_, i) => join(external, `package-${i}`, "src", "index.ts"));
    const run = vi.fn<typeof git>((dir, args) => {
      if (args[0] === "rev-parse") return dir.startsWith(external) ? external : root;
      return args[0] === "status" ? "" : nul(inputs.map((file) => relative(dir, file).split(sep).join("/")));
    });
    const provenance = new GitProvenance(standalone(run));
    for (const agent of ["support", "research"]) expect(provenance.dirty(join(root, "agents", agent), inputs)).toBeUndefined();
    expect(run.mock.calls.filter(([dir, args]) => dir.startsWith(external) && args[0] === "rev-parse")).toHaveLength(1);
    expect(run.mock.calls.filter(([dir, args]) => dir === external && args[0] === "status")).toHaveLength(1);
    expect(run.mock.calls.filter(([dir, args]) => dir === external && args[0] === "ls-files")).toHaveLength(1);
    expect(run.mock.calls.filter(([dir, args]) => dir.startsWith(root) && args[0] === "rev-parse")).toHaveLength(2);
  });

  it("discovers a nested checkout instead of assigning it the cached parent root", async () => {
    const external = await mkdtemp(join(tmpdir(), "provenance-nested-"));
    const nested = join(external, "nested");
    try {
      await mkdir(join(nested, ".git"), { recursive: true });
      const run = vi.fn<typeof git>((dir, args) => args[0] === "rev-parse"
        ? (dir.startsWith(nested) ? nested : dir.startsWith(external) ? external : root)
        : args[0] === "status" ? "" : dir === nested ? "src/index.ts\0" : "shared.ts\0");
      const provenance = new GitProvenance(standalone(run));
      expect(provenance.dirty(join(root, "agents", "support"), [join(external, "shared.ts"), join(nested, "src", "index.ts")])).toBeUndefined();
      expect(run.mock.calls.some(([dir, args]) => dir === join(nested, "src") && args[0] === "rev-parse")).toBe(true);
    } finally { await rm(external, { recursive: true, force: true }); }
  });

  it.each(["status", "ls-files"])("keeps a failed %s snapshot unknown rather than clean", (failed) => {
    const run: typeof git = (_, args) => args[0] === "rev-parse" ? root
      : args[0] === failed ? undefined : args[0] === "status" ? "" : "source.ts\0";
    expect(new GitProvenance(standalone(run)).dirty(join(root, "agents", "support"), [join(root, "source.ts")])).toBeUndefined();
  });

  it("does not put even an oversized input path on the command line", () => {
    const file = "a".repeat(16_000);
    const run = vi.fn<typeof git>((_, args) => args[0] === "rev-parse" ? root : args[0] === "status" ? "" : `${file}\0`);
    expect(new GitProvenance(standalone(run)).dirty(join(root, "agents", "support"), [join(root, file)])).toBeUndefined();
    expect(run.mock.calls.every(([, args]) => args.every((arg) => arg.length < 100))).toBe(true);
  });

  it.each([" [source]*\n.ts ", "\nfile.ts"])("preserves the literal tracked filename %j", (file) => {
    const run = vi.fn<typeof git>((_, args) => args[0] === "rev-parse" ? root : args[0] === "status" ? "" : `${file}\0`);
    expect(new GitProvenance(standalone(run)).dirty(join(root, "agents", "support"), [join(root, file)])).toBeUndefined();
    run.mockImplementation((_, args) => args[0] === "rev-parse" ? root : args[0] === "status" ? ` M ${file}\0` : `${file}\0`);
    expect(new GitProvenance(standalone(run)).dirty(join(root, "agents", "support"), [join(root, file)])).toBe(true);
  });

  it("filters sibling prefixes and matches both sides of renames emitted as deletion/addition", () => {
    const folder = join(root, "agents", "support");
    const run = vi.fn<typeof git>((_, args) => args[0] === "rev-parse" ? root
      : args[0] === "status" ? " M agents/support-neighbor/file.ts\0 M shared.ts.bak\0" : "shared.ts\0");
    expect(new GitProvenance(standalone(run)).dirty(folder, [join(root, "shared.ts")])).toBeUndefined();
    run.mockImplementation((_, args) => args[0] === "rev-parse" ? root : args[0] === "status"
      ? "D  agents/support/old.md\0A  elsewhere/new.md\0" : "shared.ts\0");
    expect(new GitProvenance(standalone(run)).dirty(folder, [join(root, "shared.ts")])).toBe(true);
    expect(run.mock.calls.filter(([, args]) => args[0] === "status").every(([, args]) => args.includes("--no-renames"))).toBe(true);
  });

  it.each(["?? node_modules/nested/\0", " M node_modules/nested\0"])("matches directory status %j to a bundled dependency without widening sibling scope", (status) => {
    const run = vi.fn<typeof git>((_, args) => args[0] === "rev-parse" ? root : args[0] === "status" ? status : "");
    expect(new GitProvenance(standalone(run)).dirty(join(root, "agents", "support"), [join(root, "node_modules/nested/src/index.js")])).toBe(true);
    expect(new GitProvenance(standalone(run)).dirty(join(root, "agents", "support"), [join(root, "node_modules/neighbor/src/index.js")])).toBeUndefined();
  });

  it.each(["malformed\0", " M source.ts"])("treats incomplete or malformed status %j as unknown", (status) => {
    const run: typeof git = (_, args) => args[0] === "rev-parse" ? root : args[0] === "status" ? status : "source.ts\0";
    expect(new GitProvenance(standalone(run)).dirty(join(root, "agents", "support"), [join(root, "source.ts")])).toBeUndefined();
  });

  it("handles real status and index output larger than execFileSync's default buffer", async () => {
    const directory = await mkdtemp(join(tmpdir(), "provenance-large-index-"));
    const fixtureGit = (args: string[], input?: string) => execFileSync("git", ["-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(directory, ".git", "no-hooks")}`, "-c", "user.name=Synthetic CI", "-c", "user.email=ci@example.com", ...args], {
      cwd: directory, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" }, ...(input === undefined ? {} : { input }),
    });
    try {
      const folder = join(directory, "agents", "support"); await mkdir(folder, { recursive: true });
      const source = join(folder, "agent.ts"); await writeFile(source, "tracked fixture\n");
      fixtureGit(["init", "--initial-branch=main", "--template="]);
      const blob = fixtureGit(["hash-object", "-w", "--stdin"], "tracked fixture\n").trim();
      const files = Array.from({ length: 15_000 }, (_, i) => `vendor/package-${i}-${"x".repeat(80)}/file.ts`);
      fixtureGit(["update-index", "--index-info"], [...files, "agents/support/agent.ts"].map((file) => `100644 ${blob}\t${file}\n`).join(""));
      fixtureGit(["commit", "--quiet", "-m", "synthetic large index"]);
      const run = vi.fn<typeof git>((dir, args, trim) => git(dir, args, trim));
      expect(new GitProvenance(standalone(run)).dirty(folder, [source])).toBeUndefined();
      for (const command of ["status", "ls-files"]) {
        const index = run.mock.calls.findIndex(([, args]) => args[0] === command);
        const result = run.mock.results[index]?.value;
        expect(typeof result).toBe("string"); expect(Buffer.byteLength(result!)).toBeGreaterThan(1024 * 1024);
      }
      await writeFile(source, "modified fixture\n");
      expect(new GitProvenance().dirty(folder, [source])).toBe(true);
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 15_000);
});
