import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";

// The assistant uses a page before the person does. Their browser opens the page once more, where nobody sees it, and
// presses and writes there. The page only thinks that it can save and send: see `components/trying/`.

const step = z.object({
  press: z.string().optional(), fill: z.string().optional(), with: z.string().optional(), choose: z.string().optional(), from: z.string().optional(),
  key: z.string().optional(), seconds: z.number().optional(), wait: z.number().optional(), look: z.boolean().optional(), in: z.string().optional(),
});
export type Step = z.infer<typeof step>;

export const tryTools = {
  try_page: withEffect(tool({
    description: "Use a page or what you drew with show_ui, as this person would: press, write, choose and play. You hear after each step what changed, and get a picture at the end. It is a copy that begins anew each time and that nobody sees. Nothing in it is saved, sent or opened for real.",
    inputSchema: z.object({
      at: z.string().describe("The pageId or the link of a page, or the uiId of what you drew in this conversation."),
      steps: z.array(step).describe(`One after the other. Name things by the words that stand on them or beside them. Each step is one of these:
{ "press": "Add" } a button, tab, switch, box, menu, row or link. { "press": "Remove", "in": "Mia" } the one that belongs to these words, when there are several. In a table it is the row and the column: "in": "Mia, Monday".
{ "fill": "Name", "with": "Mia" } a field, a number, a slider, or a day such as 2027-01-15. What was there goes.
{ "choose": "Workshop", "from": "Team" } one of a list. { "choose": "note.pdf", "from": "Delivery note" } an example with this name, in a field for files. To press that field puts one in too.
{ "key": "Enter" } also "ArrowLeft", "Escape", "a". In a game, { "key": "ArrowLeft", "seconds": 2 } holds it down.
{ "press": "40%, 75%" } in a game: this place, from the left and from the top.
{ "wait": 3 } seconds. { "look": true } a picture of this moment.
All of them together have 90 seconds.
Without steps you hear what is on the page and what can be used.`),
      phone: z.boolean().optional().describe("As wide as on a phone."),
    }),
  }), "read"),
};
