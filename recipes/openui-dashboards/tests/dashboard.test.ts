import assert from "node:assert/strict";
import test from "node:test";
import { generateHarness } from "@little-stack/harness";
import guide from "../agents/hr-dashboards/guide.generated.ts";
import { createDashboardAgent } from "../agents/hr-dashboards/agent.ts";
import { checkDashboard, editDashboard } from "../dashboard/check.ts";
import { dashboardGuide } from "../dashboard/guide.ts";
import { program, scriptedAgentModel } from "./fixtures.ts";

test("generated writing guide stays current and teaches the example's language", async () => {
  assert.equal(guide, await dashboardGuide());
  assert.doesNotMatch(guide, /realistic mock data|FormControl|open_url|Mutation\(/u);
  assert.match(guide, /headcount\(groupBy/u);
  assert.match(guide, /\$binding<string>/u);
  assert.deepEqual(checkDashboard(program), { ok: true, ui: program });
});

test("dashboard checker explains invalid queries, missing names, and ineffective filters", () => {
  const examples = [
    [program.replace('Query("headcount"', 'Query("invented"'), /name one of the HR tools/u],
    [program.replace("year: 2026", 'year: "next spring"'), /argument "year"/u],
    [program.replace("groupBy:", "unexpected: true, groupBy:"), /Unrecognized key/u],
    [program.replace("staff.total", "missing.total"), /Define the referenced name "missing"/u],
    [program.replace("department: $department", 'department: "All"'), /Use the filter "\$department"/u],
    [program.replace('"Retail"', '"Finance"'), /does not accept "Finance" as "department"/u],
    [program.replace("$department = ", "$other = "), /Define the referenced name "\$department"/u],
    [program.replace('staff.total)', 'staff.total'), /Finish|matching brackets/u],
    [program.replace('staff.total)', 'staff.total))'), /matching brackets/u],
    [program.replace('staff.total)', 'staff.total~)'), /valid OpenUI tokens/u],
    [program.replace("staff.total", "42"), /bind Stat's data/u],
    [program.replace("staff.total", 'Mutation("write", {})'), /cannot contain a Mutation/u],
    [program + '\nunused = "other"', /Use "unused"/u],
    [program + '\nwrite = Mutation("change_hr", {})', /cannot contain a Mutation/u],
    [program + '\ntext outside the program', /plain|no prose|only OpenUI/u],
  ] as const;
  for (const [ui, expected] of examples) {
    const checked = checkDashboard(ui);
    assert.equal(checked.ok, false, ui);
    if (!checked.ok) assert.match(checked.problems.join("\n"), expected);
  }
  const withAsk = program.replace("[summary, detail])", '[summary, detail], [Ask("More", @ToAssistant("Explain headcount"))])');
  assert.equal(checkDashboard(withAsk).ok, true);
  assert.equal(checkDashboard(withAsk.replace("ToAssistant", "OpenUrl")).ok, false);
  assert.equal(editDashboard(program, 'extra = Mutation("write", {})').ok, false);
});

test("only checked edits update the dashboard, and turn state does not leak", async () => {
  const calls: Parameters<typeof scriptedAgentModel>[0] = [
    ["read_dashboard", {}],
    ["edit_dashboard", { changes: 'summary = Row([Stat("Changed stat", staff.total)])' }],
    ["edit_dashboard", { changes: 'root = Dashboard("Edited dashboard", "People employed", [department], [summary, detail])' }],
    ["edit_dashboard", { changes: 'summary = Row([Stat("Invalid", missing.total)])' }],
    ["read_dashboard", {}],
  ];
  const model = scriptedAgentModel(calls);
  const harness = createDashboardAgent({ fetch: () => { throw new Error("Unexpected HR request"); } }, model);
  await generateHarness({ harness, prompt: "Edit this dashboard", extraBody: { dashboard: program }, session: "same-session" });
  const seen = model.doGenerateCalls.at(-1)?.prompt.filter(message => message.role === "tool") ?? [];
  const results = seen.flatMap(message => message.content.flatMap(result => result.type === "tool-result" ? [result.output] : []))
    .flatMap(output => output.type === "json" ? [output.value] : []);
  assert.equal(results.length, 5);
  assert.match(JSON.stringify(model.doGenerateCalls[0]!.prompt[0]), new RegExp(`Today is ${new Date().toISOString().slice(0, 10)}`, "u"));
  assert.match(JSON.stringify(results[2]), /Changed stat/u);
  assert.match(JSON.stringify(results[2]), /Edited dashboard/u);
  assert.match(JSON.stringify(results[3]), /missing/u);
  assert.deepEqual(results[4], results[2]);

  const next = scriptedAgentModel([["read_dashboard", {}]]);
  const badProgram = program + '\nwrite = Mutation("write", {})';
  await generateHarness({ harness, model: next, prompt: "Read this invalid dashboard", extraBody: { dashboard: badProgram }, session: "same-session" });
  const last = next.doGenerateCalls.at(-1)?.prompt.filter(message => message.role === "tool").at(-1);
  assert.match(JSON.stringify(last), /cannot contain a Mutation/u);
});
