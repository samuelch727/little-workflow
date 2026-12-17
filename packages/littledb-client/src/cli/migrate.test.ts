import { execFileSync, spawn, spawnSync } from "node:child_process";
import { access, chmod, chown, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";
import { main } from "./main.js";
import { runLocalAgent } from "./migrate-agents.js";
import { migrationCheckRoot } from "./migrate-files.js";
import { runMigration, type MigrationLauncherDependencies } from "./migrate.js";

const source = fileURLToPath(new URL("../../../../skills/littledb-migrate", import.meta.url));
const checkEntry = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const claudeSkill = ".claude/skills/littledb-migrate";
const codexSkill = ".agents/skills/littledb-migrate";
const runFile = "littledb-migration/run.jsonl";
const ignoreFile = "littledb-migration/.gitignore";
const claudeSession = "a35cbfb9-d236-48fd-a73c-20ee07e34ccd";
const codexSession = "0ae2da2f-0749-427b-9b03-ea97763e73ce";
const secret = "SYNTHETIC_TEST_CONFIDENTIAL";
const systemPath = process.env.PATH ?? "";
const run = vi.fn<MigrationLauncherDependencies["run"]>();

let scratch: string;
let folder: string;
let bin: string;
let deps: MigrationLauncherDependencies;

beforeEach(async () => {
  scratch = await mkdtemp(join(await realpath(tmpdir()), "littledb-migrate-"));
  folder = join(scratch, "project");
  bin = join(scratch, "bin");
  await mkdir(folder);
  await mkdir(bin);
  run.mockReset().mockResolvedValue(0);
  deps = { cwd: folder, env: { PATH: bin }, skill: source, confirm: undefined, run,
    checkLauncher: { home: scratch, entry: checkEntry } };
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

async function file(path: string, content: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function fake(name: "claude" | "codex", path = bin, output?: string) {
  const command = join(path, name);
  await file(command, `#!/bin/sh\nprintf '%s\\n' '${output ?? (name === "claude" ? "2.1.337 (Claude Code)" : "codex-cli 0.159.2")}'\n`);
  await chmod(command, 0o755);
}

async function invoke(...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runMigration(args, line => out.push(line), line => err.push(line), deps);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function git(...args: string[]) {
  return execFileSync("git", args, { cwd: folder, stdio: ["ignore", "pipe", "pipe"] }).toString("utf8");
}

function gitProject() {
  git("init", "--quiet");
  deps.env.PATH = bin + ":" + systemPath;
}

function launch(agent: string, ...flags: string[]) {
  return invoke("--run", "--agent", agent, "--trust-project", "--yes", ...flags);
}

async function checkedTree(expected: string, actual: string) {
  const entries = await readdir(expected, { withFileTypes: true });
  expect((await readdir(actual)).filter(name => name !== ".littledb-install.json").sort()).toEqual(entries.map(entry => entry.name).sort());
  for (const entry of entries) {
    if (entry.isDirectory()) await checkedTree(join(expected, entry.name), join(actual, entry.name));
    else expect(await readFile(join(actual, entry.name))).toEqual(await readFile(join(expected, entry.name)));
  }
}

test("discovers vetted binaries, hints from static manifests, and installs the complete package skill", async () => {
  await fake("claude");
  await fake("codex");
  await file(join(folder, "package.json"), JSON.stringify({ scripts: { postinstall: "do not execute" }, dependencies: { ai: "^7" } }));
  await file(join(folder, "pyproject.toml"), '[project]\ndependencies = [\n  "openai-agents>=1",\n  "LangGraph",\n  # "claude-agent-sdk"\n]\n');
  await file(join(folder, "requirements.txt"), "# langgraph\nclaude_agent_sdk==1.0\nlanggraph-helper==2\n");
  const result = await invoke("--json");
  expect(result.code).toBe(0);
  expect(result.err).toContain("Git work tree");
  expect(JSON.parse(result.out)).toMatchObject({
    folder,
    agents: [{ name: "claude", found: true, version: "2.1.337" }, { name: "codex", found: true, version: "0.159.2" }],
    stack: ["Vercel AI SDK", "Claude Agent SDK", "OpenAI Agents SDK", "LangGraph"],
    installed: [{ agent: "claude", action: "installed" }, { agent: "codex", action: "installed" }],
  });
  await checkedTree(source, join(folder, claudeSkill));
  await checkedTree(source, join(folder, codexSkill));
  expect(run).not.toHaveBeenCalled();
});

test("defaults to both without a vetted agent and keeps raw version output private", async () => {
  const localBin = join(folder, "node_modules", ".bin");
  await fake("claude", localBin);
  await fake("codex", join(folder, "relative-bin"));
  await symlink(join(localBin, "claude"), join(bin, "claude"));
  deps.env.PATH = `:${localBin}:relative-bin:${bin}`;
  const result = await invoke("--json");
  expect(JSON.parse(result.out).agents).toEqual([
    { name: "claude", found: false, version: null },
    { name: "codex", found: false, version: null },
  ]);
  expect(result.out).toContain("Neither Claude Code nor Codex");
  await access(join(folder, claudeSkill, "SKILL.md"));
  await access(join(folder, codexSkill, "SKILL.md"));

  await fake("codex", bin, secret);
  const second = await invoke("--agent", "codex", "--json");
  expect(JSON.parse(second.out).agents[1]).toEqual({ name: "codex", found: true, version: null });
  expect(second.out + second.err).not.toContain(secret);
});

test("missing packed skill fails without writing anything", async () => {
  deps.skill = join(scratch, "missing");
  const result = await invoke();
  expect(result).toMatchObject({ code: 1, out: "", err: expect.stringContaining("Reinstall @little-stack/littledb") });
  expect(await readdir(folder)).toEqual([]);
});

test("protects edits across versions and upgrades an intact older installation", async () => {
  const old = join(scratch, "old");
  await cp(source, old, { recursive: true });
  const skillFile = join(old, "SKILL.md");
  await writeFile(skillFile, (await readFile(skillFile, "utf8")).replace(/version: "[^"]+"/, 'version: "0.1.0"'));
  deps.skill = old;
  expect((await invoke("--agent", "codex")).code).toBe(0);
  deps.skill = source;
  const destination = join(folder, codexSkill);
  const reference = join(destination, "references", "survey.md");
  const original = await readFile(reference, "utf8");
  await writeFile(reference, "old version edited");
  expect((await invoke("--agent", "codex")).err).toContain("--force");
  expect(await readFile(reference, "utf8")).toBe("old version edited");
  await writeFile(reference, original);
  const updated = await invoke("--agent", "codex", "--json");
  expect(JSON.parse(updated.out).installed[0].action).toBe("updated");
  await writeFile(reference, "current version edited");
  expect((await invoke("--agent", "codex")).code).toBe(1);
  expect(await readFile(reference, "utf8")).toBe("current version edited");
  expect((await invoke("--agent", "codex", "--force")).code).toBe(0);
  await checkedTree(source, destination);
  expect(JSON.parse((await invoke("--agent", "codex", "--json")).out).installed[0].action).toBe("unchanged");
});

test("refuses symlinks at the install boundary or inside a skill even with force", async () => {
  const outside = join(scratch, "outside");
  await mkdir(outside);
  await mkdir(join(folder, ".claude/skills"), { recursive: true });
  const skill = join(folder, claudeSkill);
  await symlink(outside, skill);
  expect((await invoke("--agent", "all", "--force")).code).toBe(1);
  expect(await readdir(outside)).toEqual([]);
  await expect(access(join(folder, codexSkill))).rejects.toMatchObject({ code: "ENOENT" });
  await rm(skill);
  expect((await invoke("--agent", "claude")).code).toBe(0);
  const reference = join(skill, "references", "survey.md");
  await rm(reference);
  await symlink(outside, reference);
  expect((await invoke("--agent", "claude", "--force")).code).toBe(1);
  expect(await readdir(outside)).toEqual([]);
  expect((await invoke(join(folder, claudeSkill, "references", "survey.md"))).code).toBe(1);
});

test("requires separate trust and launch confirmation before making writes", async () => {
  await fake("claude");
  expect((await invoke("--run", "--agent", "claude", "--yes")).err).toContain("--trust-project");
  expect((await invoke("--run", "--agent", "claude", "--trust-project")).err).toContain("explicit --yes");
  deps.confirm = vi.fn(async () => false);
  expect((await invoke("--run", "--agent", "claude", "--trust-project")).err).toContain("cancelled");
  expect(deps.confirm).toHaveBeenCalledOnce();
  expect(run).not.toHaveBeenCalled();
  expect(await readdir(folder)).toEqual([]);
  deps.confirm = async () => true;
  expect((await invoke("--run", "--agent", "claude", "--trust-project")).code).toBe(0);
  expect(run).toHaveBeenCalledOnce();
});

test("Claude starts with restricted tools, saves a session and usage, and never prints or logs payloads", async () => {
  await fake("claude");
  deps.env = { PATH: bin, PASS_THROUGH_FIXTURE: secret };
  run.mockImplementation(async (_, __, options) => {
    expect(options.env.PASS_THROUGH_FIXTURE).toBe(secret);
    await options.onLine(JSON.stringify({ type: "system", subtype: "init", session_id: claudeSession, cwd: secret }));
    await options.onLine(JSON.stringify({ type: "assistant", message: { content: [
      { type: "text", text: secret }, { type: "tool_use", name: secret, input: { file: secret } },
      { type: "tool_use", name: "Bash", input: { command: secret } },
    ] } }));
    await options.onLine(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: secret }] } }));
    await options.onLine(JSON.stringify({ type: "result", session_id: claudeSession, total_cost_usd: 0.125, result: secret }));
    return 3;
  });
  const result = await launch("claude");
  expect(result.code).toBe(3);
  const [executable, argv, options] = run.mock.calls[0]!;
  expect(executable).toBe(join(bin, "claude"));
  expect(argv).toEqual([
    "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits",
    "--setting-sources", "user,project", "--settings", JSON.stringify({
      disableAllHooks: true, permissions: {
        blockReadsOutsideWorkingDirectories: true,
        deny: ["Edit(./.claude/**)", "Read(./littledb-migration/run.jsonl)"],
      },
      sandbox: { enabled: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false },
    }), "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--no-chrome",
    "--tools", "Read,Glob,Grep,Edit,Write,Skill", "--disallowedTools", "mcp__*",
  ]);
  expect(options.prompt).toMatch(/^\/littledb-migrate/);
  expect(options.prompt).toContain("Ask the developer to run littledb migrate check");
  expect(result.err.match(/Run littledb migrate check manually/g)).toHaveLength(1);
  expect(run).toHaveBeenCalledOnce();
  expect(result.out).toContain("Agent requested a tool.");
  expect(result.out).toContain("$0.1250");
  const path = join(folder, runFile);
  const saved = await readFile(path, "utf8");
  expect(saved.trim().split("\n").map(line => JSON.parse(line))).toMatchObject([
    { type: "littledb.run", agent: "claude", continue: false, trustProject: true },
    { type: "session", sessionId: claudeSession },
    { type: "command" },
    { type: "usage", usage: { costUsd: 0.125 } },
    { type: "exit", code: 3, endedAt: expect.any(String) },
  ]);
  expect(result.out + result.err + saved).not.toContain(secret);
  expect((await stat(path)).mode & 0o777).toBe(0o600);

  run.mockResolvedValue(0);
  const again = await launch("claude", "--continue", "--say", secret);
  expect(again.code).toBe(0);
  expect(run.mock.calls[1]?.[1].slice(-2)).toEqual(["--resume", claudeSession]);
  expect(run.mock.calls[1]?.[2].prompt).toContain(secret);
  expect(run.mock.calls[1]?.[1].join(" ")).not.toContain(secret);
  expect(await readFile(join(folder, ignoreFile), "utf8")).toBe("/run.jsonl\n");
  expect(await readFile(path, "utf8")).not.toContain(secret);
});

test("Codex resumes only the saved UUID in the same folder with sandbox and approvals intact", async () => {
  gitProject();
  await fake("codex");
  await file(join(folder, ignoreFile), "# keep this\n*.local\n");
  run.mockImplementation(async (_, __, options) => {
    await options.onLine(JSON.stringify({ type: "thread.started", thread_id: codexSession, text: secret }));
    await options.onLine(JSON.stringify({ type: "item.started", item: { type: "command_execution", command: secret } }));
    await options.onLine(JSON.stringify({ type: "item.completed", item: { type: "command_execution", aggregated_output: secret } }));
    await options.onLine(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 4, cached_input_tokens: 2, secret } }));
    await options.onLine(JSON.stringify({ type: "error", message: secret }));
    return 0;
  });
  expect((await launch("codex", "--continue")).err).toContain("No saved migration session");
  expect(run).not.toHaveBeenCalled();
  const result = await launch("codex");
  expect(result.code).toBe(0);
  const options = [
    "--sandbox", "workspace-write", "-c", 'approval_policy="on-request"',
    "--disable", "hooks", "--disable", "plugins", "--disable", "apps", "--disable", "goals",
    "-c", "sandbox_workspace_write.network_access=false", "-c", "sandbox_workspace_write.writable_roots=[]",
    "-c", 'web_search="disabled"', "-c", "notify=[]", "-c", 'project_root_markers=[".git"]',
    "-c", "allow_login_shell=false", "-c", 'shell_environment_policy.inherit="core"', "exec",
  ];
  expect(run.mock.calls[0]?.[1]).toEqual([...options, "--ignore-user-config", "--json", "-"]);
  expect(run.mock.calls[0]?.[2].prompt).toMatch(/^\$littledb-migrate/);
  expect(run.mock.calls[0]?.[2].prompt).toContain("Include --run-project");
  expect(result.out).toContain("12 input (2 cached), 4 output");
  expect(git("check-ignore", runFile)).toBe(runFile + "\n");
  expect(await readFile(join(folder, ignoreFile), "utf8")).toBe("# keep this\n*.local\n/run.jsonl\n");
  expect((await launch("codex", "--continue")).code).toBe(0);
  expect(run.mock.calls[1]?.[1]).toEqual([...options, "resume", "--ignore-user-config", "--json", codexSession, "-"]);
  expect(run.mock.calls[1]?.[2].prompt).toMatch(/^Go on\./);
  const original = await readFile(join(folder, runFile), "utf8");
  expect(original.trim().split("\n").map(line => JSON.parse(line)).filter(event => event.type === "command"))
    .toEqual([{ type: "command" }, { type: "command" }]);
  expect(result.out + result.err + original).not.toContain(secret);

  const sibling = join(folder, "other");
  await file(join(sibling, runFile), original);
  await chmod(join(sibling, runFile), 0o600);
  expect((await launch("codex", sibling, "--continue")).err).toContain("No saved migration session");
  expect(run).toHaveBeenCalledTimes(2);
});

