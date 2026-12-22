"use client";

import { Bar, BarChart, CartesianGrid, LabelList, Line, LineChart, XAxis } from "recharts";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ChartContainer, ChartTooltip, ChartTooltipContent } from "@/components/ui/chart";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ChartTile } from "./chart-tiles";

const month = new Intl.DateTimeFormat("en", { month: "short", year: "numeric", timeZone: "UTC" });
const date = new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" });

function label(value: string | number) {
  const text = String(value)
    .replace(/\d{4}-\d{2}-\d{2}/g, day => date.format(new Date(day)))
    .replace(/^\d{4}-\d{2}$/, day => month.format(new Date(`${day}-01`)));
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function amount(value: unknown, unit?: string) {
  if (typeof value !== "number") return String(value);
  return unit === "USD" ? `$${value.toLocaleString("en-US")}` : value.toLocaleString("en-US");
}

export function Chart({ title, spec, result }: ChartTile) {
  const unit = result.units[spec.y];
  const rows = result.rows.map(row => ({ label: label(row[spec.x]), value: row[spec.y] }));
  const sameYear = new Set(rows.map(row => /^[A-Z][a-z]{2} (\d{4})$/.exec(row.label)?.[1] ?? row.label)).size === 1;
  const values = <LabelList dataKey="value" position="top" offset={8} className="fill-foreground" formatter={value => amount(value, unit)} />;
  const summary = rows.map(row => `${row.label}: ${amount(row.value, unit)}`).join(", ");
  const axes = <>
    <CartesianGrid vertical={false} />
    <XAxis dataKey="label" tickLine={false} axisLine={false} tickMargin={8} interval="equidistantPreserveStart" tickFormatter={sameYear ? value => value.split(" ")[0] : undefined} />
    <ChartTooltip content={<ChartTooltipContent indicator="line" />} />
  </>;

  return <Card size="sm" className="border ring-0">
    <CardHeader>
      <CardTitle>{title}</CardTitle>
      <CardDescription>{label(result.scope)}</CardDescription>
    </CardHeader>
    <CardContent>
      {spec.kind === "table"
        ? <Table>
            <TableHeader><TableRow><TableHead>{label(spec.x)}</TableHead><TableHead className={unit ? "text-right" : ""}>{label(unit ?? spec.y)}</TableHead></TableRow></TableHeader>
            <TableBody>{rows.map((row, index) => <TableRow key={index}>
              <TableCell className="font-medium">{row.label}</TableCell>
              <TableCell className={unit ? "text-right tabular-nums" : "text-muted-foreground"}>{amount(row.value, unit)}</TableCell>
            </TableRow>)}</TableBody>
          </Table>
        : rows.length === 1
          ? <p className="text-3xl font-semibold tracking-tight tabular-nums">{amount(rows[0].value, unit)}{" "}
              {unit !== "USD" && <span className="text-base font-normal tracking-normal text-muted-foreground">{unit}</span>}
            </p>
          : <ChartContainer role="img" aria-label={summary} config={{ value: { label: title, color: "var(--chart-1)" } }} className="aspect-auto h-56 w-full">
              {spec.kind === "bar"
                ? <BarChart data={rows} margin={{ top: 24 }}>
                    {axes}
                    <Bar dataKey="value" fill="var(--color-value)" radius={6} maxBarSize={72} isAnimationActive={false}>{values}</Bar>
                  </BarChart>
                : <LineChart data={rows} margin={{ top: 24, left: 20, right: 20 }}>
                    {axes}
                    <Line dataKey="value" type="monotone" stroke="var(--color-value)" strokeWidth={2} dot={{ fill: "var(--color-value)", r: 3 }} isAnimationActive={false} />
                  </LineChart>}
            </ChartContainer>}
    </CardContent>
  </Card>;
}
