import { harnessToolContext, withEffect } from "@little-stack/harness";
import { tool } from "ai";
import { z } from "zod";
import orders from "../../../world/sales/orders.json";
import calendar from "../../../world/calendar.json";
import { staffFor, type Staff, type StaffContext } from "../access";
import { denied, result, totals } from "./result";

export const salesQuery = z.strictObject({
  table: z.literal("orders"),
  metric: z.enum(["units", "revenueUsd"]),
  filters: z.strictObject({
    from: z.iso.date().optional(),
    through: z.iso.date().optional(),
    product: z.enum(["city", "trail"]).optional(),
    region: z.enum(["north", "south"]).optional(),
  }).optional(),
  groupBy: z.enum(["month", "product", "region", "total"]).optional(),
}).refine(({ filters }) => !filters?.from || !filters.through || filters.from <= filters.through,
  "Set from on or before through.");

export function readSales(actor: Staff | undefined, spec: z.infer<typeof salesQuery>) {
  const filters = spec.filters;
  if (!actor) return denied("Select a demo staff member.");
  if (actor.role !== "sales" && actor.role !== "manager") return denied("Ask for headcount instead.");
  if (actor.role === "manager" && filters?.region && filters.region !== actor.region) {
    return denied("Ask for sales in your own region.");
  }

  const region = actor.role === "manager" ? actor.region : filters?.region;
  const through = filters?.through && filters.through < calendar.asOf ? filters.through : calendar.asOf;
  const rows = orders.filter(order => (!region || order.region === region) &&
    (!filters?.product || order.product === filters.product) &&
    (!filters?.from || order.date >= filters.from) && order.date <= through);
  const group = (row: (typeof orders)[number]) => {
    switch (spec.groupBy) {
      case "month": return row.date.slice(0, 7);
      case "region": return row.region;
      case "product": return row.product;
      default: return "Total";
    }
  };
  return result(totals(rows, group, row => row[spec.metric]), { value: spec.metric === "units" ? "bikes" : "USD" },
    `${region ?? "all regions"}, ${filters?.product ?? "all products"}, ${filters?.from ?? "first recorded order"} through ${through}`);
}

export const query_sales = withEffect(tool({
  description: "Read authorized sales aggregates for orders. Dates are inclusive ISO calendar dates.",
  inputSchema: salesQuery,
  execute: (spec, options) => readSales(staffFor(harnessToolContext<StaffContext>(options).extraBody), spec),
}), "read");
