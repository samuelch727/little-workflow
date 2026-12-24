import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";

/**
 * This tool has no code here, so the assistant cannot write by itself. The page shows the person
 * the note, and the app saves it when they allow it. Give your own tools that change something the same shape.
 */
export default withEffect(tool({
  description: "Ask the person to allow a note on an order. They see exactly this text. The result says whether they allowed it.",
  inputSchema: z.object({
    order: z.string().describe("The order, such as PB-3107"),
    note: z.string().describe("The whole note, ready to be read by whoever handles the order"),
  }),
}), "write");
