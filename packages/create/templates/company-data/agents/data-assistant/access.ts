import staffRows from "../../world/people/staff.json";
import { z } from "zod";

export const paramsSchema = z.strictObject({ staffId: z.string() });
export type StaffContext = { params: z.infer<typeof paramsSchema> };
export type Staff = (typeof staffRows)[number];

const byId = new Map(staffRows.map(person => [person.id, person]));
export const demoStaff = staffRows.filter(person => !person.alias.startsWith("practice-"));

export function staffFor(extraBody?: StaffContext): Staff | undefined {
  const parsed = paramsSchema.safeParse(extraBody?.params);
  return parsed.success ? byId.get(parsed.data.staffId) : undefined;
}

export function contextFor(person: Staff): StaffContext {
  return { params: { staffId: person.id } };
}

export const peopleAlternatives: Record<string, string> = {
  hr: "Ask for headcount, the staff directory, leave totals, or payroll totals by team.",
  manager: "Ask for headcount or leave totals for your own team.",
  sales: "Ask for headcount.",
  staff: "Ask for headcount.",
};
