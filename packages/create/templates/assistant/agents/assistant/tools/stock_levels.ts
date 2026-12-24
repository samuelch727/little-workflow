import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import data from "../world/stock.json" with { type: "json" };

export default withEffect(tool({
  description: "How many of each bike are in the warehouse, how many fit, and the price in euros.",
  inputSchema: z.object({}),
  execute: async () => data,
}), "read");
