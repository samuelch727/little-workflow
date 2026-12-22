import { z } from "zod";

export const chartSchema = z.strictObject({
  resultId: z.uuid(),
  kind: z.enum(["bar", "line", "table"]),
  x: z.string(),
  y: z.string(),
});

export const resultSchema = z.object({
  resultId: z.uuid(),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
  units: z.record(z.string(), z.string()),
  scope: z.string(),
});

export type ChartSpec = z.infer<typeof chartSchema>;
export type QueryResult = z.infer<typeof resultSchema>;
type Row = QueryResult["rows"][number];

export function result(rows: Row[], units: QueryResult["units"], scope: string): QueryResult {
  return { resultId: crypto.randomUUID(), rows, units, scope };
}

export function totals<RowType>(rows: RowType[], group: (row: RowType) => string, value: (row: RowType) => number): Row[] {
  const grouped = new Map<string, number>();
  for (const row of rows) {
    const key = group(row);
    grouped.set(key, (grouped.get(key) ?? 0) + value(row));
  }
  if (!grouped.size) grouped.set("Total", 0);
  return [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([label, value]) => ({ label, value }));
}

export function denied(hint: string) {
  return { error: "not_allowed" as const, hint };
}
