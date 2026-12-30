import { remoteTool } from "@little-stack/harness/remote-tools";
import { z } from "zod";

// The tools that run in the app, next to its database: what each one takes and gives back. The app answers in
// `lib/company-data.ts`. They only read. To change something, ask the person first, as `tools/add_order_note.ts` does.

export const dates = z.object({
  from: z.iso.date().optional().describe("First day, such as 2026-12-14"),
  through: z.iso.date().optional().describe("Last day, included"),
});

export const calendar = remoteTool({
  name: "company_calendar",
  description: "Dates at Pebble Bikes: the company's and the person's own team's.",
  inputSchema: dates,
  outputSchema: z.object({
    today: z.string(),
    events: z.array(z.object({ date: z.string(), title: z.string(), who: z.string() })),
  }),
});

export const contracts = [calendar];
