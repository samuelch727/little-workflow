import { checkInput, UIDataError } from "@little-ui/ai-sdk";
import { z } from "zod";
import type { liveActions, liveSources } from "../agents/assistant/interfaces.ts";
import type { Answer } from "./ask-tool.ts";
import { answers as company } from "./company-data.ts";
import { findFunction, notHere, runFunction, saveWith, whyNotSave, type ReadSource } from "./functions.ts";
import { takeFiles } from "./page-files.ts";
import type { Person } from "./people.ts";
import { whoOf } from "./who.ts";

/** What a function of a page reads, for the person it runs for. */
export const readFor = (viewer: Person): ReadSource => async (source, query) => {
  if (!Object.hasOwn(company, source)) throw new Error(`There is no \`data.${source}\`.`);
  return company[source as keyof typeof company](query as never, { viewer } as never);
};

/** The assistant tries the page. Each try has an id of its own, and a copy of what the page keeps. */
const trial = z.uuid().nullish();
const run = z.object({ function: z.string(), input: z.record(z.string(), z.json()).optional(), turn: z.unknown().optional(), trial });

/** What the interfaces show: the company's data, who looks, and what the functions of the pages answer. */
export const answers: Record<keyof typeof liveSources, Answer> = {
  ...company,
  me: async (_query, { viewer }) => whoOf(viewer),
  run: async (query, { viewer }) => {
    const { function: id, input, trial } = await checkInput(run, query);
    return runFunction(functionFor(viewer, id), input, viewer, readFor(viewer), trial);
  },
};

function functionFor(viewer: Person, id: string) {
  const fn = findFunction(viewer, id);
  if (!fn) throw new UIDataError(notHere(id), 404);
  return fn;
}

const save = z.object({ function: z.string(), input: z.record(z.string(), z.json()).default({}), page: z.string().nullish(), trial });

/** What the interfaces can do, always as the person who pressed something in one. */
export const acts: Record<keyof typeof liveActions, (args: unknown[], context: { viewer: Person }) => Promise<unknown>> = {
  save: async ([order], { viewer }) => {
    const { function: id, input, page, trial } = await checkInput(save, order);
    const fn = functionFor(viewer, id);
    const why = whyNotSave(viewer, fn, page);
    if (why) throw new UIDataError(why, 403);
    // In a try the files are only examples, and nobody sent them.
    return saveWith(fn, trial ? input : await takeFiles(viewer, input, fn), viewer, trial);
  },
};
