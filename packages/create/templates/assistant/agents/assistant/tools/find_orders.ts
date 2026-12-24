import { withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import data from "../world/orders.json" with { type: "json" };

const day = z.iso.date();

/** To use your own orders, replace `data` with a query. Keep `withEffect(…, "read")`: checks may call only reads. */
export default withEffect(tool({
  description: "Find customer orders (sale) or orders placed with a supplier (purchase). Amounts are in euros.",
  inputSchema: z.object({
    kind: z.enum(["sale", "purchase"]).default("sale"),
    id: z.string().optional().describe("One order, such as PB-3107. Leave out the rest."),
    from: day.optional().describe("First day, such as 2026-12-14"),
    through: day.optional().describe("Last day, included"),
    model: z.string().optional().describe("City 2, Trail 5, Cargo 1 or Kids 20"),
    status: z.string().optional().describe("A sale is waiting, sent, delivered or refunded. A purchase is ordered or received."),
  }),
  execute: async ({ kind, id, from, through, model, status }) => ({
    today: data.today,
    orders: data.orders.filter(order => id ? order.id === id.toUpperCase()
      : order.kind === kind && (!from || order.date >= from) && (!through || order.date <= through) &&
        (!model || order.model === model) && (!status || order.status === status)),
  }),
}), "read");
