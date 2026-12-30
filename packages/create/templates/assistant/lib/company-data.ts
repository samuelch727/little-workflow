import { remoteToolHandler } from "@little-stack/harness/remote-tools";
import { checkInput } from "@little-ui/ai-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { sources } from "../agents/assistant/company.ts";
import { calendar, dates } from "../agents/assistant/contracts.ts";
import findOrders from "../agents/assistant/tools/find_orders.ts";
import staffDirectory from "../agents/assistant/tools/staff_directory.ts";
import stockLevels from "../agents/assistant/tools/stock_levels.ts";
import world from "../agents/assistant/world/orders.json" with { type: "json" };
import events from "../world/calendar.json" with { type: "json" };
import type { Change } from "./allow.ts";
import { askTool, type Answer } from "./ask-tool.ts";
import { db } from "./db.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";
import { allowed } from "./schema.ts";

// What the app answers about the company's own systems. The sample is a made-up bike company, and all it knows are three
// files. `npm run own` takes it out of the app and leaves this file nearly empty, for yours.

/**
 * What the interfaces show, for the person who looks at them. The assistant wrote the query and nobody checked it, so
 * check it here, answer only what this person may see, and change nothing. `agents/assistant/company.ts` describes them.
 */
export const answers: Record<keyof typeof sources, Answer> = {
  orders: askTool(findOrders),
  stock: askTool(stockLevels),
  people: async (query, asked) => {
    const { people, ...rest } = await askTool(staffDirectory)(query, asked) as { people: { away?: { until: string } }[] };
    // The reason somebody is away is not for a page that others can open.
    return { ...rest, people: people.map(({ away, ...person }) => ({ ...person, ...away && { away: { until: away.until } } })) };
  },
  calendar: async (query, { viewer }) => eventsFor(viewer.team, await checkInput(dates, query)),
};

/** The company's dates and those of one team. */
const eventsFor = (team: string, { from, through }: z.infer<typeof dates>) => ({
  today: events.today,
  events: events.events.filter(({ date, who }) => (who === "everyone" || who === team) && (!from || date >= from) && (!through || date <= through)),
});

/** The tools of `agents/assistant/contracts.ts`. `principal` is the person whose turn it is. */
export const toolHandlers = [
  remoteToolHandler(calendar, (dates, { principal }) => eventsFor(principal.team as string, dates)),
];

/** What happens after Allow, for each tool that asks first. Check here what this person may change, and write to your own system. */
export const changes: Record<string, Change> = {
  add_order_note: {
    input: z.object({ order: z.string(), note: z.string().trim().min(1).max(2000) }),
    write: (_person, { order }) => {
      if (!world.orders.some(({ id }) => id === order)) throw new Refused(404, `There is no order ${order}.`);
    },
  },
};

/** What the app's own MCP server has for one person, `app/api/mcp`. */
export function addTools(server: McpServer, person: Person) {
  server.registerTool("order_notes", {
    description: "The notes this person allowed the assistant to write on orders, newest first.",
    inputSchema: { order: z.string().optional().describe("Only the notes on this order, such as PB-3107") },
    annotations: { readOnlyHint: true },
  }, ({ order }) => {
    const notes = db().select({ what: allowed.what, at: allowed.at }).from(allowed)
      .where(and(eq(allowed.tool, "add_order_note"), eq(allowed.person, person.id), order ? eq(sql`json_extract(${allowed.what}, '$.order')`, order) : undefined))
      .orderBy(desc(allowed.at), desc(allowed.id)).limit(50).all();
    return { content: [{ type: "text" as const, text: JSON.stringify({ notes: notes.map(({ what, at }) => ({ ...what, at: at.toISOString() })) }) }] };
  });
}
