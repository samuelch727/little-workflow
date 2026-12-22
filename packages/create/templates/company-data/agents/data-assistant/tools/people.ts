import { harnessToolContext, withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import staff from "../../../world/people/staff.json";
import leave from "../../../world/people/leave.json";
import pay from "../../../world/people/pay.json";
import calendar from "../../../world/calendar.json";
import { peopleAlternatives, staffFor, type Staff, type StaffContext } from "../access";
import { denied, result, totals } from "./result";

export const peopleQuery = z.strictObject({
  table: z.enum(["staff", "leave", "pay"]),
  metric: z.enum(["headcount", "directory", "leave_days", "annual_pay"]),
  filters: z.strictObject({ team: z.enum(["office", "field"]).optional() }).optional(),
  groupBy: z.enum(["team", "total"]).optional(),
}).refine(query =>
  (query.table === "staff" && (query.metric === "headcount" || query.metric === "directory")) ||
  (query.table === "leave" && query.metric === "leave_days") ||
  (query.table === "pay" && query.metric === "annual_pay"),
  "Choose a metric for the requested table.");

export function readPeople(actor: Staff | undefined, spec: z.infer<typeof peopleQuery>) {
  if (!actor) return denied("Select a demo staff member.");
  const requestedTeam = spec.filters?.team;
  const managerLeave = actor.role === "manager" && spec.table === "leave";
  if (spec.metric !== "headcount" && actor.role !== "hr" &&
      !(managerLeave && (!requestedTeam || requestedTeam === actor.team))) {
    return denied(peopleAlternatives[actor.role] ?? peopleAlternatives.staff);
  }

  const team = managerLeave ? actor.team : requestedTeam;
  const people = staff.filter(person => !team || person.team === team);
  const scope = `${team ?? "all teams"} as of ${calendar.asOf}`;
  if (spec.metric === "directory") {
    return result(people.map(({ id, name, email, team }) => ({ id, name, email, team })), {}, scope);
  }

  const valueByStaff = spec.table === "leave" ? new Map(leave.map(row => [row.staffId, row.days])) :
    spec.table === "pay" ? new Map(pay.map(row => [row.staffId, row.annualUsd])) : undefined;
  const group = (person: Staff) => spec.groupBy === "team" ? person.team : "Total";
  if (spec.table === "pay") {
    const groups = totals(people, group, () => 1);
    if (groups.some(row => Number(row.value) < 2)) return denied("Ask for payroll across a larger staff group.");
  }
  return result(
    totals(people, group, person => valueByStaff?.get(person.id) ?? (spec.metric === "headcount" ? 1 : 0)),
    { value: spec.metric === "headcount" ? "people" : spec.metric === "leave_days" ? "days" : "USD" },
    scope,
  );
}

export const query_people = withEffect(tool({
  description: "Read authorized Pebble Bikes people records or aggregates. Inspect the people-data skill for metrics.",
  inputSchema: peopleQuery,
  execute: (spec, options) => readPeople(staffFor(harnessToolContext<StaffContext>(options).extraBody), spec),
}), "read");