test("refuses project Codex config, symlinked logs and tracked logs before spawning", async () => {
  gitProject();
  await fake("codex");
  await fake("claude");
  await file(join(folder, ".claude/settings.json"), '{"hooks":[]}');
  expect((await launch("claude")).err).toContain("helpers outside the sandbox");
  await file(join(folder, ".codex/config.toml"), "[mcp_servers.project]\ncommand = 'do-not-run'\n");
  expect((await launch("codex")).err).toContain("helpers outside the sandbox");
  await rm(join(folder, ".codex/config.toml"));
  const outside = join(scratch, "unmodified");
  await file(outside, "outside");
  await mkdir(join(folder, "littledb-migration"));
  await symlink(outside, join(folder, runFile));
  expect((await launch("codex")).code).toBe(1);
  expect(await readFile(outside, "utf8")).toBe("outside");
  await rm(join(folder, runFile));
  await symlink(outside, join(folder, ignoreFile));
  expect((await launch("codex")).code).toBe(1);
  expect(await readFile(outside, "utf8")).toBe("outside");
  await rm(join(folder, ignoreFile));
  await file(join(folder, runFile), "tracked");
  git("add", "--", runFile);
  expect((await launch("codex")).err).toContain("untracked");
  expect(run).not.toHaveBeenCalled();
});

