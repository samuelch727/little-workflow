import assert from "node:assert/strict";
import { test } from "node:test";
import { answers } from "../hr/answers.ts";
import { viewers } from "../hr/viewers.ts";

const thisYear = new Date().getUTCFullYear();

test("headcount, attrition, leave and open roles agree with their scoped fixture slices", () => {
  const [mei, omar] = viewers;
  const now = new Date(Date.UTC(thisYear - 1, 7, 15, 12));
  const month = { year: thisYear - 1, groupBy: "month" } as const;
  const department = { year: thisYear - 1, groupBy: "department" } as const;
  for (const viewer of viewers) {
    const staff = answers.headcount(viewer, month, now);
    assert.equal(staff.rows.length, 8);
    assert.equal(staff.rows.at(-1)!.people, staff.total);
    assert.equal(answers.headcount(viewer, department, now).rows.reduce((a, b) => a + b.people, 0), staff.total);
    const allLeaves = answers.attrition(viewer, { ...month, include: "all" }, now);
    assert.equal(allLeaves.rows.reduce((a, b) => a + b.leavers, 0), allLeaves.leavers);
    assert.ok(allLeaves.leavers >= answers.attrition(viewer, month, now).leavers);
    const timeOff = answers.leave_taken(viewer, month, now);
    assert.equal(timeOff.rows.reduce((a, b) => a + b.days, 0), timeOff.days);
    assert.equal(answers.leave_taken(viewer, department, now).rows.reduce((a, b) => a + b.days, 0), timeOff.days);
    const jobs = answers.open_roles(viewer, {}, now);
    assert.equal(jobs.total, jobs.rows.length);
    assert.ok(jobs.rows.every(row => row.daysOpen >= 0));
  }
  assert.deepEqual(answers.open_roles(omar, {}, now).rows,
    answers.open_roles(mei, {}, now).rows.filter(row => row.department === "Workshop"));
  assert.equal(answers.headcount(mei, { ...month, year: thisYear + 20 }, now).total, 0);
  const openToday = answers.open_roles(mei, {}, new Date()).rows;
  assert.ok(openToday.length > 0 && openToday.every(row => row.role !== "Shop lead"));
});
