import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { release } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";

// Match LittleDB's existing retained agent source limits. These bound host-side pinning,
// separate from the time and resources available to an isolated check.
export const MAX_PINNED_FILES = 200;
export const MAX_PINNED_FILE_BYTES = 25_000_000;
export const MAX_PINNED_BYTES = 200_000_000;

// Darwin 20+ supports rejecting symlinks in every pathname component at open time.
// Node does not expose this constant. See bsd/sys/fcntl.h in Apple's XNU sources.
const DARWIN_O_NOFOLLOW_ANY = 0x20000000;
const confinedFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export function allowedTriggerPath(path: string): boolean {
  return path.split("/").every(part => part && part.toLowerCase() !== "node_modules" && !part.startsWith(".")) &&
    !/[:\\\0]/u.test(path);
}

export type TriggerSourceReader = (path: string) => Promise<string>;

export class TriggerFileError extends Error {}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function boundedRead(file: FileHandle, before: BigIntStats, path: string): Promise<string> {
  if (!before.isFile() || before.nlink !== 1n) {
    throw new TriggerFileError("Check sources must be regular files with one link.");
  }
  if (before.size > BigInt(MAX_PINNED_FILE_BYTES)) throw new TriggerFileError(`Check source '${path}' exceeds the agent source file limit.`);
  const bytes = Buffer.alloc(Number(before.size));
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  const after = await file.stat({ bigint: true });
  if (offset !== bytes.length || after.nlink !== 1n || before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
    throw new TriggerFileError(`Check source '${path}' changed while being pinned.`);
  }
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new TriggerFileError(`Check source '${path}' must be UTF-8.`); }
}

async function readOnLinux(directory: string, parts: readonly string[], path: string): Promise<string> {
  const directoryFlags = confinedFlags | constants.O_DIRECTORY;
  async function descend(parent: string, index: number): Promise<string> {
    const target = join(parent, parts[index]!);
    if (index === parts.length - 1) {
      const file = await open(target, confinedFlags);
      try { return await boundedRead(file, await file.stat({ bigint: true }), path); }
      finally { await file.close(); }
    }
    const child = await open(target, directoryFlags);
    try { return await descend(`/proc/self/fd/${child.fd}`, index + 1); }
    finally { await child.close(); }
  }
  const root = await open(directory, directoryFlags);
  try { return await descend(`/proc/self/fd/${root.fd}`, 0); }
  finally { await root.close(); }
}

async function readOnDarwin(directory: string, parts: readonly string[], path: string): Promise<string> {
  const anchors: { directory: string; stat: BigIntStats }[] = [];
  let target = directory;
  for (const part of parts) {
    const stat = await lstat(target, { bigint: true });
    if (!stat.isDirectory()) throw new TriggerFileError("Check source directories must be regular directories.");
    anchors.push({ directory: target, stat });
    target = join(target, part);
  }
  const expected = await lstat(target, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n) throw new TriggerFileError("Check sources must be regular files with one link.");
  // macOS refuses the two together. This one also covers what O_NOFOLLOW does.
  const file = await open(target, (confinedFlags & ~constants.O_NOFOLLOW) | DARWIN_O_NOFOLLOW_ANY);
  try {
    const actual = await file.stat({ bigint: true });
    async function verify() {
      for (const anchor of anchors) {
        const found = await lstat(anchor.directory, { bigint: true });
        if (!found.isDirectory() || !sameFile(anchor.stat, found)) {
          throw new TriggerFileError("A check source directory moved while being pinned.");
        }
      }
      const found = await lstat(target, { bigint: true });
      if (!found.isFile() || found.nlink !== 1n || !sameFile(actual, found)) {
        throw new TriggerFileError("A check source moved while being pinned.");
      }
    }
    if (!sameFile(expected, actual)) throw new TriggerFileError("A check source moved before it could be pinned.");
    await verify();
    const source = await boundedRead(file, actual, path);
    await verify();
    return source;
  } finally { await file.close(); }
}

/** Resolve only the trusted anchor. Session directories and source components stay below it. */
export function pinnedSourceReader(anchor: string, checkout = anchor): TriggerSourceReader {
  const pathFromAnchor = relative(anchor, checkout);
  const prefix = pathFromAnchor === "" ? [] : pathFromAnchor.split(sep);
  return async path => {
    if (!allowedTriggerPath(path) || isAbsolute(pathFromAnchor) || prefix.some(part => part === ".." || part === ".")) {
      throw new TriggerFileError("Check sources must stay in the permitted source directory.");
    }
    const parts = [...prefix, ...path.split("/")];
    if (process.platform === "linux" && constants.O_NOFOLLOW !== undefined && constants.O_DIRECTORY !== undefined) {
      return readOnLinux(await realpath(anchor), parts, path);
    }
    if (process.platform === "darwin" && constants.O_NOFOLLOW !== undefined && Number(release().split(".")[0]) >= 20) {
      return readOnDarwin(await realpath(anchor), parts, path);
    }
    throw new TriggerFileError("Pinned trigger files require Linux with procfs or macOS 11 or later.");
  };
}
