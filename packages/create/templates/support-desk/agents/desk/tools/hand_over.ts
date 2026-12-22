import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { runDeskTool } from "../state.ts";

export default withEffect(tool({
  description: "Record a hand-over to a person in this simulated desk.",
  inputSchema: z.object({ orderId: z.string().optional(), reason: z.enum(["over-limit", "charge-dispute", "other"]) }),
  execute: (input, options) => runDeskTool(options, "hand_over", input, () => ({
    action: "hand_over", ...input, simulated: true,
  })),
}), "write");
