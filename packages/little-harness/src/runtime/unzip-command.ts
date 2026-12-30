import type { Command, ResolvedCommandContext } from "just-bash";
import { posix as path } from "node:path";
import { openZip, ZipError, type FileRangeReader, type ZipArchive, type ZipEntry } from "./zip-archive.js";

export type { FileRangeReader } from "./zip-archive.js";

export type UnzipCommandOptions = {
  /**
   * Opens a file that is read in parts, such as one that lies in object storage. `path` is
   * absolute. Return undefined for every other path: the command then reads the whole file.
   */
  readonly openRanges?: (path: string) => Promise<FileRangeReader | undefined>;
  /** The largest file it unpacks, for a host with little memory. The shell's own limits always hold. */
  readonly maxFileBytes?: number;
};

const USAGE = `unzip - lists and unpacks zip files (also .docx, .xlsx, .pptx, .jar and other files that are zips)

Usage: unzip [OPTIONS] FILE[.zip] [MEMBER...] [-x MEMBER...]

  -l           List the files, unpack nothing
  -Z1          List only their names
  -t           Check that the files aren't damaged
  -p           Print the files instead of saving them
  -d DIR       Unpack into DIR
  -o           Replace files that exist
  -n           Never replace files that exist
  -j           Leave the archive's folders out
  -C           Match MEMBER without upper and lower case
  -O CHARSET   What names that aren't UTF-8 are written in, such as big5, gbk or shift_jis
  -q           Print less
  -x           Leave these members out

MEMBER can have * ? and [ ] in it. A * also matches folders.
`;

type Mode = "extract" | "list" | "names" | "test" | "print";
type Request = {
  mode: Mode;
  archive: string | undefined;
  members: string[];
  excluded: string[];
  directory?: string;
  encoding?: string;
  existing: "keep" | "replace";
  /** Whether keeping was asked for, and so needs no mention. */
  keepAsked: boolean;
  flat: boolean;
  ignoreCase: boolean;
  quiet: boolean;
};
type Result = { stdout: string; stderr: string; exitCode: number };

// Info-ZIP's exit codes, which scripts test for.
const EXIT = { ok: 0, warning: 1, damaged: 3, notFound: 9, usage: 10, noMatch: 11, notWritten: 50, unsupported: 81 } as const;
const fail = (message: string, exitCode: number): Result => ({ stdout: "", stderr: `unzip: ${message}\n`, exitCode });

/** `unzip` for a shell without real programs. just-bash has tar and gzip of its own, but no unzip. */
export function unzipCommand(options: UnzipCommandOptions = {}): Command {
  return {
    name: "unzip",
    trusted: true,
    async execute(args, ctx) {
      const request = parseArgs(args);
      if (request === "help") return { stdout: USAGE, stderr: "", exitCode: EXIT.ok };
      if ("refused" in request) return fail(request.refused, EXIT.usage);
      const name = request.archive!;
      const located = await locate(ctx, name);
      if (located === undefined) return fail(`cannot find or open ${name}, ${name}.zip or ${name}.ZIP.`, EXIT.notFound);
      let archive: ZipArchive;
      try {
        archive = await openZip(await readerFor(ctx, located, options), {
          ...(request.encoding === undefined ? {} : { encoding: request.encoding }),
          maxEntries: ctx.limits.maxArchiveEntries,
          maxDirectoryBytes: Math.min(ctx.limits.maxArchiveEntryBytes, options.maxFileBytes ?? Infinity),
        });
      } catch (error) {
        ctx.signal?.throwIfAborted();
        return fail(`cannot open ${name}: ${message(error)}`, EXIT.notFound);
      }
      return run(ctx, request, archive, Math.min(ctx.limits.maxArchiveEntryBytes, options.maxFileBytes ?? Infinity));
    },
  };
}

function parseArgs(args: readonly string[]): Request | "help" | { readonly refused: string } {
  const request: Request = {
    mode: "extract", archive: undefined, members: [], excluded: [], existing: "keep", keepAsked: false, flat: false, ignoreCase: false, quiet: false,
  };
  let excluding = false;
  let options = true;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!options || arg === "-" || !arg.startsWith("-")) {
      if (request.archive === undefined) request.archive = arg;
      else (excluding ? request.excluded : request.members).push(arg);
      continue;
    }
    if (arg === "--") {
      options = false;
      continue;
    }
    if (arg === "--help") return "help";
    if (arg === "-Z1") {
      request.mode = "names";
      continue;
    }
    for (let at = 1; at < arg.length; at += 1) {
      const flag = arg[at]!;
      if (flag === "d" || flag === "O" || flag === "I") {
        const value = arg.slice(at + 1) || args[index += 1];
        if (value === undefined) return { refused: `option -${flag} needs a value` };
        if (flag === "d") request.directory = value;
        else request.encoding = value;
        break;
      }
      if (flag === "x") {
        excluding = true;
        if (at + 1 < arg.length) request.excluded.push(arg.slice(at + 1));
        break;
      }
      switch (flag) {
        case "l": case "v": case "Z": request.mode = "list"; break;
        case "1": request.mode = "names"; break;
        case "t": request.mode = "test"; break;
        case "p": case "c": request.mode = "print"; break;
        case "o": request.existing = "replace"; break;
        case "n": request.keepAsked = true; break;
        case "j": request.flat = true; break;
        case "C": request.ignoreCase = true; break;
        case "q": request.quiet = true; break;
        case "h": return "help";
        // Text conversion, file attributes and paging change nothing here.
        case "a": case "b": case "X": case "K": case "M": case "D": case "U": break;
        case "P": return { refused: "it can't open files with a password" };
        default: return { refused: `it doesn't know the option -${flag}. See unzip --help.` };
      }
    }
  }
  return request.archive === undefined ? "help" : request;
}