test("takes a lock during a run and refuses to resume an older session after a new run has no ID", async () => {
  await fake("claude");
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const done = new Promise<void>(resolve => { release = resolve; });
  run.mockImplementationOnce(async (_, __, options) => {
    start();
    await done;
    await options.onLine(JSON.stringify({ type: "result", session_id: claudeSession }));
    return 0;
  });
  const active = launch("claude");
  await Promise.race([started, active.then(() => { throw new Error("Expected the fake agent to start"); })]);
  try {
    expect((await launch("claude")).err).toContain("Could not lock");
    expect(run).toHaveBeenCalledOnce();
  } finally {
    release();
    await active;
  }
  run.mockResolvedValueOnce(1);
  expect((await launch("claude")).code).toBe(1);
  expect((await launch("claude", "--continue")).err).toContain("No saved migration session");
  expect(run).toHaveBeenCalledTimes(2);
});

test("runs a fake executable via the real process runner, masks stderr, and carries the inherited sign-in environment", async () => {
  const executable = join(bin, "claude");
  await file(executable, `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '2.1.337 (Claude Code)\\n'
  exit 0
fi
IFS= read -r prompt
[ "$prompt" = "/littledb-migrate" ] && [ "$PASS_THROUGH_FIXTURE" = "${secret}" ] || exit 7
printf '%s\\n' '{"type":"result","session_id":"${claudeSession}","result":"${secret}"}'
printf '%s\\n' "${secret}" >&2
exit 4
`);
  await chmod(executable, 0o755);
  deps.env = { PATH: bin, PASS_THROUGH_FIXTURE: secret };
  deps.run = runLocalAgent;
  const result = await launch("claude");
  expect(result.code).toBe(4);
  expect(result.out).toContain("--continue");
  expect(result.out + result.err + await readFile(join(folder, runFile), "utf8")).not.toContain(secret);
});

