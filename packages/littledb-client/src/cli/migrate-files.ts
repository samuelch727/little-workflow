import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const skillName = "littledb-migrate";
export const packedSkill = fileURLToPath(new URL(`../../skills/${skillName}/`, import.meta.url));
export const agents = ["claude", "codex"] as const;
export type Agent = typeof agents[number];
const skillDirectory = { claude: ".claude", codex: ".agents" };
export const invocation = { claude: `/${skillName}`, codex: `$${skillName}` };
export const migrationCheckRoot = "LITTLEDB_MIGRATION_CHECK_ROOT";
export const migrationReportUsage = "migrate report [folder] [--show] [--send]";
export const migrationReportUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![\s\S])/;

export class MigrationError extends Error {}

export function inside(root: string, path: string) {
  const fromRoot = relative(root, path);
  return fromRoot !== ".." && !fromRoot.startsWith(".." + sep) && !isAbsolute(fromRoot);
}

export async function info(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
}

// Check each component in order so a symlink or a special file is never used as a directory.
export async function directory(path: string, create = false): Promise<boolean> {
  const parent = dirname(path);
  if (parent !== path && !await directory(parent, create)) return false;
  let entry = await info(path);
  if (!entry && create) {
    await mkdir(path, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    entry = await info(path);
  }
  if (!entry) return false;
  if (!entry.isDirectory()) throw new MigrationError("Migration directories must be real directories. Symlinks are refused.");
  return true;
}

export async function regularFile(path: string, limit: number) {
  if (!await directory(dirname(path))) return;
  const entry = await info(path);
  if (!entry) return;
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > limit) {
    throw new MigrationError("Migration requires bounded regular files. Symlinks, hard links and special files are refused.");
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await file.stat();
    if (!current.isFile() || current.nlink !== 1 || current.dev !== entry.dev || current.ino !== entry.ino) {
      throw new MigrationError("A migration file changed while being opened. Try again after the other operation finishes.");
    }
    const buffer = Buffer.alloc(Math.min(current.size, limit) + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead > limit || bytesRead !== current.size) throw new MigrationError("A migration file is too large or changed while being read.");
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

export async function gitRoot(path: string): Promise<string | undefined> {
  for (let current = path; ; current = dirname(current)) {
    const path = join(current, ".git");
    const marker = await info(path);
    if (marker?.isSymbolicLink()) throw new MigrationError("A symlinked Git directory is unsupported for migration.");
    if (marker?.isDirectory() && (await info(join(path, "HEAD")))?.isFile()) return current;
    if (marker?.isFile() && marker.size <= 4096 && marker.nlink === 1) {
      const pointer = await regularFile(path, 4096);
      if (pointer?.toString("utf8").startsWith("gitdir: ")) return current;
    }
    if (current === dirname(current)) return;
  }
}

const receiptName = ".littledb-install.json";
const versionPattern = "[0-9]+\\.[0-9]+\\.[0-9]+(?:-[a-zA-Z0-9.-]+)?(?:\\+[a-zA-Z0-9.-]+)?";

function skillVersion(file: Buffer | undefined) {
  const header = file?.toString("utf8").match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  if (!header || !/^name:\s*littledb-migrate\s*$/m.test(header)) return;
  return header.match(new RegExp(`^metadata:[ \\t]*\\r?\\n(?:[ \\t]+[^\\r\\n]*\\r?\\n)*?[ \\t]+version:[ \\t]*(?:"(${versionPattern})"|'(${versionPattern})'|(${versionPattern}))[ \\t]*\\r?$`, "m"))
    ?.slice(1).find(Boolean);
}

type SkillTree = { files: Map<string, Buffer>; folders: string[]; digest: string; version: string | undefined };

async function readSkillTree(root: string): Promise<SkillTree | undefined> {
  if (!await directory(root)) return;
  const files = new Map<string, Buffer>();
  const folders: string[] = [];
  let entries = 0;
  let bytes = 0;
  const digest = createHash("sha256");
  async function walk(path: string, prefix: string) {
    if (!await directory(path)) throw new MigrationError("A migration skill directory disappeared.");
    for (const name of (await readdir(path)).sort()) {
      const relative = prefix + name;
      const child = join(path, name);
      if (++entries > 128) throw new MigrationError("The migration skill contains too many entries.");
      if ((await info(child))?.isDirectory()) {
        folders.push(relative);
        digest.update(JSON.stringify(["directory", relative]));
        await walk(child, relative + "/");
      } else {
        const data = await regularFile(child, 512 * 1024 - bytes);
        if (!data) throw new MigrationError("A migration skill file disappeared.");
        bytes += data.length;
        files.set(relative, data);
        if (relative !== receiptName) {
          digest.update(JSON.stringify(["file", relative, createHash("sha256").update(data).digest("hex")]));
        }
      }
    }
  }
  await walk(root, "");
  return { files, folders, digest: digest.digest("hex"), version: skillVersion(files.get("SKILL.md")) };
}

export async function readPackedSkill(path: string) {
  const skill = await readSkillTree(resolve(path));
  if (!skill?.version || skill.files.has(receiptName)) {
    throw new MigrationError("This copy of the package has no usable migration skill. Reinstall @little-stack/littledb.");
  }
  return { ...skill, version: skill.version };
}

type PackedSkill = Awaited<ReturnType<typeof readPackedSkill>>;
type Install = { agent: Agent; path: string; version: string; action: "installed" | "updated" | "unchanged" };

function matchesReceipt(tree: SkillTree) {
  try {
    const receipt = JSON.parse(tree.files.get(receiptName)?.toString("utf8") ?? "null");
    return receipt?.version === tree.version && receipt?.digest === tree.digest;
  } catch {
    return false;
  }
}

async function planInstall(folder: string, agent: Agent, source: PackedSkill, force: boolean): Promise<Install> {
  const path = join(folder, skillDirectory[agent], "skills", skillName);
  const current = await readSkillTree(path);
  let action: Install["action"] = "installed";
  if (current) {
    if (!current.version) throw new MigrationError(`The existing ${agent} skill has no LittleDB migration version. Move it aside before installing.`);
    if (current.digest === source.digest) action = "unchanged";
    else {
      if (!force && (current.version === source.version || !matchesReceipt(current))) {
        throw new MigrationError(`The existing ${agent} migration skill has edits or no installation record. Review it before using --force.`);
      }
      action = "updated";
    }
  }
  return { agent, path, version: source.version, action };
}

export async function installSkills(folder: string, selected: Agent[], source: PackedSkill, force: boolean) {
  const plans = await Promise.all(selected.map(agent => planInstall(folder, agent, source, force)));
  for (let index = 0; index < plans.length; index++) {
    const plan = plans[index]!;
    if (plan.action === "unchanged") continue;
    const parent = dirname(plan.path);
    await directory(parent, true);
    const lock = join(parent, ".littledb-migrate-install.lock");
    await mkdir(lock, { mode: 0o700 }).catch(() => {
      throw new MigrationError("Could not lock the migration skill for installation. Check for another installer.");
    });
    try {
      // Recheck after locking so another invocation cannot invalidate the preflight.
      const current = await planInstall(folder, plan.agent, source, force);
      plans[index] = current;
      if (current.action === "unchanged") continue;
      const staging = await mkdtemp(join(parent, ".littledb-migrate-"));
      let keepBackup = false;
      try {
        const replacement = join(staging, "new");
        const backup = join(staging, "previous");
        await mkdir(replacement);
        for (const path of source.folders) await mkdir(join(replacement, path));
        for (const [path, bytes] of source.files) await writeFile(join(replacement, path), bytes, { flag: "wx" });
        await writeFile(join(replacement, receiptName), JSON.stringify({ version: source.version, digest: source.digest }) + "\n", { flag: "wx" });
        await directory(parent);
        const beforeReplace = await planInstall(folder, plan.agent, source, force);
        if (beforeReplace.action === "unchanged") {
          plans[index] = beforeReplace;
          continue;
        }
        if (beforeReplace.action === "updated") {
          await rename(plan.path, backup);
          keepBackup = true;
        }
        plans[index] = beforeReplace;
        try {
          await rename(replacement, plan.path);
          keepBackup = false;
        } catch (error) {
          if (keepBackup) {
            await rename(backup, plan.path).catch(() => {
              throw new MigrationError("Could not restore the previous skill. Recover it from the .littledb-migrate-* staging directory beside the skill folder.");
            });
            keepBackup = false;
          }
          throw error;
        }
      } finally {
        if (!keepBackup && await directory(staging)) await rm(staging, { recursive: true });
      }
    } finally {
      if (await directory(lock)) await rmdir(lock);
    }
  }
  return plans;
}

const nodeStacks: Record<string, string> = {
  ai: "Vercel AI SDK",
  "@openai/agents": "OpenAI Agents SDK",
  "@langchain/langgraph": "LangGraph",
  "@anthropic-ai/claude-agent-sdk": "Claude Agent SDK",
};
const pythonStacks: Record<string, string> = {
  "openai-agents": "OpenAI Agents SDK",
  langgraph: "LangGraph",
  "claude-agent-sdk": "Claude Agent SDK",
};

export async function detectStack(folder: string) {
  const read = (name: string) => regularFile(join(folder, name), 1024 * 1024).catch(() => undefined);
  const [manifest, toml, requirements] = await Promise.all([read("package.json"), read("pyproject.toml"), read("requirements.txt")]);
  const detected = new Set<string>();
  if (manifest) {
    try {
      const pkg = JSON.parse(manifest.toString("utf8"));
      for (const group of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        for (const [name, stack] of Object.entries(nodeStacks)) {
          if (Object.hasOwn(pkg?.[group] ?? {}, name)) detected.add(stack);
        }
      }
    } catch {
      // A malformed manifest does not prevent setup.
    }
  }
  const addPython = (specifier: string) => {
    const name = specifier.match(/^\s*([\w.-]+)(?=\s|[<>=!~;\[@]|$)/)?.[1]?.toLowerCase().replace(/[-_.]+/g, "-");
    if (name && Object.hasOwn(pythonStacks, name)) detected.add(pythonStacks[name]!);
  };
  for (const line of requirements?.toString("utf8").split(/\r?\n/) ?? []) addPython(line);
  let poetry = false;
  let list = false;
  for (const raw of toml?.toString("utf8").split(/\r?\n/) ?? []) {
    const line = raw.trim();
    if (line.startsWith("#")) continue;
    if (/^\[[\w.]/.test(line)) poetry = /^\[tool\.poetry(?:\.group\.[^.\]]+)?\.(?:dev-)?dependencies\]/.test(line);
    const assignment = line.match(/^([\w.-]+)\s*=\s*(.*)$/);
    if (poetry && assignment?.[1]) addPython(assignment[1]);
    if (assignment?.[1] === "dependencies" && assignment[2]?.startsWith("[")) list = true;
    if (!list) continue;
    // PEP 621 dependencies are strings. Quoted environment markers stay inside their specifier.
    for (const entry of line.matchAll(/"([^"]*)"|'([^']*)'|#.*/g)) {
      const specifier = entry[1] ?? entry[2];
      if (specifier !== undefined) addPython(specifier);
    }
    if (/\]\s*(?:#.*)?$/.test(line)) list = false;
  }
  return [...detected];
}
