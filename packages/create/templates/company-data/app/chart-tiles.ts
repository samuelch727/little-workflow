import { chartSchema, resultSchema, type ChartSpec, type QueryResult } from "../agents/data-assistant/tools/result";

type ToolPart = { type: string; state?: unknown; input?: unknown; output?: unknown };
export type ChartTile = { title: string; spec: ChartSpec; result: QueryResult };

const titles: Record<string, string> = {
  headcount: "Headcount", directory: "Staff directory", leave_days: "Leave taken", annual_pay: "Annual pay",
  units: "Bikes sold", revenueUsd: "Revenue",
};

export function chartTiles(parts: readonly ToolPart[]) {
  const results = new Map<string, { title: string; result: QueryResult }>();
  const tiles: ChartTile[] = [];
  for (const part of parts) {
    if (part.state !== "output-available") continue;
    if (part.type === "tool-query_people" || part.type === "tool-query_sales") {
      const parsed = resultSchema.safeParse(part.output);
      const metric = (part.input as { metric?: string } | undefined)?.metric ?? "";
      if (parsed.success) results.set(parsed.data.resultId, { title: titles[metric] ?? "Result", result: parsed.data });
    }
    if (part.type === "tool-show_chart") {
      const parsed = chartSchema.safeParse(part.output);
      if (!parsed.success) continue;
      const spec = parsed.data;
      const found = results.get(spec.resultId);
      if (found?.result.rows.length && found.result.rows.every(row =>
        Object.hasOwn(row, spec.x) && Object.hasOwn(row, spec.y) &&
        (spec.kind === "table" || typeof row[spec.y] === "number"))) tiles.push({ spec, ...found });
    }
  }
  return tiles;
}
