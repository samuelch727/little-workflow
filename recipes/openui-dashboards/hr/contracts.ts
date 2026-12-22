import { remoteTool } from "@little-stack/harness/remote-tools";
import { z } from "zod";

/**
 * The HR questions this company answers. Two callers share them: the agent, while it designs a
 * dashboard, and the browser, which fills the dashboard in as the person looking at it.
 */

export const departments = ["Workshop", "Retail", "Sales", "Head office"] as const;
export const locations = ["Taipei", "Taichung", "Singapore"] as const;

const filters = {
  department: z.enum(["All", ...departments]).optional(),
  location: z.enum(["All", ...locations]).optional(),
};
const grouped = {
  groupBy: z.enum(["department", "location", "month"]),
  // A filter hands over text, so "2026" is as good as 2026.
  year: z.union([z.number().int(), z.string().trim().regex(/^[+-]?\d+$/)])
    .pipe(z.coerce.number<string | number>().int()),
  ...filters,
};
export const hrInputs = {
  headcount: z.strictObject(grouped),
  attrition: z.strictObject({ ...grouped, include: z.enum(["voluntary", "all"]).optional() }),
  leave_taken: z.strictObject(grouped),
  open_roles: z.strictObject(filters),
};

const group = z.string().describe("A department, a location, or a month as 2026-03");
const covers = z.string().describe("Whose data this is, for example \"All departments\" or \"Workshop only\"");

export const headcount = remoteTool({
  name: "headcount",
  description: "People employed at the end of the year, or of each month. For this year, up to today.",
  inputSchema: hrInputs.headcount,
  outputSchema: z.object({ covers, total: z.number(), rows: z.array(z.object({ group, people: z.number() })) }),
});

export const attrition = remoteTool({
  name: "attrition",
  description: "People who left in the year. The rate is leavers over average headcount, in percent. Voluntary leavers only, unless include is \"all\".",
  inputSchema: hrInputs.attrition,
  outputSchema: z.object({
    covers, leavers: z.number(), ratePct: z.number(),
    rows: z.array(z.object({ group, leavers: z.number(), ratePct: z.number() })),
  }),
});

export const leaveTaken = remoteTool({
  name: "leave_taken",
  description: "Days of annual leave taken in the year.",
  inputSchema: hrInputs.leave_taken,
  outputSchema: z.object({
    covers, days: z.number(), perPerson: z.number(),
    rows: z.array(z.object({ group, days: z.number(), perPerson: z.number() })),
  }),
});

export const openRoles = remoteTool({
  name: "open_roles",
  description: "Roles being hired for now.",
  inputSchema: hrInputs.open_roles,
  outputSchema: z.object({
    covers, total: z.number(),
    rows: z.array(z.object({ role: z.string(), department: z.string(), location: z.string(), daysOpen: z.number() })),
  }),
});

export const hrTools = [headcount, attrition, leaveTaken, openRoles] as const;
