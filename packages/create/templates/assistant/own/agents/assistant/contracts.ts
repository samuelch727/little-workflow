import { remoteTool } from "@little-stack/harness/remote-tools";
import { z } from "zod";

// The tools that run in the app, next to its database: what each one takes and gives back. The app answers in
// `lib/company-data.ts`. They only read. To change something, ask the person first: see `asksFirst` in `company.ts`.

export const whom = z.object({
  name: z.string().optional().describe("All or part of a name"),
  team: z.string().optional(),
});

export const people = remoteTool({
  name: "company_people",
  description: "Find the people who use this app: their names and teams, and the id that a page knows them by.",
  inputSchema: whom,
  outputSchema: z.object({ people: z.array(z.object({ id: z.string(), name: z.string(), team: z.string() })) }),
});

export const contracts = [people];