async function locate(ctx: ResolvedCommandContext, archive: string): Promise<string | undefined> {
  for (const name of [archive, `${archive}.zip`, `${archive}.ZIP`]) {
    const resolved = ctx.fs.resolvePath(ctx.cwd, name);
    const stat = await ctx.fs.stat(resolved).catch(() => undefined);
    if (stat?.isFile) return resolved;
  }
  return undefined;
}

async function readerFor(ctx: ResolvedCommandContext, file: string, options: UnzipCommandOptions): Promise<FileRangeReader> {
  const target = options.openRanges === undefined ? file : await ctx.fs.realpath(file).catch(() => file);
  const ranges = await options.openRanges?.(target);
  if (ranges !== undefined) return ranges;
  const { size } = await ctx.fs.stat(file);
  if (size > ctx.limits.maxArchiveCompressedBytes) throw new ZipError(`it is ${size} bytes, more than this shell can read`);
  const bytes = await ctx.fs.readFileBuffer(file);
  return { size: bytes.length, read: async (offset, length) => bytes.subarray(offset, offset + length) };
}

async function run(ctx: ResolvedCommandContext, request: Request, archive: ZipArchive, maxFileBytes: number): Promise<Result> {
  const members = request.members.map((pattern) => matcher(pattern, request.ignoreCase));
  const excluded = request.excluded.map((pattern) => matcher(pattern, request.ignoreCase));
  const chosen = archive.entries.filter(({ name }) =>
    (members.length === 0 || members.some((matches) => matches(name))) && !excluded.some((matches) => matches(name)));
  const errors = request.members.filter((_, index) => !archive.entries.some(({ name }) => members[index]!(name)))
    .map((pattern) => `caution: filename not matched:  ${pattern}`);
  if (request.encoding === undefined && chosen.some((entry) => entry.foreignName)) {
    errors.push("caution: some names aren't UTF-8 and may look wrong. Name their encoding with -O, such as -O big5, -O gbk or -O shift_jis.");
  }
  const finish = (stdout: string, exitCode: number, bytes = false): Result => ({
    stdout,
    stderr: errors.map((line) => `${line}\n`).join(""),
    exitCode: exitCode === EXIT.ok && chosen.length === 0 && (archive.entries.length > 0 || members.length > 0) ? EXIT.noMatch : exitCode,
    ...(bytes ? { stdoutKind: "bytes", stdoutEncoding: "binary" } : {}),
  });
  if (request.mode === "names") return finish(chosen.map(({ name }) => `${printable(name)}\n`).join(""), EXIT.ok);
  if (request.mode === "list") return finish(listing(request.archive!, chosen, request.quiet), EXIT.ok);

  const printed: string[] = [];
  let printedBytes = 0;
  let exitCode: number = EXIT.ok;
  const problem = (entry: ZipEntry, text: string, code: number) => {
    errors.push(`${printable(entry.name)}: ${text}`);
    exitCode = Math.max(exitCode, code);
  };
  const write = request.mode === "extract" ? extractor(ctx, request) : undefined;
  let left = ctx.limits.maxArchiveBytes;
  for (const entry of chosen) {
    ctx.signal?.throwIfAborted();
    if (entry.directory) {
      await write?.directory(entry).catch((error: unknown) => problem(entry, `can't be created: ${message(error)}`, EXIT.notWritten));
      continue;
    }
    if (entry.encrypted) {
      problem(entry, "skipped, it needs a password, and this unzip can't open files with one", EXIT.unsupported);
      continue;
    }
    if (entry.symlink && request.mode === "extract") {
      problem(entry, "skipped, it is a symbolic link", EXIT.warning);
      continue;
    }
    if (entry.method !== 0 && entry.method !== 8) {
      problem(entry, `skipped, it is packed with method ${entry.method}, which this unzip can't read`, EXIT.unsupported);
      continue;
    }
    const target = write?.target(entry);
    if (target === "") {
      problem(entry, "skipped, it has no usable name", EXIT.warning);
      continue;
    }
    if (target !== undefined && request.existing === "keep" && await ctx.fs.exists(target)) {
      if (!request.keepAsked) problem(entry, `skipped, ${target} exists. Use -o to replace it.`, EXIT.warning);
      continue;
    }
    let bytes: Uint8Array;
    try {
      bytes = await archive.read(entry, Math.min(maxFileBytes, left), ctx.signal);
    } catch (error) {
      ctx.signal?.throwIfAborted();
      problem(entry, `can't be unpacked: ${message(error)}`, EXIT.damaged);
      continue;
    }
    left -= bytes.length;
    if (request.mode === "test") {
      if (!request.quiet) printed.push(`    testing: ${printable(entry.name)}   OK\n`);
    } else if (target === undefined) {
      printedBytes += bytes.length;
      if (printedBytes > ctx.limits.maxOutputSize) {
        problem(entry, `not printed, the output is over the shell's ${ctx.limits.maxOutputSize} bytes`, EXIT.notWritten);
        break;
      }
      printed.push(latin1(bytes));
    } else {
      try {
        await write!.file(target, bytes, entry);
        if (!request.quiet) printed.push(` ${entry.method === 0 ? "extracting" : " inflating"}: ${printable(target)}\n`);
      } catch (error) {
        ctx.signal?.throwIfAborted();
        problem(entry, `can't be written: ${message(error)}`, EXIT.notWritten);
      }
    }
  }
  if (request.mode === "print") return finish(printed.join(""), exitCode, true);
  if (request.mode === "test") printed.push(exitCode === EXIT.ok ? `No errors detected in ${request.archive}.\n` : `Errors were found in ${request.archive}.\n`);
  else if (!request.quiet) printed.unshift(`Archive:  ${request.archive}\n`);
  return finish(printed.join(""), exitCode);
}

