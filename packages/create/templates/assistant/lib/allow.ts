import type { z } from "zod";
import { asksFirst } from "../agents/assistant/company.ts";
import { changes } from "./company-data.ts";
import { db } from "./db.ts";
import { parse } from "./guard.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { allowed } from "./schema.ts";

/** What a tool that asks first writes, once the person allowed it. */
export type Change = {
  input: z.ZodType<Record<string, unknown>>;
  /** Writes it. It throws `Refused` for what this person may not change. */
  write: (person: Person, what: any) => void | Promise<void>;
};

/** Only the click of a person gets here, and the assistant never can. The app keeps who allowed what. */
export async function allow(person: Person, tool: string, input: unknown) {
  const change = asksFirst.includes(tool) ? changes[tool] : undefined;
  if (!change) throw new Refused(404, "This app can't write that.");
  const what = parse(change.input, input);
  await change.write(person, what);
  db().insert(allowed).values({ tool, what, person: person.id, at: new Date() }).run();
  return { saved: true };
}
