import { cp, link, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bundledTemplates from "./bundled-templates.js";
import { applySetupPlan, planSetup } from "./index.js";
import { setupCommand } from "./setup-command.js";
import { digest } from "./setup-transaction.js";

const name = "fixture-use-case";
const fixtures = fileURLToPath(new URL("../test/fixtures/templates/", import.meta.url));
const original = JSON.parse(await readFile(join(fixtures, name, "template.json"), "utf8"));
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

let cwd: string;
let templatesRoot: string;
let fixture: string;
let target: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "little-use-case-"));
  templatesRoot = join(cwd, "templates");
  fixture = join(templatesRoot, name);
  target = join(cwd, "My-Fixture");
  await cp(fixtures, templatesRoot, { recursive: true });
  vi.stubEnv("npm_config_user_agent", undefined);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(cwd, { recursive: true, force: true });
});
const manifest = (overrides: Record<string, unknown>) =>
  writeFile(join(fixture, "template.json"), JSON.stringify({ ...original, ...overrides }));
const command = async (...args: string[]) => {
  let out = "", err = "";
  const code = await setupCommand(args, {
    cwd, templatesRoot, isTTY: false,
    stdout: text => { out += text; }, stderr: text => { err += text; },
  });
  return { code, out, err };
};
const scaffold = (...args: string[]) => command(target, "--template", name, ...args);

describe("bundled template metadata", () => {
  it("defaults verify and accepts a ready workflow with a dated practice cost", () => {
    expect(bundledTemplates.readTemplateMetadata(JSON.stringify(original), name).verify).toBe("npm test");
    const ready = { ...original, verify: "node --test", runs: "workflow", status: "ready",
      nativeBuild: ["better-sqlite3"], practiceCost: { usd: 0.01, model: "fixture", date: "2026-12-21" } };
    expect(bundledTemplates.readTemplateMetadata(JSON.stringify(ready), name)).toEqual(ready);
  });

  it.each([
    ["invalid JSON", "{", /Invalid JSON/],
    ["root array", "[]", /Expected an object/],
    ["unknown field", { custom: true }, /Unknown field/],
    ["mismatched name", { name: "another" }, /name must be kebab case/],
    ["non-kebab name", { name: "Fixture_Use_Case" }, /name must be kebab case/],
    ["empty title", { title: "" }, /title/],
    ["missing job", { job: undefined }, /job/],
    ["invalid runs", { runs: "server" }, /runs/],
    ["too many features", { shows: Array(6).fill("demo") }, /shows/],
    ["invalid feature", { shows: [2] }, /shows/],
    ["unknown subject kind", { subjects: [{ kind: "agent", slug: "fixture" }] }, /subjects/],
    ["unknown subject field", { subjects: [{ kind: "harness", slug: "fixture", extra: true }] }, /subjects/],
    ["missing subject slug", { subjects: [{ kind: "harness" }] }, /subjects/],
    ["empty first run", { firstRun: [] }, /firstRun/],
    ["invalid first-run command", { firstRun: [""] }, /firstRun/],
    ["empty verify", { verify: "" }, /verify/],
    ["unknown native build", { nativeBuild: ["some-addon"] }, /nativeBuild/],
    ["duplicate native build", { nativeBuild: ["better-sqlite3", "better-sqlite3"] }, /nativeBuild/],
    ["string native build", { nativeBuild: "better-sqlite3" }, /nativeBuild/],
    ["missing cost", { practiceCost: undefined }, /practiceCost/],
    ["negative cost", { practiceCost: { usd: -1, model: "fake", date: "2026-12-21" } }, /practiceCost/],
    ["invalid cost date", { practiceCost: { usd: 0, model: "fake", date: "2026-02-30" } }, /practiceCost/],
    ["unknown cost field", { practiceCost: { usd: 0, model: "fake", date: "2026-12-21", currency: "USD" } }, /practiceCost/],
    ["invalid status", { status: "draft" }, /status/],
  ] as const)("rejects %s", (_label, input, error) => {
    const source = typeof input === "string" ? input : JSON.stringify({ ...original, ...input });
    expect(() => bundledTemplates.readTemplateMetadata(source, name)).toThrow(error);
  });
});