/** Puts the files under one folder. No name in an archive can lead out of it. */
function extractor(ctx: ResolvedCommandContext, request: Request) {
  const root = ctx.fs.resolvePath(ctx.cwd, request.directory ?? ".");
  const made = new Set<string>();
  const folder = async (directory: string) => {
    if (made.has(directory)) return;
    await ctx.fs.mkdir(directory, { recursive: true });
    made.add(directory);
  };
  const target = (entry: ZipEntry): string => {
    const parts = entry.name.split("/").filter((part) => part !== "" && part !== "." && part !== "..").map(printable);
    const kept = request.flat ? parts.slice(-1) : parts;
    return kept.length === 0 ? "" : path.join(root, ...kept);
  };
  return {
    target,
    async directory(entry: ZipEntry) {
      const directory = target(entry);
      if (directory !== "" && !request.flat) await folder(directory);
    },
    async file(file: string, bytes: Uint8Array, entry: ZipEntry) {
      await folder(path.dirname(file));
      await ctx.fs.writeFile(file, bytes);
      if (entry.mode !== undefined && (entry.mode & 0o111) !== 0) await ctx.fs.chmod(file, entry.mode).catch(() => undefined);
    },
  };
}

function listing(archive: string, entries: readonly ZipEntry[], quiet: boolean): string {
  const files = entries.map((entry) => `${String(entry.size).padStart(9)}  ${entry.modified}   ${printable(entry.name)}\n`).join("");
  if (quiet) return files;
  const total = entries.reduce((sum, entry) => sum + entry.size, 0);
  return `Archive:  ${archive}\n  Length      Date    Time    Name\n---------  ---------- -----   ----\n${files}` +
    `---------                     -------\n${String(total).padStart(9)}                     ${entries.length} file${entries.length === 1 ? "" : "s"}\n`;
}

/** `*` and `?` match any character, a folder's slash too, as in Info-ZIP. */
function matcher(pattern: string, ignoreCase: boolean): (name: string) => boolean {
  let source = "";
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at]!;
    const close = char === "[" ? pattern.indexOf("]", at + 2) : -1;
    if (char === "*") source += "[^]*";
    else if (char === "?") source += "[^]";
    else if (close !== -1) {
      const negated = /[!^]/u.test(pattern[at + 1]!);
      source += `[${negated ? "^" : ""}${pattern.slice(at + (negated ? 2 : 1), close).replace(/[\\\]^]/gu, "\\$&")}]`;
      at = close;
    } else {
      if (char === "\\" && at + 1 < pattern.length) at += 1;
      source += pattern[at]!.replace(/[\\^$.*+?()[\]{}|/]/u, "\\$&");
    }
  }
  try {
    const expression = new RegExp(`^${source.replace(/(?:\[\^\]\*){2,}/gu, "[^]*")}$`, ignoreCase ? "i" : "");
    return (name) => expression.test(name);
  } catch {
    return (name) => name === pattern;
  }
}

/** Without control characters, which a name can use to disturb what is printed. */
const printable = (name: string) => name.replace(/[\x00-\x1f\x7f]/gu, "_");
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Bytes as the shell carries them, one character each. */
function latin1(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 8192) text += String.fromCharCode(...bytes.subarray(at, at + 8192));
  return text;
}
