import { expect, test, vi } from "vitest";
import { runTraceCompare } from "./trace-compare.js";

function run(id: string, projectId = "fixture-project", text?: string, name = "check stock") {
  return {
    trace: { projectId, id, name: "Workshop helper", harness: "helper", workflow: null, status: "ok",
      startTime: "2026-12-22T13:42:00.000Z", durationMs: 25, costUsd: 0.002, spanCount: 1 },
    spans: [{ id: "one", traceId: id, parentId: null, type: "tool", name, status: "ok", model: null,
      startTime: "2026-12-22T13:42:00.000Z", durationMs: 20, costUsd: 0.001, output: text }],
    scores: [],
  };
}

test("compares two existing traces with the same scope and prints aligned JSON", async () => {
  const request = vi.fn().mockResolvedValueOnce(run("a/b", undefined, "four")).mockResolvedValueOnce(run("b", undefined, "six"));
  const write = vi.fn();
  await runTraceCompare(["a/b", "b", "--project", "repairs", "--json"], request, write);
  expect(request.mock.calls).toEqual([["/traces/a%2Fb", "repairs"], ["/traces/b", "repairs"]]);
  expect(JSON.parse(write.mock.calls[0]![0])).toMatchObject({
    a: { id: "a/b" }, b: { id: "b" }, steps: [{ a: { output: "four" }, b: { output: "six" }, changes: ["Answer"] }],
  });
});

test("lines model calls up across model names and omits recorded message history and bookkeeping", async () => {
  const runOn = (id: string, model: string, order: string[]) => {
    const base = run(id);
    const common = base.spans[0]!;
    const modelStep = {
      ...common, id: "model", name: model, model, type: "llm", input: { system: "Test instructions", messages: ["Private fixture history"] },
      output: { text: "Recorded answer", reasoning: "Private fixture reasoning" },
    };
    return { ...base, spans: [modelStep,
      { ...common, id: "mark", name: "harness.snapshot.tool_effect", type: "event" },
      ...order.map((name, i) => ({ ...common, id: name, name, input: { fixture: name }, startTime: `2026-12-22T13:42:0${i + 1}.000Z` })),
    ] };
  };
  const request = vi.fn().mockResolvedValueOnce(runOn("a", "model-a", ["fills", "journal"]))
    .mockResolvedValueOnce(runOn("b", "model-b", ["journal", "fills"]));
  const write = vi.fn();
  await runTraceCompare(["a", "b", "--json"], request, write);
  const result = write.mock.calls[0]![0];
  expect(result).not.toMatch(/Private fixture|harness\.snapshot/);
  expect(JSON.parse(result).steps).toMatchObject([
    { a: { name: "Model step", output: "Recorded answer" }, b: { name: "Model step" }, changes: ["Model"] },
    { a: { name: "fills" }, b: { name: "fills" }, changes: [] },
    { a: { name: "journal" }, b: { name: "journal" }, changes: [] },
  ]);
});

test("uses singular and plural step counts independently in the two headings", async () => {
  const other = run("b");
  other.spans.push({ ...other.spans[0]!, id: "two" });
  other.trace.spanCount = 2;
  const request = vi.fn().mockResolvedValueOnce(run("a")).mockResolvedValueOnce(other);
  const write = vi.fn();
  await runTraceCompare(["a", "b"], request, write);
  const text = write.mock.calls[0]![0];
  expect(text).toMatch(/^A  .* · 1 step$/m);
  expect(text).toMatch(/^B  .* · 2 steps$/m);
});

test("does not print a comparison of runs from different projects", async () => {
  const request = vi.fn().mockResolvedValueOnce(run("a", "project-1", "private a")).mockResolvedValueOnce(run("b", "project-2", "private b"));
  const write = vi.fn();
  await expect(runTraceCompare(["a", "b", "--json"], request, write)).rejects.toThrow("runs from different projects");
  expect(write).not.toHaveBeenCalled();
});

test.each([401, 403, 404])("shows only the independently readable side when the other returns %s", async status => {
  const request = vi.fn().mockResolvedValueOnce(run("a")).mockRejectedValueOnce(new Error(`HTTP ${status}: private diagnostic`));
  const write = vi.fn();
  await runTraceCompare(["a", "b"], request, write);
  expect(write).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Text wasn't saved for this run"));
  expect(write.mock.calls[0]![0]).toContain("B  Run unavailable");
  expect(write.mock.calls[0]![0]).not.toContain("private diagnostic");
});

test("rejects the wrong returned ID and escapes control characters in an authorized step", async () => {
  const request = vi.fn().mockResolvedValueOnce(run("a", undefined, "\x1b]fixture", "check\x1b fixture"))
    .mockResolvedValueOnce(run("wrong-id", undefined, "wrong text"));
  const write = vi.fn();
  await runTraceCompare(["a", "b"], request, write);
  const result = write.mock.calls[0]![0];
  expect(result).toContain("check\\u001b fixture");
  expect(result).not.toMatch(/\x1b|wrong text/);
});

test("rejects a URL dot segment before any reads", async () => {
  const request = vi.fn();
  await expect(runTraceCompare(["..", "a"], request, vi.fn())).rejects.toThrow("Usage:");
  expect(request).not.toHaveBeenCalled();
});
