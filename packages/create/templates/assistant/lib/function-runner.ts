import type { HarnessNetworkPolicy } from "@little-stack/harness";
import { Bash } from "just-bash";
import type { Who } from "../agents/assistant/who.ts";
import { PostgresStore, type PostgresPlace } from "./postgres-store.ts";
import { SqliteStore } from "./sqlite-store.ts";
import { refusals, type By, type Options, type Sheet, type Store } from "./store.ts";
import { writeTables } from "./table-file.ts";

// A program of its own, for the functions in `functions.ts` and for what people ask of their databases. It has nothing of
// the app's database, keys or files, and inside it each function has a small computer of its own. It does one thing at a
// time, and the app can end it when one hangs.

/** Where a database is: in a file, or in a Postgres. */
export type Place = string | PostgresPlace;
export type Order = {
  code: string; input: unknown; last: unknown; network: HarnessNetworkPolicy; seconds: number;
  /** Its schedule runs it, and no page. */
  scheduled: boolean;
  /** Whom it runs for, when it runs for each person apart. */
  viewer?: Who;
  /** The function's database, and whether it can only read there. */
  store?: Place;
  readOnly?: boolean;
  /** Who changes something there, and whether its history begins now. */
  by?: By;
  remembers?: boolean;
  /** Runs its `save` in place of the function, and keeps what that writes, or only tries it. */
  save?: "keep" | "try";
  /** What came in from outside goes to its `receive`, and not to its `save`. This is when it came. */
  arrived?: number;
};
/** What people and their assistants do with a whole database. */
export type Work =
  | { does: "tables" }
  | { does: "rows"; table: string; search?: string; from?: number; most: number }
  | { does: "ask"; sql: string; most: number; characters: number }
  /** Writes an Excel file: the answer to a question, or every table. */
  | { does: "excel"; sql?: string; to: string }
  | { does: "change"; statements: string[]; excel?: Sheet; keep: boolean; expects?: string; by: By }
  | { does: "history"; search?: string; before?: number; most: number }
  | { does: "files" }
  | { does: "copy"; to: string }
  | { does: "go back"; copy: string; at: string; by: By };
export type Report = { answer: unknown; endless?: string[]; wrote?: boolean } | { error: string } | { read: number; source: string; query: unknown };
export type Found = { read: number; value?: unknown; error?: string };

/** Around the function: what it gets, and where its answer goes. A \`save\` gets neither the company's data nor the network: whoever made the page could else have it write down what others read. */
const main = `import * as written from "./function.ts";
const { input, last, scheduled, save, arrived, viewer = new Proxy({}, { get() { throw new Error("To go by \`viewer\`, set perPerson. Then it runs for each person apart."); } }) } = await tools.begin({});
const data = new Proxy({}, { get: (_, source) => async (query = {}) => tools.read({ source, query }) });
const db = { query: async (sql, values = []) => tools.query({ sql, values }) };
if (save) await tools.end(await (async () => arrived ? written.receive({ input, at: arrived, viewer, db }) : written.save({ input, viewer, db }))().then((answer = null) => ({ answer }), (error) => ({ error: error?.message ?? String(error) })));
else if (!written.default) throw new Error("The file has no default export.");
else await tools.end({ answer: await written.default({ input, last, scheduled, viewer, data, db }) });`;

/** In rows. A page draws so many, and with a few times as many it doesn't open. */
const drawn = 300;
/** In characters. An answer is kept, and every page that is open gets it. */
const longestAnswer = 1_000_000;

/** Whether a query gives ever more rows as people enter more: it reads a table, adds nothing up, and has no limit or a high one. */
function isEndless(sql: string) {
  const [, limit] = /\blimit\s+([^\s;)]+)/iu.exec(sql) ?? [];
  return /^\s*(?:select|with)\b[\s\S]*\bfrom\s+(?!pragma_)/iu.test(sql) && !/\bgroup\s+by\b|\b(?:count|sum|total|avg|min|max)\s*\(/iu.test(sql) && (limit === undefined || Number(limit) > drawn);
}

