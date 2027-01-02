import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { HarnessNetworkPolicy } from "@little-stack/harness";
import { Bash } from "just-bash";
import type { Who } from "../agents/assistant/who.ts";

// A program of its own, for the functions in `functions.ts`. It has nothing of the app's database, keys or files, and
// inside it each function has a small computer of its own. It runs one at a time, and the app can end it when one hangs.

export type Order = {
  code: string; input: unknown; last: unknown; network: HarnessNetworkPolicy; seconds: number;
  /** Its schedule runs it, and no page. */
  scheduled: boolean;
  /** Whom it runs for, when it runs for each person apart. */
  viewer?: Who;
  /** The file with the function's own database, and whether it can only read there. */
  store?: string;
  readOnly?: boolean;
  /** Runs its `save` in place of the function, and keeps what that writes, or only tries it. */
  save?: "keep" | "try";
};
export type Report = { answer: unknown } | { error: string } | { read: number; source: string; query: unknown };
export type Found = { read: number; value?: unknown; error?: string };

/** Around the function: what it gets, and where its answer goes. A \`save\` gets neither the company's data nor the network: whoever made the page could else have it write down what others read. */
const main = `import * as written from "./function.ts";
const { input, last, scheduled, save, viewer = new Proxy({}, { get() { throw new Error("To go by \`viewer\`, set perPerson. Then it runs for each person apart."); } }) } = await tools.begin({});
const data = new Proxy({}, { get: (_, source) => async (query = {}) => tools.read({ source, query }) });
const db = { query: async (sql, values = []) => tools.query({ sql, values }) };
if (save) await tools.end(await (async () => written.save({ input, viewer, db }))().then((answer = null) => ({ answer }), (error) => ({ error: error?.message ?? String(error) })));
else if (!written.default) throw new Error("The file has no default export.");
else await tools.end({ answer: await written.default({ input, last, scheduled, viewer, data, db }) });`;

/** In bytes. A database that is full takes nothing new until something is deleted. */
const largest = 1024 ** 3;
/** In characters. More than this doesn't fit into a function at once. */
const longest = 8_000_000;
/** In characters. An answer is kept, and every page that is open gets it. */
const longestAnswer = 1_000_000;

function openStore(file: string, readOnly: boolean) {
  const store = new DatabaseSync(file, { timeout: 5000, readOnly });
  if (readOnly) return store;
  store.exec("PRAGMA journal_mode = WAL");
  const { page_size: size } = store.prepare("PRAGMA page_size").get() as { page_size: number };
  store.exec(`PRAGMA max_page_count = ${Math.floor(largest / size)}`);
  return store;
}

/** What a statement can begin with. The rest of SQL can open other files, as ATTACH and VACUUM INTO do. */
const allowed = /^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)*(?:select|with|values|insert|replace|update|delete|create|alter|drop)\b/iu;

function ask(store: DatabaseSync, { sql, values }: { sql: string; values: unknown[] | Record<string, unknown> }) {
  if (!allowed.test(sql)) throw new Error("A statement begins with SELECT, WITH, INSERT, UPDATE, DELETE, CREATE, ALTER or DROP.");
  const statement = store.prepare(sql);
  // SQLite takes the first statement and says nothing of the others.
  if (/[^\s;]/u.test(sql.slice(statement.sourceSQL.length).replace(/--[^\n]*|\/\*[\s\S]*?\*\//gu, ""))) throw new Error("Give db.query one statement at a time.");
  const rows: string[] = [];
  let length = 0;
  const given = Array.isArray(values) ? values.map(asValue) : [Object.fromEntries(Object.entries(values).map(([name, value]) => [name, asValue(value)]))];
  for (const row of statement.iterate(...given as SQLInputValue[])) {
    rows.push(JSON.stringify(row));
    if ((length += rows.at(-1)!.length) > longest) throw new Error(`This gives more than ${rows.length} rows, too many to read at once. Let the query group or limit them.`);
  }
  return `[${rows.join(",")}]`;
}

/** SQLite knows text, numbers and null. A whole number stays one, so `at / ?` gives whole numbers too. */
const asValue = (value: unknown): SQLInputValue => typeof value === "boolean" || Number.isSafeInteger(value) ? BigInt(value as number)
  : value !== null && typeof value === "object" ? JSON.stringify(value) : value as SQLInputValue ?? null;

const report = (message: Report) => void process.send!(message);
const reads = new Map<number, (found: Found) => void>();
let count = 0;

async function run({ code, input, last, scheduled, viewer, network, seconds, store: file, readOnly = false, save }: Order) {
  let done: { answer?: unknown; error?: string } | undefined;
  const store = file && openStore(file, readOnly);
  // All that a `save` writes is kept together or not at all, and nobody else writes between what it reads and what it writes.
  if (store && save) store.exec("BEGIN IMMEDIATE");
  /** Why SQLite took everything back by itself, such as because the disk is full. What is written after that would stay alone. */
  let lost: string | undefined;
  const shell = new Bash({
    files: { "/function.ts": code, "/main.ts": main }, ...!save && { network }, executionLimits: { maxJsTimeoutMs: seconds * 1000 },
    javascript: { invokeTool: async (tool, json) => {
      const given = json ? JSON.parse(json) : {};
      if (tool === "begin") return JSON.stringify({ input, last, scheduled, viewer, save });
      if (tool === "query") {
        if (!store) throw new Error("This function has no database. Give it a `store`.");
        if (lost !== undefined) throw new Error(lost);
        try { return ask(store, given); } catch (error) {
          if (save && !store.isTransaction) lost = `Nothing was saved: ${(error as Error).message}`;
          throw readOnly && /readonly database/u.test(String(error)) ? new Error("For somebody else who looks, it can only read its database. Write by its schedule, or in a `save`.") : error;
        }
      }
      if (tool === "end") {
        const { length } = JSON.stringify(given.answer ?? null);
        done = lost !== undefined ? { error: lost } : length > longestAnswer ? { error: `Its answer has ${length} characters, and ${longestAnswer} is the most. Return less.` } : given;
        return "null";
      }
      const read = ++count;
      const found = await new Promise<Found>(resolve => { reads.set(read, resolve); report({ read, ...given }); });
      reads.delete(read);
      if (found.error) throw new Error(found.error);
      return JSON.stringify(found.value);
    } },
  });
  const { stderr } = await shell.exec("js-exec -m /main.ts").finally(() => {
    if (!store) return;
    // Closing it takes back what is not committed.
    try { if (save === "keep" && done && done.error === undefined) store.exec("COMMIT"); } finally { store.close(); }
  });
  report(done?.error !== undefined ? { error: done.error } : done ? { answer: done.answer } : { error: stderr.replace(/at \w+ \(just-bash:[^)]*\): /u, "").trim() || "It gave no answer." });
}

process.on("message", (message: Order | Found) => {
  if ("read" in message) reads.get(message.read)?.(message);
  else run(message).catch(error => report({ error: String(error) }));
});
process.on("disconnect", () => process.exit());
