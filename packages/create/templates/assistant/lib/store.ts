import { createHash } from "node:crypto";

// What both kinds of database behind the pages have in common: a SQLite file, in `sqlite-store.ts`, and one in a Postgres of
// your own, in `postgres-store.ts`. `function-runner.ts` opens them, in a program of its own.

import { filesIn } from "./page-file-refs.ts";

export type Values = unknown[] | Record<string, unknown>;
export type Row = Record<string, unknown>;
/** Who changes something, for the history. A schedule has no person. */
export type By = { person?: string; name?: string; through: string };
export type Table = { name: string; columns: { name: string; type: string; key: boolean }[]; rows: number };
/** What one table gains and loses. `first` are the first rows of it. */
export type Changed = { table: string; change: "added" | "changed" | "removed" | "shaped"; count: number; first: { before?: Row; after?: Row; sql?: string }[] };
export type Past = { id: number; at: number; name: string | null; through: string; changes: Changed[] };
/** The rows of an Excel sheet, under the names of its columns. */
export type Sheet = { columns: string[]; rows: (string | number | boolean | null)[][] };

/** In characters. More than this doesn't fit into a function at once. */
export const longest = 8_000_000;
/** Rows of each kind that the history and a question before a change show. */
export const few = 5;

const gap = String.raw`(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*`;
/** What a statement can begin with. The rest of SQL can open other files, as ATTACH and VACUUM INTO do. */
export const allowed = new RegExp(`^${gap}(?:select|with|values|insert|replace|update|delete|create|alter|drop)\\b`, "iu");
export const asks = new RegExp(`^${gap}(?:select|with|values)\\b`, "iu");
export const shapes = new RegExp(`^${gap}(?:create|alter|drop)\\b`, "iu");
export const dropsTable = new RegExp(`^${gap}drop${gap}table\\b`, "iu");
export const writes = new RegExp(`^${gap}(?:insert|replace|update|delete|create|alter|drop|with\\b[\\s\\S]*\\b(?:insert\\s+(?:into|or)|replace\\s+into|update\\b[\\s\\S]+\\bset|delete\\s+from))\\b`, "iu");

export const own = /app_history/iu;
export const named = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const quoted = (text: string) => `'${text.replaceAll("'", "''")}'`;

/** What a text from a model or a person is looked for with. */
export const wordsOf = (search: string) => search.trim().split(/\s+/u).filter(Boolean).slice(0, 8).map(word => `%${word.replace(/[\\%_]/gu, "\\$&")}%`);

export const refusals = {
  other: "A statement begins with SELECT, WITH, INSERT, UPDATE, DELETE, CREATE, ALTER or DROP.",
  own: "The app keeps app_history by itself, and nobody can write in it. ask_database can read it.",
  asks: "This only reads. Ask with SELECT or WITH.",
  tooMany: (rows: number) => `This gives more than ${rows} rows, too many to read at once. Let the query group or limit them.`,
  // Somebody else can have changed something since the person was asked.
  meanwhile: "This database or the document changed meanwhile, so this would do something else now. Ask again.",
  readOnly: "It can only read this database: somebody else looks, or the person it was written for may only read it. Write by its schedule, or in a `save`.",
};

/** What `function-runner.ts` does with a database, whichever kind it is. */
export type Store = {
  /** Something may be different in it now. */
  readonly wrote?: boolean;
  /** One statement of the assistant. Gives its rows as JSON. */
  query(sql: string, values?: Values): string | Promise<string>;
  /** From here on nobody else writes, until `commit` or `close`. */
  begin(): void | Promise<void>;
  commit(): void | Promise<void>;
  /** Takes back what is not committed. */
  close(): void | Promise<void>;
  tables(): Table[] | Promise<Table[]>;
  rows(asked: { table: string; search?: string; from?: number; most: number }): Answered<{ columns: string[]; rows: Row[]; count: number }>;
  ask(sql: string, most: { most: number; characters: number }): Answered<{ rows: Row[]; more?: boolean }>;
  whole(sql?: string): Answered<Whole[]>;
  change(order: { statements: string[]; excel?: Sheet; keep: boolean; expects?: string }): Answered<{ changes: Changed[]; counts: string; same: string }>;
  history(asked: { search?: string; before?: number; most: number }): Answered<{ past: Past[]; more: boolean }>;
  /** The ids of all the files that a row names now. The history doesn't count. */
  files(): Answered<string[]>;
};
type Answered<Value> = Value | Promise<Value>;
/** Every row of a question or a table, for an Excel file. */
export type Whole = { name: string; columns: string[]; rows: () => Iterable<unknown[]> | AsyncIterable<unknown[]> };
export type Options = {
  readOnly?: boolean;
  by?: By;
  /** Keeps a history from now on. One that has a history goes on with it in any case. */
  remembers?: boolean;
};

export const countsOf = (changes: Changed[]) => changes.map(({ table, change, count }) => `${table} ${change} ${count}`).join(", ");

/** Two runs of the same change did the same when this agrees: to the same rows, as they were, and with the same sheet. New rows are only counted, because their numbers and times differ each time. */
export const sameOf = (excel: Sheet | undefined) => createHash("sha256").update(JSON.stringify(excel ?? null));
/** What goes into it, one row after the other. */
export const touched = (one: string) => `SELECT in_table, change, CASE change WHEN 'added' THEN NULL ELSE CAST(coalesce(before, after) AS text) END AS was FROM app_history_rows WHERE entry = ${one} ORDER BY 1, 2, 3`;

/** A row to look at. A long text in it is cut, and a list of files is whole. */
export const short = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([name, value]) => [name,
  value instanceof Uint8Array ? `${value.length} bytes` : typeof value === "string" && value.length > 300 && !filesIn(value).length ? `${value.slice(0, 300)}…` : value]));
