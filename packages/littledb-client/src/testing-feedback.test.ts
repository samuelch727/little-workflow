import { describe, expect, it } from "vitest";
import { testLittleDB } from "./testing.js";

describe("testLittleDB feedback scores", () => {
  it("returns the stored thumb and updates its stable id before the trace arrives", async () => {
    const t = testLittleDB({ redact: ({ value, kind }) => kind === "feedback" ? { ...value, comment: "masked" } : value });
    const input = { traceId: "trace", spanId: "span", id: "synthetic-vote", comment: "fixture", userId: "u1" };
    const id = "fbk_c252886ede44d4ae682fcf99_thumbs";
    expect(await t.db.feedback({ ...input, thumbs: "up" })).toEqual({
      traceId: "trace", scores: [{ id, name: "thumbs", value: 1, label: "up" }],
    });
    await t.db.feedback({ ...input, thumbs: "down" });
    expect(t.scores.size).toBe(1);
    expect(t.scores.get(id)).toMatchObject({
      id, traceId: "trace", spanId: "span", name: "thumbs", source: "user", value: 0, label: "down", comment: "masked",
      metadata: { kind: "binary", userId: "u1", feedbackId: "synthetic-vote" },
    });
    expect(testLittleDB().scores.size).toBe(0);
  });

  it("maps each survey answer and anchors feedback on the session's latest trace", async () => {
    const t = testLittleDB();
    t.db.ingest({ traces: [
      { id: "last", sessionId: "session", startTime: "2026-01-01T00:00:01Z", output: "sample" },
      { id: "child", sessionId: "session", parentTraceId: "last", startTime: "2026-01-01T00:00:02Z" },
      { id: "first", sessionId: "session", startTime: "2026-01-01T00:00:00Z" },
    ] });
    const result = await t.db.feedback({
      sessionId: "session", survey: "survey", name: "vote", thumbs: "down", rating: { value: 4 }, comment: " note ",
      selection: { quote: "sample" }, tags: ["tag"], metadata: { field: "test" },
      answers: [
        { question: "done", value: false }, { question: "scale", value: 4, scale: 7 },
        { question: "pick", choice: "A" }, { question: "detail", text: " text " },
      ],
    });
    expect(result.traceId).toBe("last");
    expect(result.selection?.anchor.status).toBe("exact");
    expect(result.scores.map(({ name, value, label }) => [name, value, label])).toEqual([
      ["vote", 0, "down"], ["rating", 0.75, null], ["done", 0, "no"], ["scale", 0.5, null],
      ["pick", null, "A"], ["detail", null, "text"],
    ]);
    expect(t.scores.size).toBe(6);
    const rows = result.scores.map(({ id }) => t.scores.get(id));
    for (const row of rows) expect(row).toMatchObject({
      traceId: "last", source: "user", tags: ["tag"], anchor: result.selection?.anchor, metadata: { survey: "survey", field: "test" },
    });
    expect(rows.map(row => row?.comment)).toEqual(["note", undefined, undefined, undefined, undefined, "text"]);
    expect(rows[3]?.metadata).toMatchObject({ kind: "scale", raw: 4, min: 1, scale: 7 });
  });

  it("rejects feedback for a mismatched trace and session without recording a score", async () => {
    const t = testLittleDB();
    t.db.ingest({ traces: [{ id: "trace", sessionId: "session", startTime: 1 }] });
    await t.db.flush();
    await expect(t.db.feedback({ traceId: "trace", sessionId: "other", thumbs: "up" }))
      .rejects.toMatchObject({ status: 422, code: "trace_session_mismatch" });
    expect(t.scores.size).toBe(0);
  });

  it("replaces a revision as a whole and leaves unrelated scores alone on withdrawal", async () => {
    const t = testLittleDB();
    const input = { id: "report", traceId: "t", revision: 1, thumbs: "up" as const };
    await t.db.feedback({ ...input, rating: { value: 1 } });
    const latest = await t.db.feedback({ ...input, revision: 2 });
    expect(await t.db.feedback({ ...input, revision: 2 })).toEqual(latest);
    expect(await t.db.feedback(input)).toMatchObject({ stale: true, revision: 2, scores: [] });
    await expect(t.db.feedback({ ...input, revision: 2, thumbs: "down" })).rejects.toMatchObject({ status: 409 });
    expect(t.scores.size).toBe(1);
    await t.db.feedback({ traceId: "t", comment: "other" });
    expect(await t.db.retractFeedback("report", { revision: 2 })).toEqual({ removed: 1 });
    expect([...t.scores.values()]).toMatchObject([{ name: "comment", label: "comment", comment: "other" }]);
  });
});
