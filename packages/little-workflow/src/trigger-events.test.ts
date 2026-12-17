import { describe, expect, it, vi } from "vitest";
import { emit, withWorkflowTriggerEvents, withWorkflowTriggerStep } from "./trigger-events.js";

describe("workflow trigger event publisher", () => {
  it("inherits the live run publisher and uses the same step occurrence ID across retries", async () => {
    await expect(emit("stock.updated", null)).rejects.toThrow("unavailable");
    const published = vi.fn(async (_name: string, _data: unknown, _key?: string) => undefined);
    await withWorkflowTriggerEvents(published, () => Promise.all([
      withWorkflowTriggerStep("run-1", "step-a", () => emit("stock.updated", { count: 3 })),
      withWorkflowTriggerStep("run-1", "step-b", () => emit("stock.updated", { count: 3 })),
    ]));
    await withWorkflowTriggerEvents(published, () => withWorkflowTriggerStep("run-1", "step-a", () => emit("stock.updated", { count: 3 })));
    expect(published).toHaveBeenCalledTimes(3);
    expect(published.mock.calls[0]?.[2]).not.toEqual(published.mock.calls[1]?.[2]);
    expect(published.mock.calls[0]).toEqual(published.mock.calls[2]);
  });
});
