import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join, parse } from "node:path";
import { promisify } from "node:util";
import { agents, info, inside, invocation, migrationCheckRoot, MigrationError, type Agent } from "./migrate-files.js";

const exec = promisify(execFile);

type Executable = { path: string; searchPath: string; dev: number; ino: number; mtimeMs: number };
export type DetectedAgent = { name: Agent; executable: Executable | undefined; version: string | null };

/** Returns the first entry on the way to the root that another local user could change, or undefined. */
async function untrustedEntry(path: string, file: boolean): Promise<string | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined) return path;
  const gid = process.getgid?.();
  // In user namespaces the filesystem root owner may have a mapped UID.
  const systemOwner = (await lstat(parse(path).root)).uid;
  for (let current = path; ; current = dirname(current)) {
    const entry = await lstat(current);
    if (entry.uid !== 0 && entry.uid !== uid && entry.uid !== systemOwner) return current;
    const validKind = file && current === path ? entry.isFile() : entry.isDirectory();
    if (!validKind) return current;
    // Umask 002 systems make files group-writable for the user's own primary group, which is still the user.
    const othersWrite = entry.gid === gid ? 0o002 : 0o022;
    // A sticky ancestor such as /tmp protects owned entries from other local users.
    if ((entry.mode & othersWrite) !== 0 && (current === path || !(entry.mode & 0o1000))) return current;
    if (current === dirname(current)) return undefined;
  }
}

async function trustedPath(path: string, file: boolean) {
  return await untrustedEntry(path, file) === undefined;
}

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

export async function withMigrationCheckLauncher(
  { agent, folder, roots, home, entry }: { agent: Agent; folder: string; roots: string[]; home: string; entry: string },
  use: (launcher: string | undefined) => Promise<number>,
) {
  let directory: string | undefined;
  let launcher: string | undefined;
  let interrupted: number | undefined;
  const interrupt = () => { interrupted ??= 130; };
  const terminate = () => { interrupted ??= 143; };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    try {
      const [parent, node, cli] = await Promise.all([realpath(home), realpath(process.execPath), realpath(entry)]);
      const inCheckout = [parent, node, cli].find(path => roots.some(root => inside(root, path)));
      if (inCheckout) throw new Error(`${inCheckout} is inside the migration project`);
      const untrusted = await untrustedEntry(parent, false) ?? await untrustedEntry(node, true) ?? await untrustedEntry(cli, true);
      if (untrusted) throw new Error(`another user can change ${untrusted}`);
      // Use the developer's home, outside the checkout and the usual writable sandbox directories.
      directory = await mkdtemp(join(parent, ".littledb-migrate-"));
      const untrustedDirectory = directory.includes(delimiter) ? directory : await untrustedEntry(directory, false);
      if (untrustedDirectory) throw new Error(`another user can change ${untrustedDirectory}`);
      await writeFile(join(directory, "littledb"), `#!/bin/sh
if [ "$1" != migrate ] || [ "$2" != check ]; then
  printf '%s\\n' 'This launcher only runs littledb migrate check.' >&2
  exit 2
fi
unset NODE_OPTIONS NODE_PATH
export ${migrationCheckRoot}=${shellQuote(folder)}
exec ${shellQuote(node)} ${shellQuote(cli)} "$@"
`, { mode: 0o700, flag: "wx" });
      launcher = directory;
    } catch (error) {
      if (interrupted !== undefined) return interrupted;
      // Claude starts with file and skill tools, so its manual-check path can still run.
      if (agent === "codex") {
        const reason = error instanceof Error ? ` (${error.message})` : "";
        throw new MigrationError(`Could not create a private migration check launcher outside the checkout${reason}. Use the skill interactively.`);
      }
    }
    if (interrupted !== undefined) return interrupted;
    const code = await use(launcher);
    return interrupted ?? code;
  } finally {
    try {
      if (directory) await rm(directory, { recursive: true, force: true });
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", terminate);
    }
  }
}

export async function executableLookup(path: string | undefined, roots: string[]) {
  const directories = new Set<string>();
  for (const entry of path?.split(delimiter) ?? []) {
    if (!isAbsolute(entry) || roots.some(root => inside(root, entry))) continue;
    try {
      const resolved = await realpath(entry);
      if (!roots.some(root => inside(root, resolved)) && await trustedPath(resolved, false)) directories.add(resolved);
    } catch {
      // A PATH directory can be absent or unreadable.
    }
  }
  const searchPath = [...directories].join(delimiter);
  return async (name: Agent | "git"): Promise<Executable | undefined> => {
    for (const directory of directories) {
      try {
        const candidate = join(directory, name);
        const path = await realpath(candidate);
        if (roots.some(root => inside(root, path)) || !await trustedPath(path, true)) continue;
        const link = await lstat(candidate);
        const systemOwner = (await lstat(parse(candidate).root)).uid;
        if (link.uid !== 0 && link.uid !== process.getuid?.() && link.uid !== systemOwner) continue;
        await access(path, constants.X_OK);
        const { dev, ino, mtimeMs } = await stat(path);
        return { path, searchPath, dev, ino, mtimeMs };
      } catch {
        // Try the next vetted directory.
      }
    }
  };
}

export async function detectAgents(find: Awaited<ReturnType<typeof executableLookup>>): Promise<DetectedAgent[]> {
  return Promise.all(agents.map(async name => {
    const executable = await find(name);
    let version: string | null = null;
    if (executable) {
      try {
        const { stdout } = await exec(executable.path, ["--version"], {
          cwd: dirname(executable.path), env: { PATH: executable.searchPath }, timeout: 3_000, maxBuffer: 4096,
        });
        const pattern = name === "claude"
          ? /^(\d+\.\d+\.\d+(?:-[\w.-]+)?) \(Claude Code\)$/
          : /^codex-cli (\d+\.\d+\.\d+(?:-[\w.-]+)?)$/;
        version = stdout.trim().match(pattern)?.[1] ?? null;
      } catch {
        // Version probes are advisory. Never print their raw output or errors.
      }
    }
    return { name, executable, version };
  }));
}

