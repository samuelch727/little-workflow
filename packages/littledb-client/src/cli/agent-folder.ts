import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  checkFolderPaths, MAX_SOURCE_BYTES, MAX_SOURCE_FILE_BYTES, MAX_SOURCE_FILES,
  checkDirectoryName, privateSourceName, sourcePath, type SourceFile,
} from "../agents/source.js";
import { CliError } from "./auth.js";

export const fileHash = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const runGit = promisify(execFile);

type SourceLimit = "file count" | "size";
class SourceLimitError extends CliError {
  constructor(readonly limit: SourceLimit, message: string) { super(message); }
}

async function statPath(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function checkDirectory(path: string, create = false): Promise<boolean> {
  const root = parse(path).root;
  let dir = root;
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    dir = join(dir, part);
    let current = await statPath(dir);
    if (!current && !create) return false;
    if (!current) {
      await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      current = await statPath(dir);
    }
    if (!current?.isDirectory()) throw new CliError("An agent folder path crosses a symbolic link or non-directory.");
  }
  return true;
}

async function readLocalFile(path: string, max: number): Promise<Buffer<ArrayBuffer>> {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1) throw new CliError("Agent folders require regular files without external links.");
    if (info.size > max) throw new SourceLimitError("size", "A file exceeds the allowed size.");
    const bytes = Buffer.alloc(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new CliError("A local file changed while it was being read.");
    return bytes.subarray(0, length);
  } finally { await file.close(); }
}

/** Only fall back to a directory walk after confirming there is no Git worktree marker. */
async function gitSourcePaths(folder: string): Promise<string[] | undefined> {
  try {
    if (["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"].some((name) => process.env[name] !== undefined))
      throw new Error("Git checkout override is set.");
    let root = folder;
    while (true) {
      const marker = await statPath(join(root, ".git"));
      if (marker) {
        if (!marker.isDirectory() && !marker.isFile()) throw new Error("Unsupported Git checkout marker.");
        break;
      }
      const parent = dirname(root);
      if (parent === root) return undefined;
      root = parent;
    }
    const options = { cwd: folder, encoding: "buffer" as const, maxBuffer: 8 * 1024 * 1024 };
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const top = await runGit("git", ["rev-parse", "--show-toplevel"], options);
    const reported = decoder.decode(top.stdout);
    const gitRoot = reported.slice(0, -1);
    if (top.stderr.length || !reported.endsWith("\n") || !isAbsolute(gitRoot) || relative(root, gitRoot) !== "")
      throw new Error("Git resolved a different worktree.");
    // Git reports paths relative to its working directory, even for a nested agent folder.
    const { stdout, stderr } = await runGit("git",
      ["--literal-pathspecs", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "."], options);
    if (stderr.length || stdout.length && stdout.at(-1) !== 0) throw new Error("Incomplete Git listing.");
    // Git can represent filenames that aren't UTF-8. Replacing invalid bytes could select a different file.
    const list = decoder.decode(stdout);
    return list ? [...new Set(list.slice(0, -1).split("\0"))] : [];
  } catch {
    throw new CliError("Could not safely list agent source with Git. Use --no-source to deploy only the bundle.");
  }
}

type CapturedSource = { file: SourceFile; data: Buffer<ArrayBuffer> }[];

