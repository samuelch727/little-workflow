"use client";

import { Renderer, useIsStreaming, useRendererQuery, useStateField, useTriggerAction } from "@openuidev/react-lang";
import { ArrowUpRight, RotateCw } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { createDashboardLibrary, type PartProps, type PartRenderers } from "../dashboard/parts.ts";
import { BarChartCard, DataTable, LineChartCard, Rows } from "./charts.tsx";
import { printValue } from "./format.ts";
import { FirstLoad, useFirstLoad } from "./first-load.ts";

/** How this app draws each part. Change these and every dashboard changes, saved ones included. */
const renderers: PartRenderers<ReactNode> = {
  Dashboard: function Dashboard({ props, renderNode }) {
    const streaming = useIsStreaming();
    const { isLoading, errors } = useRendererQuery();
    const [loaded, setLoaded] = useState(false);
    useEffect(() => {
      if (streaming) setLoaded(false);
      else if (!isLoading) setLoaded(true);
    }, [streaming, isLoading]);
    return (
      <FirstLoad value={!loaded}>
        <article className="@container grid grid-cols-[minmax(0,1fr)] gap-5" >
          <header className="grid gap-1">
            <h1 className="text-2xl font-semibold tracking-tight text-balance">{props.title}</h1>
            {props.description && <p className="max-w-prose text-sm text-muted-foreground">{props.description}</p>}
          </header>
          {hasAny(props.filters) && <div className="flex flex-wrap items-center gap-x-5 gap-y-3">{renderNode(props.filters)}</div>}
          {errors.length > 0 && <Failure message={errors[0]!.message} />}
          {/* A failed query leaves its placeholder zeros behind, so no numbers are better than these. */}
          <div className="grid grid-cols-[minmax(0,1fr)] gap-4" hidden={errors.length > 0}>{renderNode(props.rows)}</div>
          {hasAny(props.followUps) && (
            <section className="grid gap-2 pt-1">
              <h2 className="text-sm text-muted-foreground">Ask next</h2>
              <div className="flex flex-wrap gap-2">{renderNode(props.followUps)}</div>
            </section>
          )}
        </article>
      </FirstLoad>
    );
  },

  Row: ({ props, renderNode }) => {
    const items = (props.items ?? []).filter(Boolean);
    if (items.length > 0 && items.every(item => partName(item) === "Stat")) {
      return (
        <Card className="overflow-hidden py-0 shadow-none">
          <dl className={`-mr-px -mb-px grid ${items.length > 1 ? "grid-cols-2" : ""} ${statColumns[items.length] ?? "@2xl:grid-cols-4"}`}>
            {renderNode(items)}
          </dl>
        </Card>
      );
    }
    return <div className={`grid grid-cols-[minmax(0,1fr)] items-start gap-4 ${items.length > 1 ? "@2xl:grid-cols-[repeat(2,minmax(0,1fr))]" : ""}`}>{renderNode(items)}</div>;
  },

  Stat: function Stat({ props }) {
    const firstLoad = useFirstLoad();
    return (
      <div className="grid content-start gap-1 border-r border-b px-5 py-4">
        <dt className="text-[13px] text-muted-foreground">{props.label}</dt>
        <dd className="text-[1.75rem] leading-9 font-semibold tracking-tight">
          {firstLoad ? <Skeleton className="my-1.5 h-6 w-16" /> : statValue(props)}
        </dd>
        {props.hint && <dd className="text-xs text-muted-foreground">{props.hint}</dd>}
      </div>
    );
  },

  BarChart: ({ props }) => <BarChartCard {...props} />,
  LineChart: ({ props }) => <LineChartCard {...props} />,

  Table: ({ props }) => {
    const columns = (props.columns ?? []).flatMap(column => {
      const cell = (column as { props?: PartProps["Column"] } | null)?.props;
      return cell?.key ? [cell] : [];
    });
    return (
      <Card className="gap-3 py-5 shadow-none">
        <CardHeader className="gap-0.5 px-5">
          <CardTitle className="text-sm leading-5">{props.title}</CardTitle>
          {props.description && <CardDescription className="text-[13px]">{props.description}</CardDescription>}
        </CardHeader>
        <CardContent className="px-5">
          <Rows rows={props.rows}><DataTable rows={props.rows ?? []} columns={columns} /></Rows>
        </CardContent>
      </Card>
    );
  },
  Column: () => null,

  Select: function Filter({ props }) {
    const id = useId();
    const field = useStateField<string>("value", props.value);
    return (
      <div className="flex items-center gap-2">
        <label htmlFor={id} className="text-sm text-muted-foreground">{props.label}</label>
        <Select value={String(field.value ?? "")} onValueChange={field.setValue}>
          <SelectTrigger id={id} size="sm" className="bg-card shadow-none"><SelectValue /></SelectTrigger>
          <SelectContent>
            {(props.options ?? []).filter(Boolean).map(option => <SelectItem key={option} value={option}>{option.charAt(0).toUpperCase() + option.slice(1)}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
    );
  },

  Ask: function FollowUp({ props }) {
    const trigger = useTriggerAction();
    return (
      <Button variant="outline" size="sm" className="h-auto min-h-8 whitespace-normal text-left font-normal shadow-none" onClick={() => void trigger(props.label, undefined, props.onClick as never)}>
        {props.label}<ArrowUpRight className="text-muted-foreground" />
      </Button>
    );
  },
};

export const library = createDashboardLibrary<ReactNode>(renderers);

function Failure({ message }: { message: string }) {
  return (
    <div role="alert" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border px-5 py-4 text-sm">
      <p>{message.replace(/^Query "[^"]*" failed: /, "")}</p>
      <Renderer.Retry className="inline-flex shrink-0 items-center gap-1.5 font-medium underline-offset-4 hover:underline"><RotateCw className="size-3.5" />Try again</Renderer.Retry>
    </div>
  );
}

const statColumns: Record<number, string> = { 1: "", 2: "", 3: "@2xl:grid-cols-3" };
const hasAny = (items: unknown) => Array.isArray(items) && items.length > 0;
const partName = (item: unknown) => (item as { typeName?: string } | null)?.typeName;

function statValue({ value, format }: PartProps["Stat"]): ReactNode {
  if (format !== "days" || typeof value !== "number") return printValue(value, format);
  const [number, unit] = printValue(value, "days").split(" ");
  return <>{number}<span className="ml-1 text-base font-normal tracking-normal text-muted-foreground">{unit}</span></>;
}
