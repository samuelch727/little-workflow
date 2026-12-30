import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";

/** The page draws the list from what the assistant writes here, in `app/(app)/todos.tsx`. Nothing else keeps it. */
export default withEffect(tool({
  description: "Show the person a to-do list for a longer job. They watch you go through it, so it has to be true at every moment. "
    + "Call it before the first todo, and again each time you finish one: mark that one completed and the next one in_progress. Send it in the same step as the tools for the next todo, so it costs no time. "
    + "Each call replaces the whole list. Add what turns out to be missing, and leave a todo open that you couldn't do. "
    + "Before you write your answer, send it a last time, so that only what you couldn't do is still open.",
  inputSchema: z.object({
    todos: z.array(z.object({
      text: z.string().describe("What you do, in a few plain words the person would use, such as Add up what each city bought. No names of tools, skills or files."),
      status: z.enum(["pending", "in_progress", "completed"]).describe("While you work, exactly one is in_progress"),
    })).describe("Every todo of the job, in the order you do them"),
  }),
  // The model reads this right before its next step. Without it, some write the list once and never tick anything off.
  execute: async ({ todos }) => {
    if (todos.every(({ status }) => status === "completed")) return "The person sees that everything is done. Write your answer now, and don't repeat the list.";
    const now = todos.findIndex(({ status }) => status === "in_progress");
    if (now < 0) return "The person sees that some of it is open and that you work on none of it. Begin with one, or write your answer and say why the rest is open.";
    const next = todos.slice(now + 1).find(({ status }) => status !== "completed");
    return `The person sees that you work on ${JSON.stringify(todos[now]!.text)} now. Once that is done, call write_todos again in your next step, ${next ? `beside the tools for ${JSON.stringify(next.text)}` : "and then answer"}.`;
  },
}), "read");
