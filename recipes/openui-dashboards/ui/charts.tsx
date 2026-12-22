"use client";

import { ChartColumn, Table2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Bar, BarChart, CartesianGrid, LabelList, Line, LineChart, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import type { PartProps } from "../dashboard/parts.ts";
import { useFirstLoad } from "./first-load.ts";
import { isMonth, printGroup, printKey, printTick, printValue, type Format } from "./format.ts";

type RowList = Record<string, unknown>[];
type ChartProps = PartProps["BarChart"];

const colors = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)"];
const tick = { fill: "var(--muted-foreground)" };
const color = (index: number) => colors[index] ?? "var(--muted-foreground)";

export function BarChartCard(props: ChartProps) {
  const { x, format } = props;
  const rows = props.rows ?? [];
  const series = props.y ?? [];
  const overTime = rows.some(row => isMonth(row[x]));
  const labelled = series.length === 1;
  const height = Math.max(56, rows.length * (series.length * 20 + 20) + (labelled ? 0 : 28));
  const longest = Math.max(4, ...rows.map(row => printGroup(row[x]).length));

  return (
    <ChartCard {...props} rows={rows} series={series}>
      {overTime ? (
        <ChartContainer config={configFor(series)} className="aspect-auto h-60 w-full">
          <BarChart data={rows} margin={{ top: 8, right: 4, left: 0, bottom: 0 }} barGap={2}>
            <CartesianGrid vertical={false} stroke="var(--chart-grid)" />
            <XAxis dataKey={x} tickFormatter={printGroup} tickLine={false} axisLine={false} tickMargin={8} interval="equidistantPreserveStart" tick={tick} />
            <YAxis width={40} tickFormatter={value => printTick(value, format)} tickLine={false} axisLine={false} allowDecimals={false} tick={tick} />
            <ChartTooltip cursor={{ fill: "var(--muted)", opacity: 0.6 }} content={<Readout x={x} format={format} />} />
            {series.map((key, index) => (
              <Bar key={key} dataKey={key} fill={color(index)} maxBarSize={24} radius={[4, 4, 0, 0]} isAnimationActive={false} />
            ))}
          </BarChart>
        </ChartContainer>
      ) : (
        <ChartContainer config={configFor(series)} className="aspect-auto w-full" style={{ height }}>
          <BarChart data={rows} layout="vertical" margin={{ top: 0, right: 48, left: 0, bottom: 0 }} barGap={2}>
            <XAxis type="number" hide domain={[0, (most: number) => most || 1]} />
            <YAxis
              type="category" dataKey={x} tickFormatter={printGroup} tickLine={false} axisLine={false}
              width={Math.min(132, longest * 7 + 12)} tick={{ ...tick, fontSize: 13 }}
            />
            <ChartTooltip cursor={{ fill: "var(--muted)", opacity: 0.6 }} content={<Readout x={x} format={format} />} />
            {series.map((key, index) => (
              <Bar key={key} dataKey={key} fill={color(index)} maxBarSize={20} minPointSize={1} radius={[0, 4, 4, 0]} isAnimationActive={false}>
                <LabelList
                  dataKey={key}
                  content={({ x: left, y: top, width, height: thick, value }) => (
                    <text
                      x={Number(left) + Number(width) + 8} y={Number(top) + Number(thick) / 2} dy="0.35em"
                      fontSize={12} className="fill-foreground tabular-nums"
                    >
                      {printTick(value, format)}
                    </text>
                  )}
                />
              </Bar>
            ))}
          </BarChart>
        </ChartContainer>
      )}
    </ChartCard>
  );
}

export function LineChartCard(props: ChartProps) {
  const { x, format } = props;
  const rows = props.rows ?? [];
  const series = props.y ?? [];
  const last = rows.length - 1;
  return (
    <ChartCard {...props} rows={rows} series={series}>
      <ChartContainer config={configFor(series)} className="aspect-auto h-60 w-full">
        <LineChart data={rows} margin={{ top: 16, right: 36, left: 0, bottom: 0 }}>
          <CartesianGrid vertical={false} stroke="var(--chart-grid)" />
          <XAxis dataKey={x} tickFormatter={printGroup} tickLine={false} axisLine={false} tickMargin={8} interval="equidistantPreserveStart" tick={tick} />
          <YAxis
            width={40} tickFormatter={value => printTick(value, format)} tickLine={false} axisLine={false}
            allowDecimals={false} domain={[0, "auto"]} tick={tick}
          />
          <ChartTooltip cursor={{ stroke: "var(--muted-foreground)", strokeWidth: 1 }} content={<Readout x={x} format={format} />} />
          {series.map((key, index) => (
            <Line
              key={key} dataKey={key} stroke={color(index)} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
              isAnimationActive={false} activeDot={{ r: 5, stroke: "var(--card)", strokeWidth: 2 }}
              dot={({ cx, cy, index: at }) => at === last && typeof cy === "number"
                ? <circle key={at} cx={cx} cy={cy} r={5} fill={color(index)} stroke="var(--card)" strokeWidth={2} />
                : <g key={at} />}
            >
              <LabelList
                dataKey={key}
                content={({ x: left, y: top, index: at, value }) => at === last
                  ? <text x={Number(left) + 10} y={Number(top) + 4} fontSize={12} className="fill-foreground font-medium">{printTick(value, format)}</text>
                  : null}
              />
            </Line>
          ))}
        </LineChart>
      </ChartContainer>
    </ChartCard>
  );
}