export async function captureAgentSource(folder: string): Promise<{ source: CapturedSource } | { limit: SourceLimit }> {
  const root = resolve(folder);
  if (!await checkDirectory(root)) throw new CliError("The agent source directory is unavailable.");
  const candidates: { path: string; location: string }[] = [];
  let total = 0;
  function reserve(path: string, location: string, bytes: number): void {
    if (candidates.length === MAX_SOURCE_FILES) throw new SourceLimitError("file count", "Too many source files.");
    total += bytes;
    if (bytes > MAX_SOURCE_FILE_BYTES || total > MAX_SOURCE_BYTES) throw new SourceLimitError("size", "Source is too large.");
    candidates.push({ path, location });
  }

  async function scan(dir: string, parent: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (privateSourceName(entry.name) || !parent && (entry.name.toLowerCase() === "knowledge" || checkDirectoryName(entry.name))) continue;
      const location = join(dir, entry.name);
      const path = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (!sourcePath(path)) throw new CliError("The agent source contains an unsupported relative path.");
      if (entry.isDirectory()) {
        await checkDirectory(location);
        await scan(location, path);
      } else if (entry.isFile()) {
        await checkDirectory(dir);
        const info = await statPath(location);
        if (info?.isFile()) reserve(path, location, info.size);
      }
    }
  }

  async function selectGitFile(path: string): Promise<void> {
    // Git summarizes submodules and untracked nested checkouts as directory entries.
    const parts = (path.endsWith("/") ? path.slice(0, -1) : path).split("/");
    if (parts.some(privateSourceName) || parts[0]?.toLowerCase() === "knowledge" || checkDirectoryName(parts[0]!)) return;
    if (!sourcePath(parts.join("/"))) throw new CliError("The agent source contains an unsupported relative path.");
    if (path.endsWith("/")) return;
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      // The index can still list tracked paths from inside a directory that is now a checkout or a link.
      if (!(await statPath(dir))?.isDirectory() || await statPath(join(dir, ".git"))) return;
    }
    const location = join(dir, parts.at(-1)!);
    const info = await statPath(location);
    if (info?.isFile()) reserve(path, location, info.size);
  }

  try {
    const paths = await gitSourcePaths(root);
    if (paths === undefined) await scan(root, "");
    else for (const path of paths) await selectGitFile(path);
    candidates.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    checkFolderPaths(candidates.map(({ path }) => path));
    const source: CapturedSource = [];
    let capturedBytes = 0;
    for (const { path, location } of candidates) {
      await checkDirectory(dirname(location));
      const data = await readLocalFile(location, Math.min(MAX_SOURCE_FILE_BYTES, MAX_SOURCE_BYTES - capturedBytes));
      capturedBytes += data.length;
      source.push({ file: { path, bytes: data.length, sha256: fileHash(data) }, data });
    }
    return { source };
  } catch (error) {
    if (error instanceof SourceLimitError) return { limit: error.limit };
    throw error;
  }
}

export type PullFile = SourceFile & { load: () => Promise<Uint8Array> };

export function inlinePullFile(path: string, text: string): PullFile {
  const data = Buffer.from(text);
  return { path, bytes: data.length, sha256: fileHash(data), load: async () => data };
}

export async function readPullFile(file: PullFile): Promise<Uint8Array> {
  const data = await file.load();
  if (data.byteLength !== file.bytes || fileHash(data) !== file.sha256)
    throw new CliError("A downloaded file did not match its deployment.");
  return data;
}

export async function writeAgentFolder(
  folder: string, files: readonly PullFile[], force: boolean, report: (line: string) => void,
): Promise<void> {
  checkFolderPaths(files.map((file) => file.path));
  const root = resolve(folder);
  await checkDirectory(root);
  const changes: { file: PullFile; path: string; exists: boolean }[] = [];
  for (const file of files) {
    const path = join(root, ...file.path.split("/"));
    const local = await checkDirectory(dirname(path)) ? await statPath(path) : undefined;
    if (local && !local.isFile()) throw new CliError("A pull destination is a symbolic link or non-file.");
    if (local?.size === file.bytes && fileHash(await readLocalFile(path, file.bytes)) === file.sha256) continue;
    changes.push({ file, path, exists: local !== undefined });
  }
  const replace = changes.some(({ exists }) => exists);
  if (changes.length === 0) return report("The agent folder is up to date.");
  for (const { file, exists } of changes) report(`  ${exists ? "replace" : "add"} ${file.path}`);
  if (replace && !force) throw new CliError("Local files differ. Review the listed changes and use --force to replace them.");

  // Verify every file before touching the target folder.
  const verified = [];
  for (const change of changes) {
    verified.push({ ...change, data: await readPullFile(change.file) });
  }
  for (const { path, exists, data } of verified) {
    const dir = dirname(path);
    await checkDirectory(dir, true);
    const temporary = join(dir, `.little-agent-pull-${randomUUID()}`);
    const output = await open(temporary, "wx", 0o600);
    try {
      try { await output.writeFile(data); }
      finally { await output.close(); }
      await checkDirectory(dir);
      const current = await statPath(path);
      if (current && !current.isFile()) throw new CliError("A pull destination became a symbolic link or non-file.");
      if (exists && current) await rename(temporary, path);
      else await link(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }
  report(`Pulled ${changes.length} file(s) into ${root}.`);
}
