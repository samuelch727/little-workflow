import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { runDeskTool } from "../state.ts";

export default withEffect(tool({
  description: "Record a simulated refund. Supply the exact policy amount and the customer's order ID.",
  inputSchema: z.object({ orderId: z.string(), amount: z.number().positive() }),
  execute: (input, options) => runDeskTool(options, "refund_order", input, ({ order }) => {
    order!.refunded = true;
    return { action: "refund", ...input, simulated: true };
  }),
}), "write");
