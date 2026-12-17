import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { compilePinnedTriggerSource } from "../compiler.js";
import { hashTriggerSnapshot } from "./snapshot.js";

const entry = "checks/stock.ts";
const casesFile = "checks/stock.cases.json";
const otherSnapshot = `sha256:${"0".repeat(64)}`;

describe("offline retained trigger compilation", () => {
  it("builds the same pin over retained entry and import bytes without executing either file", async () => {
    const sources = new Map([
      [entry, 'import { count } from "./count"; export default () => ({ fire: count > 0 });'],
      ["checks/count.ts", 'throw new Error("The offline compiler must never run this."); export const count = 2;'],
    ]);
    const read = vi.fn(async (path: string) => sources.get(path));
    const snapshot = hashTriggerSnapshot(entry, [...sources].map(([path, source]) => ({ path, source })));
    const { program, cases } = await compilePinnedTriggerSource(ts, entry, snapshot, read);
    expect(program.hash).toBe(snapshot);
    expect(program.imports[entry]).toEqual({ "./count": "checks/count.ts" });
    expect(cases).toEqual([]);
    expect(read.mock.calls.map(([path]) => path)).toEqual([entry, "checks/count.ts", casesFile]);
  });

  it("refuses traversal, packaged modules and imports missing from the deployment", async () => {
    const read = vi.fn(async (path: string) => path === entry
      ? 'import { count } from "./missing"; export default () => ({ fire: count > 0 });' : undefined);
    for (const invalid of ["../checks/stock.ts", "checks/node_modules/stock.ts", "checks/stock.py"]) {
      await expect(compilePinnedTriggerSource(ts, invalid, otherSnapshot, read)).rejects.toThrow("relative TypeScript or JavaScript");
    }
    expect(read).not.toHaveBeenCalled();
    await expect(compilePinnedTriggerSource(ts, entry, otherSnapshot, read)).rejects.toMatchObject({
      diagnostics: expect.arrayContaining([expect.objectContaining({ message: "Cannot resolve check import './missing'." })]),
    });
  });

  it("rejects the wrong snapshot and cannot skip an unavailable retained case", async () => {
    const source = "export default () => ({ fire: true });";
    const read = vi.fn(async (path: string) => {
      if (path === casesFile) throw new Error("Source unavailable.");
      return source;
    });
    await expect(compilePinnedTriggerSource(ts, entry, otherSnapshot, read)).rejects.toThrow("does not match its source snapshot hash");
    expect(read).toHaveBeenCalledExactlyOnceWith(entry);
    const snapshot = hashTriggerSnapshot(entry, [{ path: entry, source }]);
    await expect(compilePinnedTriggerSource(ts, entry, snapshot, read)).rejects.toThrow("Could not read unique, valid saved cases");
  });
});
