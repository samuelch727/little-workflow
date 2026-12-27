import { checkInput, type UIDataRouteOptions } from "@little-ui/ai-sdk";
import type { Tool } from "ai";
import type { z } from "zod";
import { dates } from "../agents/assistant/calendar.ts";
import type { sources } from "../agents/assistant/interfaces.ts";
import findOrders from "../agents/assistant/tools/find_orders.ts";
import staffDirectory from "../agents/assistant/tools/staff_directory.ts";
import stockLevels from "../agents/assistant/tools/stock_levels.ts";
import calendar from "../world/calendar.json" with { type: "json" };
import type { Person } from "./people.ts";

type Answer = NonNullable<UIDataRouteOptions<Person>["sources"]>[string];

/** Asks one of the assistant's own tools, so an interface and the assistant never disagree. */
const from = <Input, Output>({ inputSchema, execute }: Tool<Input, Output>): Answer => async query =>
  execute!(await checkInput(inputSchema as z.ZodType<Input>, query), { toolCallId: "interface", messages: [], context: undefined as never });

/**
 * What the interfaces show, for the person who looks at them. The assistant wrote the query and nobody checked it, so
 * check it here, answer only what this person may see, and change nothing.
 */
export const answers: Record<keyof typeof sources, Answer> = {
  orders: from(findOrders),
  stock: from(stockLevels),
  people: async (query, asked) => {
    const { people, ...rest } = await from(staffDirectory)(query, asked) as { people: { away?: { until: string } }[] };
    // The reason somebody is away is not for a page that others can open.
    return { ...rest, people: people.map(({ away, ...person }) => ({ ...person, ...away && { away: { until: away.until } } })) };
  },
  calendar: async (query, { viewer }) => eventsFor(viewer.team, await checkInput(dates, query)),
};

/** The company's dates and those of one team. */
export function eventsFor(team: string, { from, through }: z.infer<typeof dates>) {
  return {
    today: calendar.today,
    events: calendar.events.filter(({ date, who }) => (who === "everyone" || who === team) && (!from || date >= from) && (!through || date <= through)),
  };
}
