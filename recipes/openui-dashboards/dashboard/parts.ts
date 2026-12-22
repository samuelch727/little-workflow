import { action, createLibrary, defineComponent, markReactive, type ComponentRenderProps } from "@openuidev/lang-core";
import { z } from "zod";

/**
 * The parts an agent may build a dashboard from. The agent's prompt, the parser that checks its
 * work and the page that draws it all come from this one list.
 *
 * There is no free-text part on purpose. The numbers are live, so a sentence about them would go
 * stale the moment someone changes a filter or opens the dashboard next month.
 */

const format = z.enum(["number", "percent", "days"]).optional().describe("How to print the values");
const rows = z.array(z.record(z.string(), z.any())).describe("Rows of a Query result, for example staff.rows");
const chart = {
  title: z.string(),
  rows,
  x: z.string().describe("Row key for the group or period"),
  y: z.array(z.string()).describe("Row keys to draw"),
  format,
  description: z.string().optional().describe("What is measured, never what it shows"),
};

function bound<T extends z.ZodType>(schema: T): T {
  markReactive(schema);
  return schema;
}

const stat = {
  label: z.string(),
  value: z.union([z.number(), z.string()]),
  format,
  hint: z.string().optional().describe("The period or definition, in a few words"),
};
const column = { key: z.string().describe("Row key"), label: z.string(), format };
const select = {
  label: z.string(),
  value: bound(z.string().describe("The $variable this filter sets")),
  options: z.array(z.string()),
};
const ask = { label: z.string(), onClick: action().describe("@ToAssistant with the full question") };

export type PartProps = {
  Stat: z.infer<z.ZodObject<typeof stat>>;
  BarChart: z.infer<z.ZodObject<typeof chart>>;
  LineChart: z.infer<z.ZodObject<typeof chart>>;
  Table: { title: string; rows: Record<string, unknown>[]; columns: unknown[]; description?: string };
  Column: z.infer<z.ZodObject<typeof column>>;
  Select: z.infer<z.ZodObject<typeof select>>;
  Ask: z.infer<z.ZodObject<typeof ask>>;
  Row: { items: unknown[] };
  Dashboard: { title: string; description: string; filters: unknown[]; rows: unknown[]; followUps?: unknown[] };
};
export type PartName = keyof PartProps;
export type PartRenderers<Node> = { [Name in PartName]: (props: ComponentRenderProps<PartProps[Name], Node>) => Node };

/** Build the library. The page passes its renderers; the prompt script and the agent need none. */
export function createDashboardLibrary<Node = null>(render?: PartRenderers<Node>) {
  const part = <Name extends PartName, Shape extends z.ZodRawShape>(name: Name, description: string, props: z.ZodObject<Shape>) =>
    defineComponent({ name, description, props, component: (render?.[name] ?? (() => null)) as never });

  const Stat = part("Stat", "One headline number.", z.object(stat));
  const BarChart = part("BarChart", "Compares groups.", z.object(chart));
  const LineChart = part("LineChart", "A value over time.", z.object(chart));
  const Column = part("Column", "One table column.", z.object(column));
  const Table = part("Table", "Exact values, or rows with several fields.", z.object({
    title: z.string(), rows, columns: z.array(Column.ref), description: chart.description,
  }));
  const Select = part("Select", "A filter that sets a $variable. Use it in every Query it should change.", z.object(select));
  const Ask = part("Ask", "A button that asks the assistant a follow-up question.", z.object(ask));
  const Row = part("Row", "Cards side by side: up to four Stats, or up to two charts or tables.", z.object({
    items: z.array(z.union([Stat.ref, BarChart.ref, LineChart.ref, Table.ref])),
  }));
  const Dashboard = part("Dashboard", "The whole dashboard. Always the root.", z.object({
    title: z.string(),
    description: z.string().describe("What it covers, never a number or a finding"),
    filters: z.array(Select.ref),
    rows: z.array(Row.ref),
    followUps: z.array(Ask.ref).optional(),
  }));

  return createLibrary({ root: "Dashboard", components: [Dashboard, Row, Stat, BarChart, LineChart, Table, Column, Select, Ask] });
}
