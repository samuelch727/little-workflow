import { dynamicWorkflows, type DynamicWorkflowWorld } from "@little-stack/workflow";
import { asksFirst } from "./company.ts";

/**
 * Lets the assistant turn a job it will do again into a workflow: `define_workflow` keeps it for this person, and in
 * every later conversation it is a tool. The steps are planned once, on the first run. `world` says where runs are kept.
 *
 * A workflow runs without the page and the person, so it can't use what needs one of them.
 */
export const workflows = (world?: DynamicWorkflowWorld) => dynamicWorkflows({
  exclude: [...asksFirst, "ask_helper", "write_todos", "show_ui", "edit_ui", "save_page", "open_page", "find_documents", "read_document", "make_document", "change_document", "keep_file", "look", "try_page", "find_app_calls", "call_app", "build_app"],
  ...world && { world },
});
