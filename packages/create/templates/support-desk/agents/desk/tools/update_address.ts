import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import { runDeskTool } from "../state.ts";

export default withEffect(tool({
  description: "Record a simulated address change for the customer's order.",
  inputSchema: z.object({ orderId: z.string(), address: z.string().trim().min(3).max(240) }),
  execute: (input, options) => runDeskTool(options, "update_address", input, ({ order }) => {
    order!.address = input.address;
    return { action: "update_address", orderId: input.orderId, simulated: true };
  }),
}), "write");
