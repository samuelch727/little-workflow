import { createReadStream, createWriteStream, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { backup, DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import { fileIds } from "./page-file-refs.ts";
import { allowed, asks, countsOf, dropsTable, few, longest, named, own, quoted, refusals, sameOf, shapes, short, touched, wordsOf, writes, type By, type Changed, type Options, type Past, type Row, type Sheet, type Store, type Table, type Values, type Whole } from "./store.ts";

// A database of the pages, as `function-runner.ts` opens it: one SQLite file, with the tables that the assistant made.
// Beside them the app keeps its own history of what people save, in two tables that nobody else can write in.

/** In bytes. A database that is full takes nothing new until something is deleted. */
const largest = 1024 ** 3;

const historyTables = `CREATE TABLE IF NOT EXISTS app_history (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, person TEXT, name TEXT, through TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS app_history_rows (id INTEGER PRIMARY KEY, entry INTEGER NOT NULL, in_table TEXT NOT NULL, change TEXT NOT NULL, before TEXT, after TEXT);
  CREATE INDEX IF NOT EXISTS app_history_entry ON app_history_rows (entry)`;
/** Gives the number of a new entry in the history. */
const beginEntry = (db: DatabaseSync, { person, name, through }: By) =>
  Number(db.prepare("INSERT INTO app_history (at, person, name, through) VALUES (?, ?, ?, ?)").run(Date.now(), person ?? null, name ?? null, through).lastInsertRowid);
/** A table that was made, changed or dropped, or what else there is to say. */
const noteShaped = (db: DatabaseSync, entry: number, table: string, what: string) => void db.prepare("INSERT INTO app_history_rows (entry, in_table, change, after) VALUES (?, ?, 'shaped', ?)").run(entry, table, what);

export class SqliteStore implements Store {
  #db: DatabaseSync;
  #readOnly: boolean;
  #by?: By;
  /** What is changed now, in the history. It begins with the first change. */
  #entry?: number;
  /** Everything is kept together, or nothing of it. */
  #together = false;
  /** Why SQLite took everything back by itself, such as because the disk is full. What is written after that would stay alone. */
  #lost?: string;
  #watched = 0;

  constructor(file: string, { readOnly = false, by, remembers = false }: Options = {}) {
    this.#db = new DatabaseSync(file, { timeout: 5000, readOnly });
    this.#readOnly = readOnly;
    if (readOnly) return;
    this.#db.exec("PRAGMA journal_mode = WAL");
    const { page_size: size } = this.#get("PRAGMA page_size") as { page_size: number };
    this.#db.exec(`PRAGMA max_page_count = ${Math.floor(largest / size)}`);
    if (!by || !remembers && !this.#remembers) return;
    this.#by = by;
    // So the history also has a row that an INSERT OR REPLACE takes away.
    this.#db.exec("PRAGMA recursive_triggers = ON");
  }

  #get = (sql: string, ...values: SQLInputValue[]) => this.#all(sql, ...values)[0];
  #all(sql: string, ...values: SQLInputValue[]) {
    const statement = this.#db.prepare(sql);
    statement.setReadBigInts(true);
    return statement.all(...values).map(rowOf);
  }
  get #remembers() { return this.#get("SELECT 1 FROM sqlite_master WHERE name = 'app_history'") !== undefined; }

  /** One statement of the assistant. Gives its rows as JSON. */
  query(sql: string, values: Values = []) {
    if (!allowed.test(sql)) throw new Error(refusals.other);
    if (!this.#readOnly && own.test(sql)) throw new Error(refusals.own);
    if (this.#lost !== undefined) throw new Error(this.#lost);
    try { return this.#do(sql, values); } catch (error) {
      if (this.#together && !this.#db.isTransaction) this.#lost = `Nothing was saved: ${(error as Error).message}`;
      throw error;
    }
  }

  #do(sql: string, values: Values) {
    if (!this.#by || !writes.test(sql)) return this.#run(sql, values);
    if (shapes.test(sql)) return this.#shape(sql, values);
    this.#remember();
    return this.#run(sql, values);
  }

  #run(sql: string, values: Values) {
    const rows: string[] = [];
    let length = 0;
    for (const row of this.#each(sql, values)) {
      rows.push(JSON.stringify(row));
      if ((length += rows.at(-1)!.length) > longest) throw new Error(refusals.tooMany(rows.length));
    }
    return `[${rows.join(",")}]`;
  }

  *#each(sql: string, values: Values) {
    const statement = this.#prepare(sql);
    const given = Array.isArray(values) ? values.map(asValue) : [Object.fromEntries(Object.entries(values).map(([name, value]) => [name, asValue(value)]))];
    for (const row of statement.iterate(...given as SQLInputValue[])) yield rowOf(row);
  }

  #prepare(sql: string) {
    const statement = this.#db.prepare(sql);
    statement.setReadBigInts(true);
    // SQLite takes the first statement and says nothing of the others.
    if (/[^\s;]/u.test(sql.slice(statement.sourceSQL.length).replace(/--[^\n]*|\/\*[\s\S]*?\*\//gu, ""))) throw new Error("Give one statement at a time.");
    return statement;
  }

  /** Everything until `commit` is kept together or not at all. Without this, each statement counts at once. */
  begin() {
    this.#db.exec("BEGIN IMMEDIATE");
    this.#together = true;
  }
  commit() {
    if (this.#lost !== undefined) throw new Error(this.#lost);
    this.#tidy();
    if (this.#db.isTransaction) this.#db.exec("COMMIT");
  }
  /** Takes back what is not committed. */
  close() {
    try { if (!this.#db.isTransaction && this.#lost === undefined) this.#tidy(); } finally { this.#db.close(); }
  }

  // The history. Triggers write it, in the same transaction as the change itself. They last as long as this program has
  // the file open. Nothing that the assistant writes can name these tables, so nobody writes in them or takes one away.

  #remember() {
    if (this.#entry !== undefined) return;
    this.#db.exec(historyTables);
    this.#entry = beginEntry(this.#db, this.#by!);
    this.#watch();
  }

  /** Writes down each row that is added, changed or removed from here on. */
  #watch() {
    const text = (value: string) => `CASE typeof(${value}) WHEN 'blob' THEN length(${value}) || ' bytes' ELSE ${value} END`;
    const note = (table: string, change: string, before: string, after: string) =>
      `INSERT INTO app_history_rows (entry, in_table, change, before, after) VALUES (${this.#entry}, ${quoted(table)}, '${change}', ${before}, ${after}); END`;
    for (const { name } of this.#tables()) {
      const columns = this.#columnsOf(name);
      const whole = (row: "OLD" | "NEW") => `(SELECT json_group_object(column1, column2) FROM (VALUES ${columns.map(each => `(${quoted(each)}, ${text(`${row}.${named(each)}`)})`).join(", ")}))`;
      const other = `(SELECT json_group_object(column1, column3) FROM (VALUES ${columns.map(each => `(${quoted(each)}, ${text(`OLD.${named(each)}`)}, ${text(`NEW.${named(each)}`)})`).join(", ")}) WHERE column2 IS NOT column3)`;
      const trigger = (when: string) => `CREATE TEMP TRIGGER app_history_${++this.#watched} AFTER ${when} ON main.${named(name)}`;
      this.#db.exec(`${trigger("INSERT")} BEGIN ${note(name, "added", "NULL", whole("NEW"))}`);
      this.#db.exec(`${trigger("DELETE")} BEGIN ${note(name, "removed", whole("OLD"), "NULL")}`);
      this.#db.exec(`${trigger("UPDATE")} WHEN ${columns.map(each => `OLD.${named(each)} IS NOT NEW.${named(each)}`).join(" OR ")} BEGIN ${note(name, "changed", whole("OLD"), other)}`);
    }
  }

  /** A statement that makes, changes or drops a table. The history has its words, and the triggers follow the new columns. */
  #shape(sql: string, values: Values) {
    // With a table can go the rows of others that point at it. So these triggers stay, and its own go with it.
    const drops = dropsTable.test(sql);
    if (drops) this.#remember();
    const before = this.#entry, version = () => this.#get("PRAGMA schema_version")!.schema_version, was = version();
    this.#db.exec("SAVEPOINT shape");
    try {
      if (!drops) for (const { name } of this.#all("SELECT name FROM sqlite_temp_master WHERE type = 'trigger' AND name LIKE 'app_history%'")) this.#db.exec(`DROP TRIGGER temp.${name}`);
      const rows = this.#run(sql, values);
      // CREATE TABLE IF NOT EXISTS mostly does nothing.
      if (version() !== was) {
        this.#remember();
        const [, table = ""] = /\b(?:table|on)\s+(?:if\s+(?:not\s+)?exists\s+)?["'`[]?([^\s"'`\](;]+)/iu.exec(sql) ?? [];
        noteShaped(this.#db, this.#entry!, table, sql.trim());
      }
      if (before !== undefined && !drops) this.#watch();
      this.#db.exec("RELEASE shape");
      return rows;
    } catch (error) {
      this.#entry = before;
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK TO shape; RELEASE shape");
      throw error;
    }
  }

  /** What changed nothing is no history. */
  #tidy() {
    if (this.#entry === undefined) return;
    this.#db.prepare("DELETE FROM app_history WHERE id = ? AND NOT EXISTS (SELECT 1 FROM app_history_rows WHERE entry = ?)").run(this.#entry, this.#entry);
    this.#entry = undefined;
  }

  // What the app and the assistant ask about the whole database.

  /** In the order in which they were made. The parts of a search index are not among them. */
  #tables = () => this.#all(`SELECT made.name, list.wr FROM sqlite_master AS made JOIN pragma_table_list AS list ON list.name = made.name AND list.schema = 'main' AND list.type = 'table'
    WHERE made.type = 'table' AND made.name NOT LIKE 'sqlite_%' AND made.name NOT LIKE 'app_history%' ORDER BY made.rowid`) as { name: string; wr: number }[];
  #columnsOf = (table: string) => this.#all("SELECT name FROM pragma_table_info(?)", table).map(({ name }) => name as string);

  tables(): Table[] {
    return this.#tables().map(({ name }) => ({
      name, rows: this.#get(`SELECT count(*) AS count FROM ${named(name)}`)!.count as number,
      columns: this.#all("SELECT name, type, pk FROM pragma_table_info(?)", name).map(({ name, type, pk }) => ({ name: name as string, type: String(type).toLowerCase(), key: pk !== 0 })),
    }));
  }

  /** The rows of a table, what was added last first. Each word of `search` is somewhere in a row. */
  rows({ table, search = "", from = 0, most }: { table: string; search?: string; from?: number; most: number }) {
    const known = this.#tables().find(({ name }) => name === table);
    if (!known) throw new Error(`There is no table "${table}".`);
    const columns = this.#columnsOf(table), { where, values } = having(search, columns.map(named));
    const rows = this.#all(`SELECT * FROM ${named(table)}${where}${known.wr ? "" : " ORDER BY rowid DESC"} LIMIT ? OFFSET ?`, ...values, most, from);
    return { columns, rows: rows.map(short), count: this.#get(`SELECT count(*) AS count FROM ${named(table)}${where}`, ...values)!.count as number };
  }

  /** A question of the assistant, as far as it can read the answer. */
  ask(sql: string, { most, characters }: { most: number; characters: number }) {
    if (!asks.test(sql)) throw new Error(refusals.asks);
    const rows: Row[] = [];
    let length = 0;
    for (const row of this.#each(sql, [])) {
      if (rows.length === most || length > characters) return { rows, more: true };
      rows.push(short(row));
      length += JSON.stringify(rows.at(-1)).length;
    }
    return { rows };
  }

  /** Every row of a question, or of each table, for an Excel file. */
  whole(sql?: string): Whole[] {
    const all = (sql: string, name: string) => {
      const statement = this.#prepare(sql), columns = statement.columns().map(({ name }) => name!);
      statement.setReturnArrays(true);
      return { name, columns, rows: function* () { for (const row of statement.iterate() as unknown as Iterable<unknown[]>) yield row.map(fromValue); } };
    };
    if (sql === undefined) return [
      ...this.#tables().map(({ name }) => all(`SELECT * FROM ${named(name)}`, name)),
      ...this.#remembers || !this.#tables().length ? [all(this.#remembers ? `SELECT at, name AS who, through, in_table AS "table", change, before, after FROM app_history_rows JOIN app_history ON app_history.id = entry ORDER BY app_history_rows.id DESC` : "SELECT 'Nothing is in it yet.' AS empty", "History")] : [],
    ];
    if (!asks.test(sql)) throw new Error(refusals.asks);
    return [all(sql, "Rows")];
  }

  /** Runs statements together, and says what they changed. Without `keep` all of it is taken back. The rows of an Excel sheet are in the table `excel`. */
  change({ statements, excel, keep, expects }: { statements: string[]; excel?: Sheet; keep: boolean; expects?: string }) {
    this.begin();
    if (excel) {
      this.#db.exec(`CREATE TEMP TABLE excel (${excel.columns.map(named).join(", ")})`);
      const add = this.#db.prepare(`INSERT INTO temp.excel VALUES (${excel.columns.map(() => "?").join(", ")})`);
      for (const row of excel.rows) add.run(...row.map(asValue));
    }
    for (const sql of statements) this.query(sql);
    const changes = this.#entry === undefined ? [] : this.#changesOf(this.#entry), print = sameOf(excel);
    if (this.#entry !== undefined) for (const row of this.#db.prepare(touched("?")).iterate(this.#entry)) print.update(JSON.stringify(row));
    const same = print.digest("hex");
    if (expects !== undefined && same !== expects) throw new Error(refusals.meanwhile);
    if (keep) this.commit();
    return { changes, counts: countsOf(changes), same };
  }

  #changesOf(entry: number, search = ""): Changed[] {
    const { where, values } = having(search, ["before", "after"]);
    const counts = this.#all(`SELECT in_table AS "table", change, count(*) AS count, min(id) AS first FROM app_history_rows WHERE entry = ? GROUP BY 1, 2 ORDER BY first`, entry) as { table: string; change: Changed["change"]; count: number }[];
    return counts.map(({ table, change, count }) => {
      const first = (where: string, ...values: string[]) => this.#all(`SELECT before, after FROM app_history_rows WHERE entry = ? AND in_table = ? AND change = ?${where} ORDER BY id LIMIT ${few}`, entry, table, change, ...values) as { before: string | null; after: string | null }[];
      const matching = search ? first(where.replace("WHERE", "AND"), ...values) : [];
      return {
        table, change, count, first: (matching.length ? matching : first("")).map(({ before, after }) => change === "shaped" ? { sql: after! }
          : { ...before !== null && { before: short(JSON.parse(before)) }, ...after !== null && { after: short(JSON.parse(after)) } }),
      };
    });
  }

  /** Who changed what, the last change first. Each word of `search` is in a row that changed, or in the name of who did it. */
  history({ search = "", before = Number.MAX_SAFE_INTEGER, most }: { search?: string; before?: number; most: number }): { past: Past[]; more: boolean } {
    if (!this.#remembers) return { past: [], more: false };
    const { where, values } = having(search, ["before", "after", "name", "through"]);
    const found = this.#all(`SELECT id, at, name, through FROM app_history AS each WHERE id < ? AND EXISTS (SELECT 1 FROM app_history_rows AS "row" WHERE entry = each.id${where.replace("WHERE", "AND")}) ORDER BY id DESC LIMIT ?`, before, ...values, most + 1) as Omit<Past, "changes">[];
    return { past: found.slice(0, most).map(each => ({ ...each, changes: this.#changesOf(each.id, search) })), more: found.length > most };
  }

  files() {
    const ids = new Set<string>();
    for (const { name } of this.#tables()) {
      const columns = this.#columnsOf(name).map(named), isBlob = (column: string) => `typeof(${column}) = 'blob'`;
      const rows = this.#db.prepare(`SELECT ${columns.map(column => `iif(${isBlob(column)} OR instr(${column}, 'file_'), ${column}, NULL)`).join(", ")} FROM ${named(name)} WHERE ${columns.map(column => `${isBlob(column)} OR instr(${column}, 'file_')`).join(" OR ")}`).iterate() as Iterable<Record<string, unknown>>;
      // In the JSONB of SQLite any byte can stand around an id.
      for (const row of rows) for (const cell of Object.values(row)) for (const id of cell instanceof Uint8Array ? Buffer.from(cell).toString("latin1").match(/file_[0-9a-f]{32}/gu) ?? [] : fileIds(String(cell))) ids.add(id);
    }
    return [...ids];
  }

  /** Packs all of it into a file. */
  async copy(to: string) {
    mkdirSync(dirname(to), { recursive: true });
    const plain = `${to}.plain`, packed = `${to}.part`;
    try {
      await backup(this.#db, plain);
      await pipeline(createReadStream(plain), createGzip(), createWriteStream(packed));
      renameSync(packed, to);
    } finally { drop(plain); drop(packed); }
  }

  /** Puts what a copy has in the place of what is here. The history stays, and says so. */
  async goBack(file: string, copy: string, at: string) {
    const plain = `${file}.back`;
    try {
      await pipeline(createReadStream(copy), createGunzip(), createWriteStream(plain));
      const then = new DatabaseSync(plain);
      try {
        then.exec(`DROP TABLE IF EXISTS app_history_rows; DROP TABLE IF EXISTS app_history; ${historyTables}`);
        then.prepare("ATTACH ? AS now").run(file);
        if (this.#remembers) then.exec("INSERT INTO main.app_history SELECT * FROM now.app_history; INSERT INTO main.app_history_rows SELECT * FROM now.app_history_rows");
        then.exec("DETACH now");
        noteShaped(then, beginEntry(then, this.#by!), "", at);
        // While somebody saves, this waits and tries again.
        for (let tries = 0; ; tries++) try { await backup(then, file); break; } catch (error) { if (tries === 20) throw error; await new Promise(resolve => setTimeout(resolve, 250)); }
      } finally { then.close(); }
    } finally { drop(plain); }
  }
}

/** Each word is in one of these columns. */
function having(search: string, columns: string[]) {
  const words = wordsOf(search);
  return { where: words.length && columns.length ? ` WHERE ${words.map(() => `(${columns.map(column => `ifnull(${column}, '') LIKE ? ESCAPE '\\'`).join(" OR ")})`).join(" AND ")}` : "", values: columns.length ? words.flatMap(word => columns.map(() => word)) : [] };
}

/** SQLite knows text, numbers and null. A whole number stays one, so `at / ?` gives whole numbers too. */
const asValue = (value: unknown): SQLInputValue => typeof value === "boolean" || Number.isSafeInteger(value) ? BigInt(value as number)
  : value !== null && typeof value === "object" ? JSON.stringify(value) : value as SQLInputValue ?? null;

/** A whole number that is too large for JavaScript, such as a long barcode, becomes a text. It does so in a Postgres too. */
const fromValue = (value: unknown) => typeof value !== "bigint" ? value : Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
function rowOf(row: Row): Row {
  for (const name in row) if (typeof row[name] === "bigint") row[name] = fromValue(row[name]);
  return row;
}

const drop = (file: string) => ["", "-wal", "-shm", "-journal"].forEach(end => rmSync(file + end, { force: true }));
