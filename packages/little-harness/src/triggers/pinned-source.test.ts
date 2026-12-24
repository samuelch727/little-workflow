import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { compilePinnedTriggerSource, TriggerSourceError } from "../compiler.js";
import type { HarnessTriggerStore } from "./contract.js";
import { hashTriggerSnapshot } from "./snapshot.js";
import { createTriggerTools } from "./tools.js";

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

  const valid = { name: "sample", tools: [{ tool: "count", output: 2 }], expect: { fire: true, data: 2 } };
  const source = "export default () => ({ fire: true });";
  const snapshot = hashTriggerSnapshot(entry, [{ path: entry, source }]);
  const compileCases = (text: string) => compilePinnedTriggerSource(ts, entry, snapshot,
    async path => path === entry ? source : path === casesFile ? text : undefined);

  it("retains structured schema issues without unknown keys, names or values", async () => {
    const error = await compileCases(JSON.stringify([{ ...valid, name: "SYNTHETIC_NAME", tools: [{ tool: "count" }],
      expect: { fire: "SYNTHETIC_SECRET", "/private/SYNTHETIC_PATH": "SYNTHETIC_VALUE" },
    }])).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(TriggerSourceError);
    expect(error).toMatchObject({ invalid: true, caseIssues: [
      { code: "missing_value", path: [0, "tools", 0, "output"] },
      { code: "invalid_type", path: [0, "expect", "fire"], expected: "boolean" },
      { code: "unrecognized_keys", path: [0, "expect"] },
    ] });
    expect(JSON.stringify(error)).not.toContain("SYNTHETIC_");
  });

  it("retains a JSON line and duplicate locations and still accepts valid recordings", async () => {
    await expect(compileCases('[\n  {"name":"SYNTHETIC_SECRET"},\n  }\n]'))
      .rejects.toMatchObject({ caseIssues: [{ code: "invalid_json", line: 3, path: [] }] });
    await expect(compileCases(JSON.stringify([valid, valid])))
      .rejects.toMatchObject({ caseIssues: [{ code: "duplicate_name", path: [1, "name"] }] });
    await expect(compileCases(JSON.stringify([valid]))).resolves.toMatchObject({ cases: [valid] });
  });

  it("still loads and reports invalid JSON when a bundle can't load the JSON parser", async () => {
    vi.resetModules();
    vi.doMock("jsonc-parser", () => { throw new Error("Cannot find module './impl/format'"); });
    try {
      const { compilePinnedTriggerSource: compile } = await import("../compiler.js");
      const read = (cases: string) => async (path: string) => path === entry ? source : path === casesFile ? cases : undefined;
      await expect(compile(ts, entry, snapshot, read(JSON.stringify([valid])))).resolves.toMatchObject({ cases: [valid] });
      await expect(compile(ts, entry, snapshot, read("[")))
        .rejects.toMatchObject({ invalid: true, caseIssues: [{ code: "invalid_json", path: [] }] });
    } finally {
      vi.doUnmock("jsonc-parser");
      vi.resetModules();
    }
  });

  it("explains Python checks and saved cases in both trigger tools", () => {
    const tools = createTriggerTools({} as HarnessTriggerStore, false);
    for (const { description } of [tools.set_trigger, tools.test_trigger]) {
      expect(description).toContain("Python checks use `def check(ctx)`.");
      expect(description).toContain("`ctx.args`, `ctx.event` (`None` if absent), `ctx.now` (ISO time), `ctx.log` for logging");
      expect(description).toContain("previous state in `ctx.state` (initially `None`)");
      expect(description).toContain("Each read-only tool in `ctx.tools` accepts its documented named arguments and returns a result.");
      expect(description).toContain("Return `True`, `False` or a dict with `fire` and optional `data` and `state`");
      expect(description).toContain('{"fire": False, "state": {"count": 1}}');
      expect(description).toContain("Hosted LittleDB skips Python case files.");
      expect(description).toContain("A cases file is optional.");
      expect(description).toContain("one {tool, input?, output} per tool call, in call order");
      expect(description).toContain("`expect` is {fire, data?, state?}");
    }
  });
});
