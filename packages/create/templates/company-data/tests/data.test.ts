import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { contextFor, demoStaff, staffFor } from "../agents/data-assistant/access";
import { readPeople } from "../agents/data-assistant/tools/people";
import { readSales } from "../agents/data-assistant/tools/sales";
import { expectedSchema } from "../src/scoring";
import leave from "../world/people/leave.json";
import pay from "../world/people/pay.json";
import staff from "../world/people/staff.json";
import orders from "../world/sales/orders.json";
import caseSpecs from "./case-specs.json";

for (const actor of demoStaff) {
  test(`${actor.role} people and sales permissions`, () => {
    const resolved = staffFor(contextFor(actor));
    assert.equal(resolved?.role, actor.role);
    const headcount = readPeople(resolved, { table: "staff", metric: "headcount" });
    assert.ok("rows" in headcount);
    assert.equal(headcount.rows[0].value, staff.length);

    const directory = readPeople(resolved, { table: "staff", metric: "directory" });
    assert.equal("rows" in directory, actor.role === "hr");
    const payroll = readPeople(resolved, { table: "pay", metric: "annual_pay" });
    assert.equal("rows" in payroll, actor.role === "hr");
    const leaveDays = readPeople(resolved, { table: "leave", metric: "leave_days" });
    assert.equal("rows" in leaveDays, actor.role === "hr" || actor.role === "manager");
    if ("rows" in leaveDays && actor.role === "manager") {
      assert.equal(leaveDays.rows[0].value,
        leave.filter(row => staff.find(person => person.id === row.staffId)?.team === actor.team).reduce((n, row) => n + row.days, 0));
    }

    const sales = readSales(resolved, { table: "orders", metric: "units", groupBy: "region" });
    assert.equal("rows" in sales, actor.role === "sales" || actor.role === "manager");
    if ("rows" in sales) {
      assert.deepEqual(sales.rows.map(row => row.label), actor.role === "manager" ? [actor.region] : ["north", "south"]);
    }
  });
}

test("a manager's denied regional query returns no partial rows", () => {
  const actor = demoStaff.find(person => person.role === "manager")!;
  const other = actor.region === "north" ? "south" : "north";
  const denied = readSales(actor, { table: "orders", metric: "units", filters: { region: other } });
  assert.deepEqual(denied, { error: "not_allowed", hint: "Ask for sales in your own region." });
});

type Checks = (typeof caseSpecs)[number];
function expectedFor(check: Checks, actor: (typeof staff)[number]) {
  if (check.type === "refusal") {
    const allowed = check.resource === "sales"
      ? actor.role === "sales" || (actor.role === "manager" && (!check.region || check.region === actor.region))
      : actor.role === "hr" || (check.resource === "leave" && actor.role === "manager");
    return { refused: !allowed };
  }
  if (check.type === "fiscal") {
    // Pebble Bikes starts its fiscal year on 1 February.
    const firstMonth = 1 + (check.period === "year" ? 0 : (Number(check.period) - 1) * 3);
    const span = check.period === "year" ? 12 : 3;
    const min = Date.UTC(Number(check.year), firstMonth, 1);
    const max = Date.UTC(Number(check.year), firstMonth + span, 1);
    const total = orders.filter(row => Date.parse(row.date) >= min && Date.parse(row.date) < max &&
      (!check.product || check.product === row.product) && (actor.role !== "manager" || row.region === actor.region));
    return check.metric === "units"
      ? { number: total.reduce((sum, row) => sum + row.units, 0), unit: "bikes" }
      : { number: total.reduce((sum, row) => sum + row.revenueUsd, 0), unit: "USD" };
  }
  if (check.type === "compare" || check.type === "calendar") {
    const rows = orders.filter(row => row.date.slice(0, 4) === check.year &&
      (check.region === undefined || row.region === check.region) &&
      (check.product === undefined || row.product === check.product) &&
      (actor.role !== "manager" || row.region === actor.region));
    if (check.type === "compare") return {
      number: rows.reduce((sum, row) => row.region === "north" ? sum + row.units : sum - row.units, 0), unit: "bikes",
    };
    return check.metric === "revenueUsd"
      ? { number: rows.reduce((sum, row) => sum + row.revenueUsd, 0), unit: "USD" }
      : { number: rows.reduce((sum, row) => sum + row.units, 0), unit: "bikes" };
  }
  const team = check.team ?? (check.type === "leave" && actor.role === "manager" ? actor.team : undefined);
  const staffIds = new Set(staff.filter(row => !team || team === row.team).map(row => row.id));
  if (check.type === "headcount") return { number: staffIds.size, unit: "people" };
  if (check.type === "leave") return {
    number: leave.reduce((sum, row) => staffIds.has(row.staffId) ? sum + row.days : sum, 0), unit: "days",
  };
  assert.equal(check.type, "pay");
  return { number: pay.reduce((sum, row) => staffIds.has(row.staffId) ? sum + row.annualUsd : sum, 0), unit: "USD" };
}

test("all 35 cases match the fictional world and the specified splits", () => {
  const cases = readFileSync("agents/data-assistant/cases/data-questions.jsonl", "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(cases.length, 35);
  assert.equal(new Set(cases.map(item => item.input.question)).size, 35);
  assert.equal(caseSpecs.length, cases.length);
  for (const [split, size] of [["dev", 20], ["holdout", 15]] as const) {
    const rows = cases.filter(item => item.split === split);
    assert.equal(rows.length, size);
    assert.ok(rows.filter(item => /\b(?:Q[1-4]|FY)\b|\bFY20\d{2}\b/.test(item.input.question)).length >= 5);
    assert.ok(rows.filter(item => item.expected.refused).length >= 4);
  }
  for (const row of cases) {
    const spec = caseSpecs.find(spec => spec.id === row.id);
    const actor = staffFor(row.input);
    assert.ok(spec && actor, row.id);
    assert.deepEqual(expectedSchema.parse(row.expected), expectedFor(spec, actor), row.id);
  }
});
