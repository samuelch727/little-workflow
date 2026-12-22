import assert from "node:assert/strict";
import { test } from "node:test";
import type { UIMessage } from "ai";
import { drawingFrom } from "../ui/drawing.ts";

const chat = (...parts: object[]) => [{ id: "1", role: "assistant", parts }] as unknown as UIMessage[];
const render = (state: string, ui: string, output?: object) =>
  ({ type: "tool-render_dashboard", toolCallId: ui, state, input: { ui }, output });
const checked = render("output-available", "first", { ok: true, ui: "first" });

test("a dashboard shows while it is written, marked as unchecked", () => {
  assert.deepEqual(drawingFrom(chat(checked, render("input-streaming", "sec")), true), { ui: "sec", streaming: true });
  assert.deepEqual(drawingFrom(chat(checked, render("input-available", "second")), true), { ui: "second", streaming: true });
});

test("stopping halfway goes back to the last checked dashboard", () => {
  assert.deepEqual(drawingFrom(chat(checked, render("input-streaming", "sec")), false), { ui: "first", streaming: false });
  assert.deepEqual(drawingFrom(chat(checked, render("input-available", "second")), false), { ui: "first", streaming: false });
  assert.equal(drawingFrom(chat(render("input-streaming", "fir")), false), null);
});

test("only a dashboard that passed the check replaces the current one", () => {
  const second = render("output-available", "second", { ok: true, ui: "second" });
  const refused = render("output-available", "bad", { ok: false, problems: ["No such tool."] });
  assert.deepEqual(drawingFrom(chat(checked, second), false), { ui: "second", streaming: false });
  assert.deepEqual(drawingFrom(chat(checked, refused), true), { ui: "first", streaming: false });
  assert.deepEqual(drawingFrom(chat(checked, render("output-error", "broken")), false), { ui: "first", streaming: false });
});

test("a change takes effect once its merged dashboard comes back", () => {
  const edit = (state: string, output?: object) => ({ type: "tool-edit_dashboard", toolCallId: "e", state, input: { changes: "x" }, output });
  assert.deepEqual(drawingFrom(chat(checked, edit("input-streaming")), true), { ui: "first", streaming: false });
  assert.deepEqual(drawingFrom(chat(checked, edit("output-available", { ok: true, ui: "merged" })), true), { ui: "merged", streaming: false });
});