export async function gitPathState(git: Executable | undefined, cwd: string, kind: "tracked" | "ignored") {
  if (!git) return undefined;
  const args = kind === "tracked" ? ["ls-files", "--error-unmatch"] : ["check-ignore", "--quiet"];
  try {
    await exec(git.path, ["-c", "core.fsmonitor=false", ...args, "--", "littledb-migration/run.jsonl"], {
      cwd, env: { PATH: git.searchPath, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      timeout: 3_000, maxBuffer: 4096,
    });
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === 1 ? false : undefined;
  }
}

export function agentArguments(agent: Agent, session?: string) {
  if (agent === "claude") {
    const settings = {
      disableAllHooks: true,
      permissions: {
        blockReadsOutsideWorkingDirectories: true,
        deny: ["Edit(./.claude/**)", "Read(./littledb-migration/run.jsonl)"],
      },
      sandbox: { enabled: true, allowUnsandboxedCommands: false, autoAllowBashIfSandboxed: false },
    };
    return [
      "-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits",
      "--setting-sources", "user,project", "--settings", JSON.stringify(settings),
      "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--no-chrome",
      "--tools", "Read,Glob,Grep,Edit,Write,Skill", "--disallowedTools", "mcp__*",
      ...(session ? ["--resume", session] : []),
    ];
  }
  return [
    "--sandbox", "workspace-write", "-c", 'approval_policy="on-request"',
    "--disable", "hooks", "--disable", "plugins", "--disable", "apps", "--disable", "goals",
    "-c", "sandbox_workspace_write.network_access=false",
    "-c", "sandbox_workspace_write.writable_roots=[]",
    "-c", 'web_search="disabled"', "-c", "notify=[]", "-c", 'project_root_markers=[".git"]',
    "-c", "allow_login_shell=false", "-c", 'shell_environment_policy.inherit="core"',
    "exec", ...(session ? ["resume"] : []), "--ignore-user-config", "--json",
    ...(session ? [session] : []), "-",
  ];
}

export function agentPrompt(agent: Agent, session: string | undefined, answer: string | undefined) {
  const checks = agent === "claude"
    ? "The shell is unavailable. Ask the developer to run littledb migrate check and share the results. "
    : "Use the shell only for littledb migrate check. Include --run-project for build, typecheck and smoke checks in this trusted checkout. ";
  const instruction = "Use the installed littledb-migrate skill. Stop at the next human checkpoint. " +
    "The developer explicitly trusts this checkout for local migration work. Use synthetic data and fakes. " +
    checks +
    "Keep work local. Leave deploys, network commands, real tools, package installation and commits to the developer. " +
    "Skip checks that require unavailable permissions and record them in the migration notes. Do not access run.jsonl.";
  return session ? `${answer ?? "Go on."}\n\n${instruction}` : `${invocation[agent]}\n\n${instruction}`;
}

type RunOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  prompt: string;
  onLine: (line: string) => Promise<void>;
};
export type RunAgent = (executable: string, args: string[], options: RunOptions) => Promise<number>;

export const runLocalAgent: RunAgent = async (executable, args, { cwd, env, onLine, prompt }) => {
  const child = spawn(executable, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "ignore"] });
  const exit = new Promise<number>((resolve) => {
    child.once("error", () => resolve(1));
    child.once("close", (code, signal) => resolve(code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1)));
  });
  function signal(which: "SIGINT" | "SIGTERM") {
    if (child.pid !== undefined) {
      try { process.kill(-child.pid, which); } catch { /* The agent may have exited. */ }
    }
  }
  const interrupt = () => signal("SIGINT");
  const terminate = () => signal("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  // Prompt text is confined to stdin even when a caller supplies --say.
  child.stdin.on("error", () => {});
  child.stdin.end(prompt);
  try {
    let pending = "";
    let discard = false;
    for await (const chunk of child.stdout.setEncoding("utf8") as AsyncIterable<string>) {
      const lines = chunk.split("\n");
      for (const [index, part] of lines.entries()) {
        if (!discard && pending.length + part.length <= 1024 * 1024) pending += part;
        else discard = true;
        if (index < lines.length - 1) {
          if (!discard) await onLine(pending);
          pending = "";
          discard = false;
        }
      }
    }
    if (pending && !discard) await onLine(pending);
    return await exit;
  } catch (error) {
    terminate();
    await exit;
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
};

export async function projectAgentConfig(agent: Agent, folder: string, root: string) {
  const [configuration, ...names] = agent === "claude"
    ? [".claude", "settings.json"] as const : [".codex", "config.toml", "rules"] as const;
  for (let current = folder; ; current = dirname(current)) {
    const path = join(current, configuration);
    const entry = await info(path);
    if (entry) {
      if (!entry.isDirectory()) return true;
      for (const name of names) if (await info(join(path, name))) return true;
    }
    if (current === root || current === dirname(current)) return false;
  }
}

export async function sameExecutable(executable: Executable) {
  // Recheck after interactive consent. A missing or replaced path takes the manual path.
  try {
    if ((await realpath(executable.path)) !== executable.path || !await trustedPath(executable.path, true)) return false;
    const { dev, ino, mtimeMs } = await stat(executable.path);
    return dev === executable.dev && ino === executable.ino && mtimeMs === executable.mtimeMs;
  } catch {
    return false;
  }
}
