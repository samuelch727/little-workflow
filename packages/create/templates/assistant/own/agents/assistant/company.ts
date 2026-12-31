// What the assistant knows of your company's own systems. The app reads this file too, and so does the browser, so keep
// code and secrets out of it. The app's own part is `lib/company.ts` and `lib/company-data.ts`.

/** Stands under "Finding things out" in `instructions.ts`. Say here what each of your tools has, and when to use it. */
export const finding = `- company_people has the people who use this app, with their teams.
- Look before you answer, and never guess a number. You can't see the company's other systems, such as its orders, its accounts or its calendar. When a question needs one of them, say so in a few words, and ask for a file or for the figures.`;

/** Stands under "Changing things" there. */
export const changing = `- You can't change anything in the company's other systems. Write what should change, ready to copy, and the person does it.`;

/**
 * The tools that ask the person before anything is written. Such a tool has no code: only a description and an input, in
 * `agents/assistant/tools/`. `asks` in `lib/company.ts` has the words of its card, and `changes` in `lib/company-data.ts` writes.
 */
export const asksFirst: string[] = [];

/** What the app's own MCP server has, `app/api/mcp`. Without a word here the assistant doesn't use it. */
export const appServer: string | undefined = undefined;

/**
 * The data an interface can read by itself, each time somebody opens it. The app answers, in `lib/company-data.ts`, and
 * never the assistant. To add your own, describe it here and answer it there.
 */
export const sources = {
  people: {
    description: "The people who use this app, with their teams.",
    signature: "(query: { name?: string; team?: string }) => { people: { id: string; name: string; team: string }[] }",
    example: 'useQuery("people", {})',
  },
};
