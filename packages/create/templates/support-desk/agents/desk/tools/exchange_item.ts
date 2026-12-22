import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { runDeskTool } from "../state.ts";

export default withEffect(tool({
  description: "Record a simulated exchange for the customer's order.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: (input, options) => runDeskTool(options, "exchange_item", input, ({ order }) => {
    order!.exchanged = true;
    return { action: "exchange", ...input, simulated: true };
  }),
}), "write");
