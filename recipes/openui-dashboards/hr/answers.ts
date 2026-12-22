import { departments, locations, headcount, attrition, leaveTaken, openRoles } from "./contracts.ts";
import type { DemoViewer } from "./viewers.ts";
import { day, firstYear, msPerDay, people, roles } from "./data.ts";
import type { RemoteToolContract } from "@little-stack/harness/remote-tools";

type Input<T> = T extends RemoteToolContract<infer I, infer _O> ? I : never;
type Person = typeof people[number];
type Period = { start: number; end: number };
type Filters = Input<typeof openRoles>;
type Grouped = Input<typeof headcount>;

export class DepartmentRefused extends Error {
  constructor(department: string) {
    super(`You can only see ${department} data.`);
  }
}

function authorizedScope(viewer: DemoViewer, input: Filters) {
  const requested = input.department === "All" ? undefined : input.department;
  if (viewer.department && requested && requested !== viewer.department) {
    throw new DepartmentRefused(viewer.department);
  }
  const department = viewer.department ?? requested;
  const location = input.location === "All" ? undefined : input.location;
  return {
    department, location,
    covers: `${department ? `${department} only` : "All departments"}${location ? ` · ${location}` : ""}`,
    matches: (record: { department: string; location: string }) =>
      (!department || record.department === department) && (!location || record.location === location),
  };
}

function employmentDays(person: Person, { start, end }: Period) {
  return Math.max(0, Math.min(person.departure?.day ?? end, end) - Math.max(person.joined, start));
}

function averageHeadcount(staff: Person[], period: Period) {
  return period.end === period.start ? 0 :
    staff.reduce((sum, person) => sum + employmentDays(person, period), 0) / (period.end - period.start);
}

function ratio(numerator: number, denominator: number, scale = 1) {
  return denominator ? Math.round(numerator * scale * 100 / denominator) / 100 : 0;
}

function staffing(staff: Person[], { start, end }: Period) {
  return { people: end > start ? staff.filter(person =>
    person.joined < end && (person.departure === undefined || person.departure.day >= end)).length : 0 };
}

function departures(staff: Person[], period: Period, include: Input<typeof attrition>["include"]) {
  const leavers = staff.filter(({ departure }) => departure &&
    departure.day >= period.start && departure.day < period.end &&
    (departure.reason === "voluntary" || include === "all")).length;
  return { leavers, ratePct: ratio(leavers, averageHeadcount(staff, period), 100) };
}

function annualLeave(staff: Person[], period: Period) {
  const days = staff.reduce((sum, person) => sum + person.leave.reduce((daysTaken, entry) =>
    entry.day >= period.start && entry.day < period.end ? daysTaken + entry.days : daysTaken, 0), 0);
  return { days, perPerson: ratio(days, averageHeadcount(staff, period)) };
}

function grouped<T>(viewer: DemoViewer, input: Grouped, asOf: Date, metric: (staff: Person[], period: Period) => T) {
  const { covers, matches, department, location } = authorizedScope(viewer, input);
  const staff = people.filter(matches);
  const today = Math.floor(asOf.getTime() / msPerDay);
  const currentYear = asOf.getUTCFullYear();
  function period(month: number, next: number): Period {
    if (input.year < firstYear || input.year > currentYear) return { start: 0, end: 0 };
    const start = day(input.year, month);
    return { start, end: Math.max(start, Math.min(day(input.year, next), today + 1)) };
  }
  const total = metric(staff, period(1, 13));
  if (input.groupBy === "month") {
    const months = input.year > currentYear ? 0 : input.year === currentYear ? asOf.getUTCMonth() + 1 : 12;
    const rows = Array.from({ length: months }, (_, i) => ({
      group: `${input.year}-${String(i + 1).padStart(2, "0")}`,
      ...metric(staff, period(i + 1, i + 2)),
    }));
    return { covers, total, rows };
  }
  const groupBy = input.groupBy;
  const selected = groupBy === "department" ? department : location;
  const groups = groupBy === "department" ? departments : locations;
  const rows = (selected ? [selected] : groups)
    .map(group => ({ group, ...metric(staff.filter(person => person[groupBy] === group), period(1, 13)) }));
  return { covers, total, rows };
}

export const answers = {
  headcount(viewer: DemoViewer, input: Input<typeof headcount>, asOf: Date) {
    const { covers, total, rows } = grouped(viewer, input, asOf, staffing);
    return { covers, total: total.people, rows };
  },
  attrition(viewer: DemoViewer, input: Input<typeof attrition>, asOf: Date) {
    const { covers, total, rows } = grouped(viewer, input, asOf, (staff, period) =>
      departures(staff, period, input.include));
    return { covers, ...total, rows };
  },
  leave_taken(viewer: DemoViewer, input: Input<typeof leaveTaken>, asOf: Date) {
    const { covers, total, rows } = grouped(viewer, input, asOf, annualLeave);
    return { covers, ...total, rows };
  },
  open_roles(viewer: DemoViewer, input: Input<typeof openRoles>, asOf: Date) {
    const { covers, matches } = authorizedScope(viewer, input);
    const today = Math.floor(asOf.getTime() / msPerDay);
    const rows = roles.filter(role => matches(role) && role.opened <= today &&
      (role.filled === undefined || role.filled > today))
      .map(({ role, department, location, opened }) => ({ role, department, location, daysOpen: today - opened }));
    return { covers, total: rows.length, rows };
  },
};