test.each([0, 4])("binds checks to the current CLI and removes the launcher after exit %i", async (exitCode) => {
  gitProject();
  await fake("codex");
  const outside = join(scratch, "project-other");
  await file(join(outside, "agent.ts"), "// outside fixture\n");
  await file(join(folder, "nested", "agent.ts"), "// inside fixture\n");
  await symlink(outside, join(folder, "linked"));
  let launcher: string | undefined;
  run.mockImplementationOnce(async (_, __, { cwd, env }) => {
    launcher = env.PATH?.split(delimiter)[0];
    expect(dirname(launcher!)).toBe(scratch);
    const [dir, executable] = await Promise.all([stat(launcher!), stat(join(launcher!, "littledb"))]);
    for (const info of [dir, executable]) {
      expect(info.uid).toBe(process.getuid?.());
      expect(info.mode & 0o777).toBe(0o700);
    }
    expect(await readdir(launcher!)).toEqual(["littledb"]);
    const check = (args: string[], root?: string) => spawnSync("littledb", args, {
      cwd, env: { PATH: env.PATH, [migrationCheckRoot]: root }, encoding: "utf8",
    });
    expect(check(["migrate", "check", "--help"])).toMatchObject({
      status: 0, stdout: expect.stringContaining("littledb migrate check [folder]"),
    });
    expect(check(["migrate", "check", "nested", "--only", "folder"])).toMatchObject({
      status: 0, stdout: expect.stringContaining("Found agent.ts"),
    });
    expect(check(["doctor", "--help"])).toMatchObject({ status: 2, stdout: "" });
    for (const [target, root] of [[outside, outside], ["../project-other", ""], ["linked", undefined]] as const) {
      expect(check(["migrate", "check", target, "--only", "folder", "--json"], root)).toMatchObject({
        status: 2, stdout: "", stderr: "Choose an existing folder inside the trusted migration project.\n",
      });
    }
    return exitCode;
  });
  expect((await launch("codex")).code).toBe(exitCode);
  await expect(access(launcher!)).rejects.toMatchObject({ code: "ENOENT" });
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("uses the manual Claude path and refuses Codex when the CLI comes from the checkout", async () => {
  gitProject();
  await fake("claude");
  await fake("codex");
  deps.checkLauncher.entry = join(folder, "cli.mjs");
  await file(deps.checkLauncher.entry, "// fixture\n");
  expect((await launch("claude")).code).toBe(0);
  expect(run.mock.calls[0]?.[2].env.PATH?.split(delimiter)[0]).toBe(bin);
  const codex = await launch("codex");
  expect(codex.code).toBe(1);
  expect(codex.err).toContain("Could not create a private migration check launcher");
  expect(run).toHaveBeenCalledOnce();
});

test("Codex accepts a CLI only the user's own group can write and names an entry other users can change", async () => {
  gitProject();
  await fake("codex");
  const installed = join(scratch, "installed");
  const entry = join(installed, "cli.mjs");
  deps.checkLauncher.entry = entry;
  await file(entry, "// fixture\n");
  // Umask 002 leaves installs group-writable for the user's private primary group.
  await chmod(installed, 0o775);
  await chmod(entry, 0o664);
  const accepted = await launch("codex");
  expect(accepted.code, accepted.err).toBe(0);
  expect(run).toHaveBeenCalledOnce();
  const launcher = run.mock.calls[0]?.[2].env.PATH?.split(delimiter)[0] ?? "";
  expect(launcher.startsWith(join(scratch, ".littledb-migrate-"))).toBe(true);

  const otherGroup = process.getgroups?.().find(group => group !== process.getgid?.());
  if (otherGroup !== undefined) {
    await chown(entry, -1, otherGroup);
    const shared = await launch("codex");
    expect(shared.code).toBe(1);
    expect(shared.err).toContain(`another user can change ${entry}`);
    await chown(entry, -1, process.getgid?.() ?? -1);
  }
  await chmod(entry, 0o666);
  const open = await launch("codex");
  expect(open.code).toBe(1);
  expect(open.err).toContain(`another user can change ${entry}`);
  expect(run).toHaveBeenCalledOnce();
});

test("removes the launcher when the subprocess is interrupted", async () => {
  const executable = join(bin, "claude");
  const fixture = join(scratch, "agent.mjs");
  await file(executable, `#!/bin/sh
if [ "$1" = "--version" ]; then
  printf '2.1.337 (Claude Code)\\n'
  exit 0
fi
exec "$FIXTURE_NODE" "$FIXTURE_AGENT"
`);
  await chmod(executable, 0o755);
  await file(fixture, `
process.stdout.write(JSON.stringify({type: 'assistant', message: {content: [{type: 'text'}]}}) + '\\n');
setInterval(() => {}, 1000);
`);
  const migrationEntry = new URL("../../dist/cli/migrate.js", import.meta.url).href;
  const runner = spawn(process.execPath, ["--input-type=module", "-e", `
import { runMigration } from ${JSON.stringify(migrationEntry)};
import { runLocalAgent } from ${JSON.stringify(new URL("../../dist/cli/migrate-agents.js", import.meta.url).href)};
const [cwd, skill, home, entry] = process.argv.slice(1);
process.exitCode = await runMigration(["--run", "--agent", "claude", "--trust-project", "--yes"],
  console.log, console.error, { cwd, env: process.env, skill, checkLauncher: { home, entry }, run: runLocalAgent });
`, folder, source, scratch, checkEntry], {
    env: { PATH: bin, FIXTURE_NODE: process.execPath, FIXTURE_AGENT: fixture },
    stdio: ["ignore", "pipe", "ignore"],
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    runner.once("close", resolve);
    runner.once("error", reject);
  });
  try {
    for await (const line of createInterface({ input: runner.stdout })) {
      if (line !== "Agent produced a response.") continue;
      const dirs = (await readdir(scratch)).filter(name => name.startsWith(".littledb-migrate-"));
      expect(dirs).toHaveLength(1);
      runner.kill("SIGINT");
    }
    expect(await exited).toBe(130);
    expect((await readdir(scratch)).some(name => name.startsWith(".littledb-migrate-"))).toBe(false);
  } finally {
    runner.kill("SIGTERM");
    await exited;
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("CLI dispatch exposes all three migrate help forms and refuses unknown args without echoing them", async () => {
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await main(["migrate", "--help"], false, { migrationLauncher: deps });
    const help = stdout.mock.calls.map(([entry]) => entry).join("");
    expect(help).toContain("littledb migrate [folder] [--agent");
    expect(help).toContain("littledb migrate [folder] --run");
    expect(help).toContain("littledb migrate check");
  } finally {
    stdout.mockRestore();
  }
  const result = await invoke("--" + secret);
  expect(result.code).toBe(2);
  expect(result.err).not.toContain(secret);
});
