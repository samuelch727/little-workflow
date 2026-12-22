import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { runDeskTool } from "../state.ts";
import { policy } from "../text.ts";

export default withEffect(tool({
  description: "Read the current Pebble Bikes support policy when you are unsure.",
  inputSchema: z.object({}),
  execute: (input, options) => runDeskTool(options, "read_policy", input, () => ({ policy })),
}), "read");
