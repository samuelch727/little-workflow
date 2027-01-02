import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { inputId } from "./inputs.ts";

// A live page has a function of its own. The assistant writes it once. After that the page asks it for new numbers, or
// has it save what people enter, and the assistant has no part in it. The app runs it, in `lib/functions.ts`, and by itself when it has a schedule.

/** When a function runs by itself. */
const schedule = z.union([
  z.object({ every: z.string().regex(/^[1-9]\d*[smh]$/u, 'Write it as "30s", "5m" or "1h".').describe('Such as "1m", "15m" or "6h". The shortest is "5s".') }),
  z.object({
    at: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/u, 'Write it as "09:00".').describe('A time of day where the person is, such as "09:00".'),
    days: z.array(z.int().min(0).max(6)).min(1).optional().describe("Only on these days. 0 is Sunday, 1 is Monday."),
  }),
]);

/** What the assistant writes. */
export const functionDraft = z.object({
  title: z.string().min(1).describe('What it reads, in two or three words, such as "Model servers". The person sees it.'),
  code: z.string().describe("The whole TypeScript file. It exports one async function as its default."),
  input: z.record(z.string(), z.json()).optional().describe("What the page gives it. It is tried with this, and runs with it while the page is closed."),
  perPerson: z.boolean().optional().describe("True when it reads `data`, or goes by `viewer`, the person who looks. It then runs for each person apart, as that person."),
  store: z.string().min(1).max(100).optional().describe("The name of its database, when it keeps something. Functions of yours with the same name share one, such as this one and the one that takes its place later. find_databases says whether it is a SQLite or a PostgreSQL. With `perPerson`, only what it does as the person you write it for is kept, and for the others it can only read."),
  saves: z.array(z.record(z.string(), z.json())).min(1).optional().describe("When the file also exports `save`: examples of what the page sends to it, one for each thing it can do. They are tried in this order in an empty database, and nothing of them stays. Needs a `store`."),
  receives: z.object({
    input: inputId,
    examples: z.array(z.record(z.string(), z.json())).optional().describe("What you expect, one for each kind, when nothing came yet. They are tried in this order in an empty database, then what really came, then the examples in `saves`. Nothing of it stays there."),
  }).optional().describe("When the file also exports `receive`, for what something outside sends, such as a shortcut on a phone: the input that it comes from. Needs a `store`. Read the inputs skill first."),
  schedule: schedule.optional().describe("When it runs by itself, also while nobody has the page open."),
  wakes: z.object({
    when: z.string().describe('What ends the sentence "Wakes you when …", such as "requests keep waiting".'),
    rule: z.string().describe('The exact rule in a few words, such as "More than 5, for a minute".'),
  }).optional().describe("Only when the person wants to hear of something from you. The answer then says in `wake` what you should know, or null."),
  notifies: z.object({
    when: z.string().describe('What ends the sentence "Notifies you when …", such as "a server is down".'),
    rule: z.string().describe('The exact rule in a few words, such as "No answer for a minute".'),
  }).optional().describe("Only when people want a notification on their phone, tablet or computer. The answer then has it in `notify`, one short sentence that is sent as it stands, or null."),
});
export type FunctionDraft = z.infer<typeof functionDraft>;
/** As it is kept. A time of day is one where the person is. */
export type Schedule = { every: string } | { at: string; days?: number[]; timeZone: string };

/** The person's browser hands both to the app, as it does with `save_page`. */
export const functionTools = {
  write_function: withEffect(tool({
    description: "Write a function that a page runs by itself, to read a server and keep its numbers up to date, or to save what people enter. It is tried at once. "
      + "The result has its answer and the `function` id for `useQuery(\"run\", …)`, or what went wrong. "
      + "With `saves`, `saves` has what `save` returned to each example, and `answerAfter` the answer after them. With `receives`, `arrived` says how many that really came were tried, and which it refused. "
      + "When it goes by `viewer`, `others` has what somebody with another role or of another team gets, and what they can save. Read the live-pages skill first, the pages-that-save skill when people enter something, the inputs skill when something outside sends it, or the for-each-person skill when they get different things.",
    inputSchema: functionDraft,
  }), "write"),
  read_function: withEffect(tool({
    description: "Read a function that a page runs: what it answers this person now, and its code. So you can tell them what stands in a page, also in one that somebody else made: open_page has the ids. "
      + "A changed one is a new function: write it with write_function, and put the new id into the page.",
    inputSchema: z.object({
      function: z.string().describe("Its id, such as fn_3f9a51c07be2"),
      input: z.record(z.string(), z.json()).optional().describe("What to ask it, such as other words to search for. The code says what it takes."),
    }),
  }), "read"),
};
