import { describe, expect, it } from "vitest";
import {
  concreteInputStructure,
  concreteInputStructureHash,
} from "./workflow-version-reuse.js";

describe("concreteInputStructure", () => {
  it("ignores primitive values but preserves primitive kinds", () => {
    expect(concreteInputStructure({ id: "A", count: 1, ok: true, none: null }))
      .toEqual(concreteInputStructure({ id: "B", count: 99, ok: false, none: null }));
    expect(concreteInputStructure({ id: "A" }))
      .not.toEqual(concreteInputStructure({ id: 1 }));
  });

  it("compares objects by key set and child structures", () => {
    expect(concreteInputStructure({ ticket: { id: "A", body: "x" } }))
      .toEqual(concreteInputStructure({ ticket: { id: "B", body: "y" } }));
    expect(concreteInputStructure({ ticket: { id: "A", body: "x" } }))
      .not.toEqual(concreteInputStructure({ ticket: { id: "A" } }));
  });

  it("adds recursive array length categories", () => {
    expect(concreteInputStructure({ items: [] })).toEqual({
      kind: "object",
      fields: [
        ["items", { kind: "array", length: "empty", elements: [] }],
      ],
    });
    expect(concreteInputStructure({ items: [{ id: "a", tags: ["x"] }] }))
      .toEqual(concreteInputStructure({ items: [{ id: "b", tags: ["y"] }] }));
    expect(concreteInputStructure({ items: [{ id: "a" }] }))
      .not.toEqual(concreteInputStructure({ items: [{ id: "a" }, { id: "b" }] }));
    expect(concreteInputStructure({ groups: [{ items: ["a"] }] }))
      .not.toEqual(concreteInputStructure({ groups: [{ items: ["a", "b"] }] }));
  });

  it("hashes the concrete input structure", () => {
    expect(concreteInputStructureHash({ id: "A", nested: { value: 1 } }))
      .toBe(concreteInputStructureHash({ id: "B", nested: { value: 2 } }));
    expect(concreteInputStructureHash({ id: "A" })).toMatch(/^sha256:[0-9a-f]{64}$/u);
  });
});
