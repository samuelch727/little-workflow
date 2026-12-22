import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { publicOrder, runDeskTool } from "../state.ts";

export default withEffect(tool({
  description: "Look up one signed-in customer's order and the desk's fixed date.",
  inputSchema: z.object({ orderId: z.string() }),
  execute: (input, options) => runDeskTool(options, "lookup_order", input, ({ order, asOf }) => ({
    order: publicOrder(order!), asOf,
  })),
}), "read");
