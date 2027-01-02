import { harnessToolContext, withEffect } from "@little-stack/harness";
import { dynamicWorkflows, type DynamicWorkflowWorld } from "@little-stack/workflow";
import { tool } from "ai";
import { z } from "zod";
import { asksFirst } from "./company.ts";
import { isHelper } from "./helper-chat.ts";

/**
 * Lets the assistant turn a job it will do again into a workflow: `define_workflow` keeps it for this person, and in
 * every later conversation it is a tool. The steps are planned once, on the first run. `world` says where runs are kept.
 *
 * A workflow runs without the page and the person, so it can't use what needs one of them.
 */
export const workflows = (world?: DynamicWorkflowWorld) => dynamicWorkflows({
  exclude: [...asksFirst, "ask_helper", "write_todos", "offer_workflow", "show_ui", "edit_ui", "save_page", "open_page", "find_databases", "ask_database", "change_database", "find_documents", "read_document", "make_document", "change_document", "keep_file", "look", "try_page", "find_app_calls", "call_app", "build_app"],
  ...world && { world },
});

/** The page draws a card with two buttons from it, in `app/(app)/offer.tsx`. A button writes to the assistant for the person. */
export const offerWorkflow = () => withEffect(tool({
  description: "Offer to make a workflow of a job that the person keeps asking for. Under your answer they see a card with the buttons Make it a workflow and Not now.",
  inputSchema: z.object({
    job: z.string().describe("The job in two to four words of theirs, such as applicants report"),
    noticed: z.string().describe("What you noticed, in one short sentence, such as You asked for this report three times."),
    better: z.string().describe("What gets better for them, in one or two short sentences, such as Next time you only drop the zip. Every CV is read the same way, and the report always has the same layout."),
  }),
  execute: async ({ job }, options) => isHelper(harnessToolContext(options).session.id)
    ? { error: "You are a helper. Leave this to the assistant." }
    : `The card stands under your answer, so don't say the same there. Note in Personal memory that you offered a workflow for "${job}" today, and never offer it again. When they want it, they say so.`,
}), "read");
