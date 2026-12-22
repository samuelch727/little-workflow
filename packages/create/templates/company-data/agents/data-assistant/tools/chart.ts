import { harnessToolContext, withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { staffFor, type StaffContext } from "../access";
import { chartSchema, denied } from "./result";

export const show_chart = withEffect(tool({
  description: "Render a recent query result. Set x and y to actual columns from its rows.",
  inputSchema: chartSchema,
  execute: (spec, options) => staffFor(harnessToolContext<StaffContext>(options).extraBody)
    ? spec : denied("Select a demo staff member."),
}), "read");