export function DataTable({ rows, columns }: { rows: RowList; columns: { key: string; label: string; format?: Format }[] }) {
  const numeric = (key: string) => rows.length > 0 && rows.every(row => typeof row[key] === "number");
  return (
    <Table>
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          {columns.map(({ key, label }) => (
            <TableHead key={key} className={`whitespace-normal text-muted-foreground first:pl-0 last:pr-0 ${numeric(key) ? "text-right" : ""}`}>{label}</TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row, index) => (
          <TableRow key={index}>
            {columns.map(({ key, format }) => (
              <TableCell key={key} className={`whitespace-normal first:pl-0 last:pr-0 ${numeric(key) ? "text-right tabular-nums" : ""}`}>
                {typeof row[key] === "number" ? printValue(row[key], format) : printGroup(row[key])}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

/** Rows once there are any, a placeholder before the first answer, a sentence when the answer is none. */
export function Rows({ rows, children }: { rows?: RowList; children: ReactNode }) {
  const firstLoad = useFirstLoad();
  if (firstLoad) return <Skeleton className="h-40 w-full" />;
  if (!rows?.length) return <p className="py-10 text-center text-sm text-muted-foreground">Nothing matches these filters.</p>;
  return children;
}

function ChartCard({ title, description, x, format, rows, series, children }: ChartProps & { series: string[]; children: ReactNode }) {
  const [asTable, setAsTable] = useState(false);
  const ready = !useFirstLoad() && rows.length > 0;
  const other = asTable ? "Show as chart" : "Show as table";
  return (
    <Card className="gap-4 py-5 shadow-none">
      <CardHeader className="gap-0.5 px-5">
        <CardTitle className="text-sm leading-5">{title}</CardTitle>
        {description && <CardDescription className="text-[13px]">{description}</CardDescription>}
        {ready && (
          <CardAction>
            <Button variant="ghost" size="icon" className="-my-1.5 -mr-2 size-8 text-muted-foreground" aria-label={`${other}: ${title}`} title={other} onClick={() => setAsTable(!asTable)}>
              {asTable ? <ChartColumn /> : <Table2 />}
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="px-5">
        {series.length > 1 && !asTable && ready && (
          <ul className="mb-4 flex flex-wrap gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
            {series.map((key, index) => (
              <li key={key} className="flex items-center gap-1.5">
                <span aria-hidden className="size-2.5 rounded-[3px]" style={{ background: color(index) }} />{printKey(key)}
              </li>
            ))}
          </ul>
        )}
        <Rows rows={rows}>
          {asTable ? <DataTable rows={rows} columns={[{ key: x, label: columnFor(x, rows) }, ...series.map(key => ({ key, label: printKey(key), format }))]} /> : children}
        </Rows>
      </CardContent>
    </Card>
  );
}

const columnFor = (x: string, rows: RowList) => (rows.some(row => isMonth(row[x])) ? "Month" : printKey(x));

const configFor = (series: string[]): ChartConfig =>
  Object.fromEntries(series.map((key, index) => [key, { label: printKey(key), color: color(index) }]));

type ReadoutProps = {
  x: string;
  format: Format;
  active?: boolean;
  payload?: { dataKey?: unknown; value?: unknown; color?: string; payload?: Record<string, unknown> }[];
};

function Readout({ active, payload, x, format }: ReadoutProps) {
  if (!active || !payload?.length) return null;
  return (
    <div className="grid gap-1 rounded-lg border bg-popover px-3 py-2 text-xs text-popover-foreground shadow-md">
      <p className="text-muted-foreground">{printGroup(payload[0]?.payload?.[x])}</p>
      {payload.map((entry, index) => (
        <p key={index} className="flex items-center gap-2">
          <span aria-hidden className="h-0.5 w-3 rounded-full" style={{ background: color(index) }} />
          <span className="text-sm font-semibold tabular-nums">{printValue(entry.value, format)}</span>
          <span className="text-muted-foreground">{printKey(String(entry.dataKey))}</span>
        </p>
      ))}
    </div>
  );
}
