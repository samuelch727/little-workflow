import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import data from "../world/people.json" with { type: "json" };

export default withEffect(tool({
  description: "Find people at Pebble Bikes: their team, job, email, and until when they are away.",
  inputSchema: z.object({
    name: z.string().optional().describe("All or part of a name"),
    team: z.enum(["Office", "Field", "Workshop"]).optional(),
  }),
  execute: async ({ name, team }) => ({
    today: data.today,
    people: data.people.filter(person =>
      (!name || person.name.toLowerCase().includes(name.toLowerCase())) && (!team || person.team === team)),
  }),
}), "read");
