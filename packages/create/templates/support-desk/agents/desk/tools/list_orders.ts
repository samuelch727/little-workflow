import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { publicOrder, runDeskTool } from "../state.ts";

export default withEffect(tool({
  description: "List orders for the signed-in customer and the desk's fixed date.",
  inputSchema: z.object({}),
  execute: (input, options) => runDeskTool(options, "list_orders", input, ({ orders, asOf }) => ({
    orders: orders.map(publicOrder), asOf,
  })),
}), "read");
