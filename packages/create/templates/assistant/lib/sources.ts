import { checkInput, UIDataError } from "@little-ui/ai-sdk";
import { z } from "zod";
import type { liveSources } from "../agents/assistant/interfaces.ts";
import type { Answer } from "./ask-tool.ts";
import { answers as company } from "./company-data.ts";
import { findFunction, runFunction, type ReadSource } from "./functions.ts";
import type { Person } from "./people.ts";
import { whoOf } from "./who.ts";

/** What a function of a page reads, for the person it runs for. */
export const readFor = (viewer: Person): ReadSource => async (source, query) => {
  if (!Object.hasOwn(company, source)) throw new Error(`There is no \`data.${source}\`.`);
  return company[source as keyof typeof company](query as never, { viewer } as never);
};

const run = z.object({ function: z.string(), input: z.record(z.string(), z.json()).optional(), turn: z.unknown().optional() });

/** What the interfaces show: the company's data, who looks, and what the functions of the pages answer. */
export const answers: Record<keyof typeof liveSources, Answer> = {
  ...company,
  me: async (_query, { viewer }) => whoOf(viewer),
  run: async (query, { viewer }) => {
    const { function: id, input } = await checkInput(run, query);
    const fn = findFunction(viewer, id);
    if (!fn) throw new UIDataError(`There is no function ${id}.`, 404);
    return runFunction(fn, input, viewer, readFor(viewer));
  },
};
