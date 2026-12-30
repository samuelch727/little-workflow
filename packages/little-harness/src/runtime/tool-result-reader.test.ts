import { symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { paramsRefreshUnavailable } from "../connectors/tool-context.js";
import { sha256Hex } from "../ids.js";
import { resolveLocalHostPaths } from "../local-host/paths.js";
import { LocalSessionStore } from "../local-host/session-store.js";
import { withTempDir } from "../test/temp.js";
import type { HarnessSession, HarnessToolResultSpoolingOptions } from "../types.js";
import { withToolResultReader } from "./tool-result-reader.js";
import { wrapToolsWithHarnessContext } from "./tools.js";

type Query = { from?: number; find?: string | string[]; leaveOut?: string | string[] };
type Page = { characters: number; places?: number; parts: { at: number; text: string }[]; next?: number };

function fixture(session: HarnessSession, toolResultSpooling?: HarnessToolResultSpoolingOptions) {
  const ctx = { session, files: session.files, artifacts: session.artifacts, refreshParams: paramsRefreshUnavailable, toolResultSpooling };
  const source = tool({ inputSchema: z.unknown(), execute: async value => value });
  const tools = wrapToolsWithHarnessContext(withToolResultReader({ source }, ctx), ctx);
  const call = (name: string, input: unknown) => (tools[name]!.execute as Function)(input, { toolCallId: "id" });
  const read = (path: string, query: Query = {}): Promise<Page> => call("read_tool_result", { path, ...query });
  return { spool: (value: unknown) => call("source", value), read };
}

async function pages(read: (from: number) => Promise<Page>, view: string) {
  const chars = [...view];
  let from = 0;
  const chunks = [];
  for (;;) {
    const page = await read(from);
    expect(page.characters).toBe(chars.length);
    let used = 0;
    for (const { at, text } of page.parts) {
      const size = [...text].length;
      expect(at).toBeGreaterThanOrEqual(from);
      expect(text).toBe(chars.slice(at, at + size).join(""));
      chunks.push(text);
      used += size;
      from = at + size;
    }
    expect(used).toBeLessThanOrEqual(12_000);
    if (page.next === undefined) return chunks.join("");
    expect(used).toBeGreaterThan(0);
    expect(page.next).toBeGreaterThanOrEqual(from);
    from = page.next;
  }
}

describe("reading a saved tool result without bash", () => {
  it("compares compact UTF-8 bytes, retaining a 20 KB object even when indentation takes it over 64 KiB", () => withTempDir(async dir => {
    const { spool } = fixture(await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir })).getOrCreate());
    const compact = { a: { b: { c: { d: Array(4200).fill({}) } } }, pad: "x".repeat(8000) };
    expect(JSON.stringify(compact).length).toBeLessThan(21_000);
    expect(JSON.stringify(compact, null, 2).length).toBeGreaterThan(65_536);
    expect(await spool(compact)).toBe(compact);
    expect(await spool("a".repeat(65_536))).toHaveLength(65_536);
    expect(await spool("界".repeat(22_000))).toMatchObject({ bytes: 66_000, truncated: true });
  }));

  it("pages a 200 KiB line, Chinese and astral characters without splitting or recursively spooling", () => withTempDir(async dir => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir })).getOrCreate();
    const { spool, read } = fixture(session, { maxInlineBytes: 1, previewBytes: 3 });
    const line = "文🌎字" + "x".repeat(204_800) + "中国🌎";
    const saved = await spool(line);
    expect(saved).toMatchObject({ start: "文🌎字", end: "中国🌎" });
    expect(saved.message).toContain("204806 characters");
    expect(saved.message).not.toContain("bash");
    for (const query of [{}, { leaveOut: "skip" }, { find: "中国", leaveOut: ["skip"] }, { find: "xx" }]) {
      expect(await pages(from => read(saved.path, { ...query, from }), line)).toBe(line);
    }
    const digits = "9".repeat(25_000);
    const numberLine = await spool(digits);
    expect(await pages(from => read(numberLine.path, { from }), digits)).toBe(digits);
    expect((await session.files.list("/session/.tool-results", { recursive: true })).filter(e => e.kind === "file")).toHaveLength(1);
  }));

  it.each([true, false])("shares one record view between previews, pages and filters (JSON text=%s)", async asText => withTempDir(async dir => {
    const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir })).getOrCreate();
    const { spool, read } = fixture(session);
    const rows = Array.from({ length: 3600 }, (_, id) => ({ id, state: id === 2222 ? "Keep" : "Routine" }));
    const view = "[\n" + rows.map(row => JSON.stringify(row)).join(",\n") + "\n]";
    const savedText = asText ? JSON.stringify(rows) : JSON.stringify(rows, null, 2);
    const saved = await spool(asText ? savedText : rows);
    expect(saved).toMatchObject({
      path: `/session/.tool-results/source/id.${asText ? "txt" : "json"}`, sha256: sha256Hex(savedText),
      bytes: Buffer.byteLength(savedText), start: view.slice(0, 2000), end: view.slice(-2000),
    });
    expect((await session.files.read(saved.path)).text()).toBe(savedText);
    expect(await pages(from => read(saved.path, { from }), view)).toBe(view);
    const kept = '{"id":2222,"state":"Keep"},';
    expect(await read(saved.path, { find: ["absent", "STATE"], leaveOut: "routine" })).toMatchObject({
      places: 1, parts: [{ at: view.indexOf(kept), text: kept }],
    });
    expect(await pages(from => read(saved.path, { from, leaveOut: ["keep"] }), view)).toBe(view.replace("\n" + kept + "\n", ""));
  }));

  it("merges overlapping windows, extends through the last hit and resumes inside a long field", () => withTempDir(async dir => {
    const { spool, read } = fixture(await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir })).getOrCreate(), { maxInlineBytes: 1 });
    const content = "İ🌎".repeat(150) + "AB." + "x".repeat(450) + "Cd" + "Z".repeat(14_000);
    const saved = await spool({ content });
    const view = '{\n"content": ' + content + "\n}";
    expect(await read(saved.path, { find: ["ab.", "cd"] })).toEqual({
      characters: [...view].length, places: 2, parts: [{ at: 113, text: "İ🌎".repeat(100) + "AB." + "x".repeat(450) + "Cd" + "Z".repeat(300) }],
    });
    expect(await pages(from => read(saved.path, { find: "AB.", leaveOut: "none", from }), view)).toBe('"content": ' + content);
    expect((await read(saved.path, { from: [...view].length })).parts).toEqual([]);
  }));

  it("opens only this session's saved results, and no link that leaves the session", () => withTempDir(async dir => {
    const store = new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir }));
    const session = await store.getOrCreate({ id: "a" });
    const policy = { maxInlineBytes: 1, outputDir: "/artifacts/results/" };
    const { path } = await fixture(session, policy).spool("one");
    const { read } = fixture(await store.getOrCreate({ id: "a" }), policy);
    expect(await read(path)).toMatchObject({ parts: [{ at: 0, text: "one" }] });
    const refuse = { error: expect.stringContaining("session") };
    expect(await fixture(await store.getOrCreate({ id: "b" }), policy).read(path)).toEqual(refuse);
    expect(await fixture(session).read(path)).toEqual(refuse);
    for (const wrong of ["/session/secret", "/artifacts/results2/source/id.txt"]) {
      await session.files.writeText(wrong, "private");
      expect(await read(wrong)).toEqual(refuse);
    }
    for (const wrong of [path + "\0", path.replace("source", "../results/source"), path.replace("id", "./id"), path.replace("/id", "//id")]) {
      expect(await read(wrong)).toEqual(refuse);
    }
    const file = join(session.paths.root, path), outside = join(dir, "private");
    await writeFile(outside, "of the server");
    await unlink(file);
    await symlink(outside, file);
    expect(await read(path)).toEqual(refuse);
    await expect(session.files.read(path)).rejects.toThrow("outside");
    await unlink(file);
    await symlink(join(session.paths.sessionDir, "secret"), file);
    expect((await session.files.read(path)).text()).toBe("private");
  }));
});

it("keeps newlines exactly on a page boundary and continues sparse filters", async () => withTempDir(async dir => {
  const { spool, read } = fixture(await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir })).getOrCreate(), { maxInlineBytes: 1 });
  const text = "a".repeat(12_000) + "\nnext" + "\nskip\nkept".repeat(300);
  const { path } = await spool(text);
  expect(await pages(from => read(path, { leaveOut: "skip", from }), text)).toBe("a".repeat(12_000) + "\nnext" + "kept".repeat(300));
}));

it("preserves unsafe integer literals in the preview, page and search", () => withTempDir(async dir => {
  const session = await new LocalSessionStore(resolveLocalHostPaths({ dataDir: dir })).getOrCreate();
  const { spool, read } = fixture(session, { maxInlineBytes: 1 });
  const text = '[{"id":12345678901234567890,"delta":-9007199254740993}]';
  const saved = await spool(text);
  expect(saved.start).toBe(text);
  expect(await read(saved.path, { find: "12345678901234567890" })).toMatchObject({ places: 1, parts: [{ text }] });
}));
