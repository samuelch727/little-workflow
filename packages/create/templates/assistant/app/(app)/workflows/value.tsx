"use client";

import { useState } from "react";
import { Markdown } from "@/components/markdown";

const label = (key: string) => {
  const words = key.replace(/Eur$/u, "").replace(/([a-z])([A-Z])/gu, "$1 $2").replaceAll("_", " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};
const day = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
const number = new Intl.NumberFormat("en-GB");
const isText = (value: unknown): value is string => typeof value === "string" && value.includes("\n");
const isThing = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** One value in words. The key says if it is money. */
export function words(value: unknown, key = ""): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return /^\d{4}-\d\d-\d\d$/u.test(value) ? day.format(new Date(value)) : value;
  if (typeof value === "number") return `${key.endsWith("Eur") ? "€" : ""}${number.format(value)}`;
  if (Array.isArray(value)) return value.some(each => typeof each === "object") ? `${value.length}` : value.map(each => words(each)).join(", ");
  if (isThing(value)) return Object.entries(value).map(([key, each]) => key === "until" ? `until ${words(each)}` : words(each, key)).filter(Boolean).join(", ");
  return value ? "Yes" : "No";
}

const counted = (count: number, things: string) => `${count} ${count !== 1 ? things : things === "people" ? "person" : things.replace(/s$/u, "")}`;

/** The shortest thing to say about what a step gave: "4 models", or its values. */
export function short(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} found`;
  if (!isThing(value)) return words(value);
  const { today: _, ...rest } = value;
  if ("from" in rest && "through" in rest) return `${words(rest.from)} to ${words(rest.through)}`;
  return Object.entries(rest).slice(0, 3).map(([key, each]) => Array.isArray(each) ? counted(each.length, label(key).toLowerCase()) : words(each, key)).filter(Boolean).join(", ");
}

/** What a step got or gave, for a person to read: lists of things are tables, longer texts are Markdown, and the rest are lines. */
export function Value({ value }: { value: unknown }) {
  if (Array.isArray(value)) return value.length > 0 && value.every(isThing) ? <Table rows={value} /> : <p className="text-sm">{words(value) || "None"}</p>;
  if (isText(value)) return <Markdown className="text-sm md:text-sm">{value}</Markdown>;
  if (!isThing(value)) return <p className="text-sm break-words whitespace-pre-wrap">{words(value) || "Nothing"}</p>;
  const entries = Object.entries(value);
  if (!entries.length) return <p className="text-sm text-muted-foreground">Nothing</p>;
  // A text that is all there is needs no name.
  if (entries.length === 1 && isText(entries[0]![1])) return <Value value={entries[0]![1]} />;
  const lines = entries.filter(([, each]) => !isText(each) && !isThing(each) && !(Array.isArray(each) && each.some(isThing)));
  const parts = entries.filter(entry => !lines.includes(entry));
  return <div className="grid min-w-0 gap-4">
    {lines.length > 0 && <dl className="grid gap-1.5 text-sm">
      {lines.map(([key, each]) => <div key={key} className="flex items-baseline gap-4">
        <dt className="w-28 shrink-0 text-muted-foreground">{label(key)}</dt><dd className="min-w-0 break-words whitespace-pre-wrap tabular-nums">{words(each, key) || "None"}</dd>
      </div>)}
    </dl>}
    {parts.map(([key, each]) => <section key={key} className="grid min-w-0 gap-2"><h4 className="text-sm text-muted-foreground">{label(key)}</h4><Value value={each} /></section>)}
  </div>;
}

const few = 6;

function Table({ rows }: { rows: Record<string, unknown>[] }) {
  const [all, setAll] = useState(false);
  const isNumber = (key: string) => rows.every(row => row[key] === undefined || typeof row[key] === "number");
  const side = (key: string) => isNumber(key) ? "text-right" : "";
  // The names first, then the numbers.
  const keys = [...new Set(rows.flatMap(row => Object.keys(row)))].sort((a, b) => Number(isNumber(a)) - Number(isNumber(b)));
  return <div className="min-w-0 overflow-hidden rounded-lg border">
    <div className="overflow-x-auto"><table className="w-full text-sm">
      <thead className="bg-muted/50 text-left text-muted-foreground"><tr>{keys.map(key => <th key={key} className={`px-3 py-2 font-normal whitespace-nowrap ${side(key)}`}>{label(key)}</th>)}</tr></thead>
      <tbody className="divide-y">{(all ? rows : rows.slice(0, few)).map((row, at) => <tr key={at}>
        {keys.map(key => <td key={key} className={`max-w-80 truncate px-3 py-2 tabular-nums ${side(key)}`}>{words(row[key], key)}</td>)}
      </tr>)}</tbody>
    </table></div>
    {rows.length > few && <button type="button" className="w-full border-t px-3 py-2 text-left text-sm text-muted-foreground outline-none hover:bg-muted/50 focus-visible:bg-muted" onClick={() => setAll(!all)}>{all ? "Show less" : `Show all ${rows.length}`}</button>}
  </div>;
}
