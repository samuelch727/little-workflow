import { expect, test, vi } from "vitest";
import { runWorkflows } from "./workflows.js";

const { question, close } = vi.hoisted(() => ({ question: vi.fn(), close: vi.fn() }));
vi.mock("node:readline/promises", () => ({ createInterface: () => ({ question, close }) }));

test.each(["approve", "reject", "skip"] as const)("offers an interactive Try approval and handles %s", async (answer) => {
  const approval = { id: "apr_" + "a".repeat(64), status: "pending", stepPath: "review",
    message: "Review this draft", show: { total: 42 } };
  const runId = "run_fixture";
  const versionId = "ver_exact";
  const run = { runId, versionId, status: "waiting", approval };
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  const wrote = vi.fn();
  const warn = vi.fn();
  question.mockReset().mockResolvedValue(answer);
  close.mockClear();
  const tty = [process.stdin, process.stderr].map(stream => ({
    stream, descriptor: Object.getOwnPropertyDescriptor(stream, "isTTY"),
  }));
  for (const { stream } of tty) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  const preview = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const request: Parameters<typeof runWorkflows>[3] = async (method, path, body, onStatus) => {
      requests.push({ method, path, body });
      if (path.endsWith("/try")) {
        onStatus?.(202);
        return { runId } as never;
      }
      if (method === "GET") return run as never;
      return { runId, replayed: false, approval: { id: approval.id,
        status: answer === "approve" ? "approved" : "rejected" } } as never;
    };
    await runWorkflows(["try", "summary"], { input: "null", version: versionId }, new Set(), request, vi.fn(), wrote, warn);
    expect(question).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Approve / Reject / Skip"));
    expect(close).toHaveBeenCalledTimes(1);
    expect(preview.mock.calls.map(([text]) => String(text)).join("")).toContain('"total": 42');
    expect(preview.mock.calls.map(([text]) => String(text)).join("")).toContain("Review this draft");

    const base = "/workflows/summary/try";
    expect(requests.slice(0, 2)).toEqual([
      { method: "POST", path: base, body: { versionId, input: null } },
      { method: "GET", path: `${base}/${runId}?versionId=${versionId}`, body: undefined },
    ]);
    if (answer === "skip") {
      expect(requests).toHaveLength(2);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`--approval-id ${approval.id}`));
    } else {
      expect(requests.slice(2)).toEqual([{ method: "POST", path: `${base}/${runId}/${answer}?versionId=${versionId}`,
        body: { approvalId: approval.id } }]);
      expect(wrote).toHaveBeenCalledWith({ runId, replayed: false, approval: { id: approval.id,
        status: answer === "approve" ? "approved" : "rejected" } });
    }
  } finally {
    preview.mockRestore();
    for (const { stream, descriptor } of tty) {
      if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
      else Reflect.deleteProperty(stream, "isTTY");
    }
  }
});
