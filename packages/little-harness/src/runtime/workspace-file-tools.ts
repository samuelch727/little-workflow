import { tool, zodSchema, type Tool } from "ai";
import type { FsStat, IFileSystem } from "just-bash";
import { posix } from "node:path";
import { z } from "zod";
import { withEffect } from "../tool-effects.js";
import { HarnessInputError, HarnessPathError } from "../errors.js";
import { filesystemError } from "../files/filesystem-error.js";

export type WorkspaceFileToolsOptions = {
  /** The scoped filesystem passed to bash, including its mount policies. */
  readonly fs: IFileSystem;
  /** Absolute base for relative paths, normally the shell's initial working directory. */
  readonly workingDir: string;
};

const filePath = z.string().describe("Absolute workspace path or a path relative to the working directory.");
const lineNumber = z.int().positive();
const readInput = z.strictObject({ path: filePath, startLine: lineNumber.optional(), endLine: lineNumber.optional() });
const writeInput = z.strictObject({ path: filePath, content: z.string() });
const editInput = z.strictObject({ path: filePath, oldText: z.string().min(1), newText: z.string() });

type MutationResult = { path: string; ok: true };
export type WorkspaceFileTools = {
  read: Tool<z.infer<typeof readInput>, { path: string; content: string }>;
  write: Tool<z.infer<typeof writeInput>, MutationResult>;
  edit: Tool<z.infer<typeof editInput>, MutationResult>;
};

// Serialize file-tool mutations of a path across tool sets sharing the same filesystem object.
const mutations = new WeakMap<IFileSystem, Map<string, Promise<unknown>>>();

/**
 * Opt-in UTF-8 file tools to offer beside bash. The supplied filesystem enforces workspace
 * boundaries and permissions. Hosts dispatch these like other tools, with normal approval and
 * cancellation. Hosts that need to coordinate with other writers must serialize those effects.
 */
export function createWorkspaceFileTools(options: WorkspaceFileToolsOptions): WorkspaceFileTools {
  const fs = options?.fs;
  if (typeof fs?.lstat !== "function" || typeof fs.readFileBuffer !== "function" || typeof fs.writeFile !== "function") {
    throw new HarnessInputError("Workspace file tools need a scoped just-bash filesystem.");
  }
  const { workingDir } = options;
  if (typeof workingDir !== "string" || !workingDir.startsWith("/") || invalidPath(workingDir)) {
    throw new HarnessInputError("Workspace file tools need an absolute working directory.");
  }

  return {
    read: withEffect(tool({
      description: "Read a UTF-8 workspace file. Line numbers are 1-based and inclusive. Omit either bound to read to that end of the file.",
      inputSchema: zodSchema(readInput),
      execute: async (input, { abortSignal }) => {
        abortSignal?.throwIfAborted();
        const { path, startLine, endLine } = readInput.parse(input);
        const target = resolveFilePath(workingDir, path);
        if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
          throw new HarnessInputError("startLine must be less than or equal to endLine.");
        }
        const content = await readText(fs, target, abortSignal);
        return { path: target, content: selectLines(content, startLine, endLine) };
      },
    }), "read"),
    write: withEffect(tool({
      description: "Create or replace a UTF-8 workspace file in an existing directory.",
      inputSchema: zodSchema(writeInput),
      execute: async (input, { abortSignal }) => {
        abortSignal?.throwIfAborted();
        const { path, content } = writeInput.parse(input);
        const target = resolveFilePath(workingDir, path);
        return mutate(fs, target, async () => {
          await checkFile(fs, target, abortSignal, true);
          abortSignal?.throwIfAborted();
          await fs.writeFile(target, content);
          abortSignal?.throwIfAborted();
          return { path: target, ok: true as const };
        });
      },
    }), "write"),
    edit: withEffect(tool({
      description: "Replace exactly one literal occurrence of oldText in a UTF-8 workspace file. Use an empty newText to delete the match.",
      inputSchema: zodSchema(editInput),
      execute: async (input, { abortSignal }) => {
        abortSignal?.throwIfAborted();
        const { path, oldText, newText } = editInput.parse(input);
        const target = resolveFilePath(workingDir, path);
        return mutate(fs, target, async () => {
          const content = await readText(fs, target, abortSignal);
          const match = content.indexOf(oldText);
          if (match < 0) throw new HarnessInputError("oldText was not found in the file.", { path: target });
          if (content.indexOf(oldText, match + 1) >= 0) {
            throw new HarnessInputError("oldText matches more than once. Include enough context for a unique match.", { path: target });
          }
          const updated = content.slice(0, match) + newText + content.slice(match + oldText.length);
          abortSignal?.throwIfAborted();
          await fs.writeFile(target, updated);
          abortSignal?.throwIfAborted();
          return { path: target, ok: true as const };
        });
      },
    }), "write"),
  };
}

function invalidPath(path: string): boolean {
  return path.includes("\0") || path.split("/").includes("..");
}

function resolveFilePath(workingDir: string, path: string): string {
  if (path.length === 0 || invalidPath(path) || path.endsWith("/") || posix.basename(path) === ".") {
    throw new HarnessPathError("Use a file path without traversal segments, NUL bytes or directory suffixes.", { path });
  }
  return posix.resolve(workingDir, path);
}

/** Inspect each component before opening it, so an existing symlink cannot jump mounts. */
async function checkFile(fs: IFileSystem, target: string, signal: AbortSignal | undefined, allowMissing = false): Promise<void> {
  const segments = target.slice(1).split("/");
  let path = "";
  for (const segment of segments) {
    signal?.throwIfAborted();
    path += `/${segment}`;
    let stat: FsStat;
    try {
      stat = await fs.lstat(path);
    } catch (error) {
      if (allowMissing && path === target && (filesystemError(error) as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return;
      throw error;
    }
    if (stat.isSymbolicLink || (path === target ? !stat.isFile : !stat.isDirectory)) {
      throw new HarnessPathError("Workspace file tools need a regular file and directories without symbolic links.", { path });
    }
  }
}

async function readText(fs: IFileSystem, path: string, signal: AbortSignal | undefined): Promise<string> {
  await checkFile(fs, path, signal);
  signal?.throwIfAborted();
  const bytes = await fs.readFileBuffer(path);
  signal?.throwIfAborted();
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new HarnessInputError("Workspace file tools require valid UTF-8 text.", { path });
  }
}

function selectLines(content: string, startLine: number | undefined, endLine: number | undefined): string {
  if (startLine === undefined && endLine === undefined) return content;
  const lines = content.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];
  const first = startLine ?? 1;
  const last = endLine ?? lines.length;
  if (first > lines.length || last > lines.length) {
    throw new HarnessInputError("Line range extends beyond the file.", { lineCount: lines.length });
  }
  return lines.slice(first - 1, last).join("");
}

async function mutate<T>(fs: IFileSystem, path: string, run: () => Promise<T>): Promise<T> {
  let pending = mutations.get(fs);
  if (pending === undefined) {
    pending = new Map();
    mutations.set(fs, pending);
  }
  const previous = pending.get(path);
  const current = (previous?.catch(() => undefined) ?? Promise.resolve()).then(run);
  pending.set(path, current);
  try {
    return await current;
  } finally {
    if (pending.get(path) === current) pending.delete(path);
  }
}
