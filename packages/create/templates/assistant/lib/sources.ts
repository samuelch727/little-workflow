import { checkInput, UIDataError, type UIDataRouteOptions } from "@little-ui/ai-sdk";
import type { Tool } from "ai";
import { z } from "zod";
import { dates } from "../agents/assistant/calendar.ts";
import type { liveSources, sources } from "../agents/assistant/interfaces.ts";
import findOrders from "../agents/assistant/tools/find_orders.ts";
import staffDirectory from "../agents/assistant/tools/staff_directory.ts";
import stockLevels from "../agents/assistant/tools/stock_levels.ts";
import calendar from "../world/calendar.json" with { type: "json" };
import { findFunction, runFunction, type ReadSource } from "./functions.ts";
import type { Person } from "./people.ts";

type Answer = NonNullable<UIDataRouteOptions<Person>["sources"]>[string];

/** Asks one of the assistant's own tools, so an interface and the assistant never disagree. */
const from = <Input, Output>({ inputSchema, execute }: Tool<Input, Output>): Answer => async query =>
  execute!(await checkInput(inputSchema as z.ZodType<Input>, query), { toolCallId: "interface", messages: [], context: undefined as never });

/**
 * What the interfaces show, for the person who looks at them. The assistant wrote the query and nobody checked it, so
 * check it here, answer only what this person may see, and change nothing.
 */
const own: Record<keyof typeof sources, Answer> = {
  orders: from(findOrders),
  stock: from(stockLevels),
  people: async (query, asked) => {
    const { people, ...rest } = await from(staffDirectory)(query, asked) as { people: { away?: { until: string } }[] };
    // The reason somebody is away is not for a page that others can open.
    return { ...rest, people: people.map(({ away, ...person }) => ({ ...person, ...away && { away: { until: away.until } } })) };
  },
  calendar: async (query, { viewer }) => eventsFor(viewer.team, await checkInput(dates, query)),
};

/** What a function of a page reads, for the person it runs for. */
export const readFor = (viewer: Person): ReadSource => async (source, query) => {
  if (!Object.hasOwn(own, source)) throw new Error(`There is no \`data.${source}\`.`);
  return own[source as keyof typeof own](query as never, { viewer } as never);
};

const run = z.object({ function: z.string(), input: z.record(z.string(), z.json()).optional(), turn: z.unknown() });

/** Those, and what the functions of the pages answer. */
export const answers: Record<keyof typeof liveSources, Answer> = {
  ...own,
  run: async (query, { viewer }) => {
    const { function: id, input } = await checkInput(run, query);
    const fn = findFunction(viewer, id);
    if (!fn) throw new UIDataError(`There is no function ${id}.`, 404);
    return runFunction(fn, input, viewer, readFor(viewer));
  },
};

/** The company's dates and those of one team. */
export function eventsFor(team: string, { from, through }: z.infer<typeof dates>) {
  return {
    today: calendar.today,
    events: calendar.events.filter(({ date, who }) => (who === "everyone" || who === team) && (!from || date >= from) && (!through || date <= through)),
  };
}