const report = (message: Report) => void process.send!(message);
const reads = new Map<number, (found: Found) => void>();
let count = 0;

const open = (place: Place, options: Options, seconds: number): Store => typeof place === "string" ? new SqliteStore(place, options) : new PostgresStore(place, { ...options, seconds });

async function run({ code, input, last, scheduled, viewer, network, seconds, store: place, readOnly = false, by, remembers, save, arrived }: Order) {
  let done: { answer?: unknown; error?: string } | undefined;
  const endless = new Set<string>();
  const store = place ? open(place, { readOnly, by, remembers }, seconds) : undefined;
  const shell = new Bash({
    files: { "/function.ts": code, "/main.ts": main }, ...!save && { network }, executionLimits: { maxJsTimeoutMs: seconds * 1000 },
    javascript: { invokeTool: async (tool, json) => {
      const given = json ? JSON.parse(json) : {};
      if (tool === "begin") return JSON.stringify({ input, last, scheduled, viewer, save, arrived });
      if (tool === "query") {
        if (!store) throw new Error("This function has no database. Give it a `store`.");
        if (isEndless(given.sql)) endless.add(given.sql);
        try { return await store.query(given.sql, given.values); } catch (error) { throw readOnly && /readonly database/u.test(String(error)) ? new Error(refusals.readOnly) : error; }
      }
      if (tool === "end") {
        const { length } = JSON.stringify(given.answer ?? null);
        done = length > longestAnswer ? { error: `Its answer has ${length} characters, and ${longestAnswer} is the most. Return less.` } : given;
        return "null";
      }
      const read = ++count;
      const found = await new Promise<Found>(resolve => { reads.set(read, resolve); report({ read, ...given }); });
      reads.delete(read);
      if (found.error) throw new Error(found.error);
      return JSON.stringify(found.value);
    } },
  });
  let stderr = "";
  try {
    // Nobody else writes between what a `save` reads and what it writes.
    if (save) await store?.begin();
    ({ stderr } = await shell.exec("js-exec -m /main.ts"));
    if (save !== "try" && done && done.error === undefined) await store?.commit();
  } finally { await store?.close(); }
  report(done?.error !== undefined ? { error: done.error } : done ? { answer: done.answer, wrote: store?.wrote, ...endless.size && { endless: [...endless] } } : { error: stderr.replace(/at \w+ \(just-bash:[^)]*\): /u, "").trim() || "It gave no answer." });
}

async function work(place: Place, order: Work, seconds: number): Promise<Report> {
  const store = open(place, "by" in order ? { by: order.by, remembers: true } : { readOnly: true }, seconds);
  return { answer: await workIn(store, place, order).finally(() => store.close()), wrote: store.wrote };
}

async function workIn(store: Store, place: Place, order: Work) {
  switch (order.does) {
    case "tables": return await store.tables();
    case "rows": return await store.rows(order);
    case "ask": return await store.ask(order.sql, order);
    case "excel": {
      const sheets = await store.whole(order.sql);
      return { columns: sheets[0]!.columns, counts: await writeTables(order.to, sheets) };
    }
    case "change": return await store.change(order);
    case "history": return await store.history(order);
    case "files": return await store.files();
  }
  // A Postgres has copies of its own.
  if (!(store instanceof SqliteStore)) throw new Error("Only a database in a file has copies here.");
  return order.does === "copy" ? await store.copy(order.to) : await store.goBack(place as string, order.copy, order.at);
}

process.on("message", (message: Order | Found | { store: Place; work: Work; seconds: number }) => {
  if ("read" in message) reads.get(message.read)?.(message);
  else if ("work" in message) work(message.store, message.work, message.seconds).then(report, (error: Error) => report({ error: error.message }));
  else run(message).catch((error: Error) => report({ error: error.message }));
});
process.on("disconnect", () => process.exit());