describe("bundled Create entry points", () => {
  it("lists preview metadata without a target and names valid templates on failure", async () => {
    const text = await command("--list-templates");
    expect(text).toMatchObject({ code: 0, out: expect.stringContaining("Fixture use case (preview)") });
    const json = await command("--list-templates", "--json");
    expect(JSON.parse(json.out)).toEqual([{ ...original, verify: "npm test" }]);
    expect(await command("--template", "nope")).toMatchObject({
      code: 1, err: expect.stringContaining(`Valid templates: node, next, existing-next, existing-node, ${name}`),
    });
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    await manifest({ status: "draft" });
    expect(await command("--list-templates", "--json")).toMatchObject({ code: 1, err: expect.stringContaining("status") });
    expect(await scaffold("--yes")).toMatchObject({ code: 1, err: expect.stringContaining("status") });
  });

  it("previews, creates and verifies without installing, then plans a no-op", async () => {
    const bytes = Buffer.from([0, 0xff, 0xfe, 0x61]);
    await mkdir(join(fixture, "world"));
    await writeFile(join(fixture, "world", "data.bin"), bytes);
    const preview = await scaffold("--plan", "--package-manager", "pnpm");
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.out)).toMatchObject({ options: { template: name, packageManager: "pnpm" }, verify: "npm test" });
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await scaffold()).toMatchObject({ code: 1, err: expect.stringContaining("requires --yes") });
    const result = await scaffold("--yes", "--no-install", "--verify", "--package-manager", "pnpm");
    expect(result).toMatchObject({ code: 0, out: expect.stringContaining("Keyless verification passed. See README.md.") });
    const pkg = await readFile(join(target, "package.json"), "utf8");
    expect(JSON.parse(pkg)).toMatchObject({ name: "my-fixture", devDependencies: { "@little-stack/harness": version } });
    expect(pkg).not.toContain(bundledTemplates.VERSION_SENTINEL);
    expect(await readFile(join(target, ".gitignore"), "utf8")).toBe("node_modules/\n");
    expect(await readFile(join(target, "world", "data.bin"))).toEqual(bytes);
    await expect(stat(join(target, "template.json"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(target, "gitignore.template"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse((await scaffold("--plan")).out).files).toEqual([]);
  });

  it("resolves a bundled name through the public planner and reports a file conflict", async () => {
    const select = bundledTemplates.selectTemplate;
    vi.spyOn(bundledTemplates, "selectTemplate").mockImplementation(template => select(template, templatesRoot));
    const plan = await planSetup(target, { template: name, packageManager: "npm" });
    await applySetupPlan(plan);
    await writeFile(join(target, "README.md"), "My edit");
    const preview = await scaffold("--plan");
    expect(preview.code).toBe(1);
    expect(JSON.parse(preview.out).conflicts).toEqual(["README.md: generated file was edited or its template changed."]);
    expect(await readFile(join(target, "README.md"), "utf8")).toBe("My edit");
  });

  it.each([
    ["--workflow"], ["--route", "api/chat"], ["--page", "chat"], ["--provider", "openai"],
    ["--model", "demo"], ["--agent", "some-agent"], ["--littledb"], ["--here"],
  ])("rejects %s for a use-case template", async (flag, value?: string) => {
    const flags = ["--template", name, flag, ...(value === undefined ? [] : [value]), "--yes"];
    const result = flag === "--here" ? await command(...flags) : await command(target, ...flags);
    expect(result).toMatchObject({ code: 1, err: expect.stringContaining(`does not support ${flag}`) });
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["__LITTLE_STACK_VERSION__", "workspace:*", "catalog:", "link:../harness", "file:../harness"])(
    "rejects an unresolved or local dependency spec (%s)", async spec => {
      await writeFile(join(fixture, "package.json"), JSON.stringify({ dependencies: { unrelated: spec } }));
      expect(await scaffold("--yes")).toMatchObject({ code: 1, err: expect.stringMatching(/Unresolved|standalone dependency spec/) });
      await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  it("refuses a template that would turn its install target into a workspace", async () => {
    await writeFile(join(fixture, "pnpm-workspace.yaml"), "packages: []\n");
    expect(await scaffold("--yes", "--install")).toMatchObject({ code: 1, err: expect.stringContaining("standalone projects without a workspace") });
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("ignores the bare -- that pnpm passes on", async () => {
    expect(await command(target, "--", "--template", name, "--yes", "--no-install"))
      .toMatchObject({ code: 0, out: expect.stringContaining(`Little project ready, made with @little-stack/create ${version}.`) });
  });

  it("keeps a skipped build script from failing an install in pnpm 11 and later", async () => {
    const settings = join(target, "pnpm-workspace.yaml");
    const create = async (userAgent: string, ...args: string[]) => {
      vi.stubEnv("npm_config_user_agent", userAgent);
      await rm(target, { recursive: true, force: true });
      const result = await scaffold("--yes", "--no-install", ...args);
      expect(result.code).toBe(0);
      return { shown: result.out.includes("strictDepBuilds"), written: await readFile(settings, "utf8").catch(() => null) };
    };
    const none = { shown: false, written: null };
    expect(await create("pnpm/9.15.9 npm/? node/v22")).toEqual(none); // It can't read a settings file without packages.
    expect(await create("pnpm/12.31.0 npm/? node/v22", "--package-manager", "npm")).toEqual(none);
    expect(await create("pnpm/12.31.0 npm/? node/v22")).toEqual({ shown: true, written: "strictDepBuilds: false\n" });
    // A second run changes nothing, and pnpm's own settings stay.
    await writeFile(settings, "minimumReleaseAgeExclude:\n  - one@1.0.0\n");
    expect(await scaffold("--yes", "--no-install")).toMatchObject({ code: 0, out: expect.stringContaining("Already configured") });
    expect(await readFile(settings, "utf8")).toBe("minimumReleaseAgeExclude:\n  - one@1.0.0\n");

    await writeFile(join(cwd, "pnpm-workspace.yaml"), "packages: [My-Fixture]\n");
    expect(await create("pnpm/12.31.0 npm/? node/v22")).toEqual(none); // The workspace around it decides.
  });

  it("adds the pnpm setting to what pnpm wrote during the install, and installs again", async () => {
    vi.stubEnv("npm_config_user_agent", "pnpm/11.29.1 npm/? node/v22");
    const bin = join(cwd, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "pnpm"), "#!/bin/sh\nprintf 'minimumReleaseAgeExclude:\\n  - one@1.0.0\\n' > pnpm-workspace.yaml\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    expect(await scaffold("--yes", "--install")).toMatchObject({ code: 0 });
    expect(await readFile(join(target, "pnpm-workspace.yaml"), "utf8")).toBe("strictDepBuilds: false\nminimumReleaseAgeExclude:\n  - one@1.0.0\n");
    expect(await scaffold("--yes", "--install")).toMatchObject({ code: 0 });
  });

  it("requires native-build consent before writing and installs with only the named rebuild", async () => {
    await manifest({ nativeBuild: ["better-sqlite3"], verify: "node --test smoke.mjs" });
    expect(await scaffold("--yes", "--install")).toMatchObject({ code: 1, err: expect.stringMatching(/--allow-native-build for better-sqlite3/) });
    await expect(stat(target)).rejects.toMatchObject({ code: "ENOENT" });

    const bin = join(cwd, "bin");
    const calls = join(cwd, "package-manager.log");
    await mkdir(bin);
    vi.stubEnv("TEMPLATE_TEST_CALLS", calls);
    for (const manager of ["npm", "pnpm"]) {
      await writeFile(join(bin, manager), `#!/bin/sh\nprintf '%s %s\\n' '${manager}' "$*" >> "$TEMPLATE_TEST_CALLS"\n`, { mode: 0o755 });
    }
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    expect(await scaffold("--yes", "--package-manager", "pnpm", "--install", "--allow-native-build", "--verify")).toMatchObject({ code: 0 });
    expect(await readFile(calls, "utf8")).toBe("pnpm install --ignore-scripts --no-frozen-lockfile\nnpm rebuild better-sqlite3 --ignore-scripts=false\n");
  });

  it("rolls back generated files on verification failure", async () => {
    await manifest({ verify: 'node -e "process.exit(7)"' });
    const result = await scaffold("--yes", "--verify");
    expect(result).toMatchObject({ code: 1, err: expect.stringContaining("failed (7)") });
    expect(await readdir(target)).toEqual([]);
  });

  it("recovers an interrupted byte-preserving transaction through --rollback", async () => {
    const bytes = Buffer.from([0x00, 0xff, 0xfe]);
    const pid = 99999999;
    const path = "data.bin";
    const temp = `${path}.little-${pid}.tmp`;
    await mkdir(join(target, ".little"), { recursive: true });
    await writeFile(join(target, temp), bytes);
    await link(join(target, temp), join(target, path));
    const after = digest(bytes);
    await writeFile(join(target, ".little/setup-transaction.json"), JSON.stringify({
      schema: 3, pid, directories: [".little"], linkedWrites: true,
      files: [{ path, before: null, after, encoding: "sha256" }],
      temporaryFiles: [{ path: temp, after, encoding: "sha256" }],
    }));
    expect(await scaffold("--plan")).toMatchObject({ code: 1, err: expect.stringContaining("Interrupted setup detected") });
    expect(await command(target, "--rollback")).toMatchObject({ code: 0, out: expect.stringContaining("Recovered unchanged CLI-owned files") });
    expect(await readdir(target)).toEqual([]);
    expect(await scaffold("--yes")).toMatchObject({ code: 0 });
  });
});
