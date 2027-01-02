import postgres, { type ReservedSql, type Sql } from "postgres";
import { fileIds } from "./page-file-refs.ts";
import { allowed, asks, countsOf, few, longest, named, own, quoted, refusals, sameOf, shapes, short, touched, wordsOf, writes, type By, type Changed, type Options, type Past, type Row, type Sheet, type Store, type Table, type Values, type Whole } from "./store.ts";

// A database of the pages in a Postgres of your own, with a login of its own, which `postgres.ts` made. The login reads
// and writes the rows. It makes and changes tables only through the function `app_shape` there, and it can't write in the
// history, which the database keeps by itself.

/** The schema that everything is in. */
export const tablesIn = "pages";

/** Where a database is, and how to sign in there. */
export type PostgresPlace = {
  /** With the login of this database. */
  address: string;
  /** Says to `app_begin` that it is the app that asks. */
  key: string;
  /** Everything is taken back at the end. */
  tries?: boolean;
};

/** A number too large for JavaScript stays a text. */
const numberOf = (text: string) => { const number = Number(text); return Number.isInteger(number) && !Number.isSafeInteger(number) ? text : number; };
/** Postgres says 2027-01-01 13:16:04.5+08, and a page has moments as milliseconds since 1970. */
const momentOf = (text: string) => Date.parse(text.replace(" ", "T").replace(/([+-]\d\d)$/u, "$1:00"));
const jsonOf = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value);
const types = {
  number: { to: 20, from: [20, 1700], serialize: String, parse: numberOf },
  /** A page can also say 1 or 0. */
  boolean: { to: 16, from: [16], serialize: String, parse: (text: string) => text === "t" },
  moment: { to: 1184, from: [1184], serialize: (value: unknown) => typeof value === "number" ? new Date(value).toISOString() : String(value), parse: momentOf },
  day: { to: 1082, from: [1082, 1114], serialize: String, parse: (text: string) => text },
  text: { to: 25, from: [25], serialize: (value: unknown) => value !== null && typeof value === "object" ? JSON.stringify(value) : String(value), parse: (text: string) => text },
  json: { to: 114, from: [114], serialize: jsonOf, parse: JSON.parse },
  jsonb: { to: 3802, from: [3802], serialize: jsonOf, parse: JSON.parse },
  bytes: { to: 17, from: [17], serialize: String, parse: (text: string) => `${Math.max(0, text.length - 2) / 2} bytes` },
};

/** A server takes only so many at once, and each is for one database. So this program never has more than one: it signs out of a database before it goes to the next, and also when nothing happens for a while. */
let signedIn: { address: string; sql: Sql } | undefined;
async function connectionTo(address: string) {
  if (signedIn?.address === address) return signedIn.sql;
  const before = signedIn?.sql;
  signedIn = { address, sql: postgres(address, { max: 1, idle_timeout: 20, connect_timeout: 20, onnotice: false, types, connection: { application_name: "pages" } }) as unknown as Sql };
  await before?.end({ timeout: 5 });
  return signedIn.sql;
}

/** What the server says when it signed this program out since the last time, such as for a copy of the database. */
const signedOut = ["57P01", "CONNECTION_CLOSED"];

/** Signs in and does the first thing there. When the server has no place for one more, it waits for one. */
async function signIn(address: string, first: string, { until = Date.now() + 15_000, again = true } = {}): Promise<ReservedSql> {
  try {
    const sql = await (await connectionTo(address)).reserve();
    await sql.unsafe(first);
    return sql;
  } catch (error) {
    const { code = "", message } = error as { code?: string; message: string }, out = again && signedOut.includes(code), full = code === "53300";
    // Also what failed halfway is not there for the next run.
    if (!full) {
      await signedIn?.sql.end({ timeout: 1 }).catch(() => {});
      signedIn = undefined;
    }
    if (!out && (!full || Date.now() > until)) throw new Error(`Its Postgres doesn't answer. ${message}`);
    if (full) await new Promise(resolve => setTimeout(resolve, 100 + Math.random() * 300));
    return signIn(address, first, { until, again: again && !out });
  }
}

/** Whose tables they are: those that the assistant made. */
const ofSchema = `FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname = '${tablesIn}' AND c.relkind IN ('r', 'p') AND c.relname NOT IN ('app_history', 'app_history_rows')`;
const batch = 1000;

export class PostgresStore implements Store {
  #place: PostgresPlace;
  #options: Options;
  /** In milliseconds. Postgres ends a statement after this by itself, also when this program is gone. */
  #most: number;
  #sql?: ReservedSql;
  /** What is changed now, in the history. Null when nobody keeps one. */
  #entry?: number | null;
  #saved = false;
  #last: Promise<void> = Promise.resolve();
  wrote = false;

  constructor(place: PostgresPlace, { seconds, ...options }: Options & { seconds: number }) {
    this.#place = place;
    this.#options = options;
    this.#most = seconds * 1000;
  }

  /** All that is done until `commit` is one transaction. It begins with the first statement. */
  async #connection() {
    if (this.#sql) return this.#sql;
    // All of this with each transaction, because a pooler such as Neon's forgets what was set before. A day is the person's, and this program has their time zone.
    const sql = await signIn(this.#place.address, `BEGIN${this.#options.readOnly ? " READ ONLY" : ""}; SET LOCAL statement_timeout = ${this.#most}; SET LOCAL search_path = ${tablesIn}; SET LOCAL datestyle = 'ISO, YMD'; SET LOCAL timezone = ${quoted(Intl.DateTimeFormat().resolvedOptions().timeZone)}`);
    this.#sql = sql;
    return sql;
  }

  async #all<Found = Row>(text: string, values: unknown[] = []) {
    const sql = await this.#connection();
    return await sql.unsafe(text, values as never[], { simple: false }) as unknown as Found[];
  }

  /** A function can ask several things at once. They go one after the other, since each begins where it can be taken back to. */
  query(sql: string, values: Values = []): Promise<string> {
    const before = this.#last, answer = before.then(() => this.#query(sql, values));
    this.#last = answer.then(() => {}, () => {});
    return answer;
  }

  async #query(sql: string, values: Values) {
    const text = plain(sql);
    if (!allowed.test(text)) throw new Error(refusals.other);
    if (!this.#options.readOnly && own.test(text)) throw new Error(refusals.own);
    if (shapes.test(text)) {
      if (Object.keys(values).length) throw new Error("CREATE, ALTER and DROP take no values. Write them into the statement.");
      // What is there already costs nothing, and waits for nobody.
      if (await this.#isThere(text)) return "[]";
      await this.#remember();
      return this.#run("SELECT app_shape($1)", [text]).then(() => "[]");
    }
    if (writes.test(text)) await this.#remember();
    const bound = withNumbers(text, values);
    return this.#run(bound.text, bound.values);
  }

  /** Whether a function makes, `if not exists`, what it made the last time. */
  async #isThere(text: string) {
    const name = String.raw`("(?:""|[^"])+"|\w+)`;
    const [, table, column] = new RegExp(`^alter\\s+table\\s+(?:if\\s+exists\\s+)?${name}\\s+add\\s+(?:column\\s+)?if\\s+not\\s+exists\\s+${name}[^,]*$`, "iu").exec(text)
      ?? new RegExp(`^create\\s+(?:unique\\s+)?(?:table|index)\\s+if\\s+not\\s+exists\\s+${name}`, "iu").exec(text) ?? [];
    if (!table) return false;
    const [found] = await this.#all<{ there: boolean }>("SELECT to_regclass($1) IS NOT NULL AND ($2::text IS NULL OR EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass($1) AND NOT attisdropped AND attname = (parse_ident($2))[1])) AS there", [table, column ?? null]);
    return found!.there;
  }

  /** When a statement fails, only that one is taken back, and a function can go on. */
  async #run(text: string, values: unknown[]) {
    const sql = await this.#connection(), rows: string[] = [];
    let length = 0;
    const before = sql.unsafe(`${this.#saved ? "RELEASE SAVEPOINT one; " : ""}SAVEPOINT one`).execute();
    before.catch(() => {});
    this.#saved = true;
    try {
      for await (const some of sql.unsafe(text, values as never[], { simple: false }).cursor(batch)) for (const row of some) {
        rows.push(JSON.stringify(row));
        if ((length += rows.at(-1)!.length) > longest) throw new Error(refusals.tooMany(rows.length));
      }
      await before;
      return `[${rows.join(",")}]`;
    } catch (error) {
      await sql.unsafe("ROLLBACK TO SAVEPOINT one");
      throw inWords(error as Error);
    }
  }

  async begin() { await this.#remember(); }

  /** Nobody else who saves through the app writes from here on. The app says to the history who it is. */
  async #remember() {
    const { by, readOnly, remembers = false } = this.#options;
    if (this.#entry !== undefined || readOnly) return;
    const [begun] = await this.#all<{ entry: number | null }>("SELECT app_begin($1, $2, $3, $4, $5) AS entry", [this.#place.key, by?.person ?? null, by?.name ?? null, by?.through ?? "", remembers && by !== undefined]);
    this.#entry = begun!.entry;
  }

  async commit() {
    if (this.#place.tries || !this.#sql) return;
    // After an error that nothing was taken back to, Postgres answers a COMMIT with a ROLLBACK, and not with an error.
    if (await this.#end("COMMIT") !== "COMMIT") throw new Error("Nothing was saved: a statement before this failed.");
    this.wrote = this.#entry !== undefined;
  }
  async close() { await this.#end("ROLLBACK").catch(() => {}); }
  /** What a statement set or locked for longer than its transaction doesn't wait for the next run either. */
  async #end(how: "COMMIT" | "ROLLBACK") {
    const sql = this.#sql;
    if (!sql) return;
    const [done] = await sql.unsafe(`${how}; RESET ALL; SELECT pg_advisory_unlock_all()`) as unknown as [{ command: string }];
    this.#sql = undefined;
    await sql.release();
    return done.command;
  }

  async tables(): Promise<Table[]> {
    const found = await this.#all<Omit<Table, "rows">>(`SELECT c.relname::text AS name, coalesce((SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'key', EXISTS (SELECT 1 FROM pg_index AS i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey))) ORDER BY a.attnum)
      FROM pg_attribute AS a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), '[]') AS columns ${ofSchema} ORDER BY c.oid`);
    const counts = found.length ? await this.#all<{ rows: number }>(found.map(({ name }) => `SELECT count(*) AS rows FROM ${named(name)}`).join(" UNION ALL ")) : [];
    return found.map((table, index) => ({ ...table, rows: counts[index]!.rows }));
  }

  async #known(table: string) {
    const [found] = await this.#all<{ columns: string[]; keys: string[] }>(`SELECT (SELECT json_agg(a.attname ORDER BY a.attnum) FROM pg_attribute AS a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
      (SELECT coalesce(json_agg(a.attname), '[]') FROM pg_index AS i JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum = ANY (i.indkey) WHERE i.indrelid = c.oid AND i.indisprimary) AS keys ${ofSchema} AND c.relname = $1`, [table]);
    if (!found) throw new Error(`There is no table "${table}".`);
    return { columns: found.columns ?? [], keys: found.keys };
  }

  /** The rows of a table, the newest key first. Each word of `search` is somewhere in a row. */
  async rows({ table, search = "", from = 0, most }: { table: string; search?: string; from?: number; most: number }) {
    const { columns, keys } = await this.#known(table), words = wordsOf(search);
    const where = words.length ? ` WHERE ${words.map((_, index) => `each::text ILIKE $${index + 1}`).join(" AND ")}` : "";
    const order = keys.length ? ` ORDER BY ${keys.map(key => `each.${named(key)} DESC`).join(", ")}` : "";
    const rows = await this.#all(`SELECT * FROM ${named(table)} AS each${where}${order} LIMIT ${Number(most)} OFFSET ${Number(from)}`, words);
    const [{ count }] = await this.#all<{ count: number }>(`SELECT count(*) AS count FROM ${named(table)} AS each${where}`, words) as [{ count: number }];
    return { columns, rows: rows.map(short), count };
  }

  async ask(asked: string, { most, characters }: { most: number; characters: number }) {
    const text = plain(asked), rows: Row[] = [];
    if (!asks.test(text)) throw new Error(refusals.asks);
    const sql = await this.#connection();
    let length = 0;
    try {
      for await (const some of sql.unsafe(text, [], { simple: false }).cursor(most + 1)) for (const row of some) {
        if (rows.length === most || length > characters) return { rows, more: true };
        rows.push(short(row as Row));
        length += JSON.stringify(rows.at(-1)).length;
      }
    } catch (error) { throw inWords(error as Error); }
    return { rows };
  }

  async whole(asked?: string): Promise<Whole[]> {
    const sql = await this.#connection();
    const all = async (text: string, name: string): Promise<Whole> => {
      const { columns } = await sql.unsafe(text, [], { simple: false }).describe().catch((error: Error) => { throw inWords(error); });
      const rows = async function* () { for await (const some of sql.unsafe(text, [], { simple: false }).values().cursor(batch)) yield* some as unknown as unknown[][]; };
      return { name, columns: columns.map(({ name }) => name), rows };
    };
    if (asked !== undefined) {
      const text = plain(asked);
      if (!asks.test(text)) throw new Error(refusals.asks);
      return [await all(text, "Rows")];
    }
    const sheets = [];
    for (const { name } of await this.#all<{ name: string }>(`SELECT c.relname::text AS name ${ofSchema} ORDER BY c.oid`)) sheets.push(await all(`SELECT * FROM ${named(name)}`, name));
    return [...sheets, await all(`SELECT at, name AS who, through, in_table AS "table", change, before::text, after::text FROM app_history_rows JOIN app_history ON app_history.id = entry ORDER BY app_history_rows.id DESC`, "History")];
  }

  async change({ statements, excel, keep, expects }: { statements: string[]; excel?: Sheet; keep: boolean; expects?: string }) {
    await this.begin();
    if (excel) await this.#bring(excel);
    for (const sql of statements) await this.query(sql);
    const changes = await this.#changesOf(this.#entry!), print = sameOf(excel), sql = await this.#connection();
    for await (const some of sql.unsafe(touched("$1"), [this.#entry!], { simple: false }).cursor(batch)) for (const row of some) print.update(JSON.stringify(row));
    const same = print.digest("hex");
    if (expects !== undefined && same !== expects) throw new Error(refusals.meanwhile);
    if (keep) await this.commit();
    return { changes, counts: countsOf(changes), same };
  }

  /** The rows of a sheet as the table `excel`. A column has numbers when everything in it is one. */
  async #bring({ columns, rows }: Sheet) {
    const kinds = columns.map((_, at) => {
      const values = rows.map(row => row[at]).filter(value => value !== null && value !== undefined);
      return values.length && values.every(value => typeof value === "number") ? "numeric" : values.length && values.every(value => typeof value === "boolean") ? "boolean" : "text";
    });
    const sql = await this.#connection();
    await sql.unsafe(`CREATE TEMP TABLE excel (${columns.map((name, at) => `${named(cut(name))} ${kinds[at]}`).join(", ")}) ON COMMIT DROP; GRANT SELECT ON excel TO PUBLIC`);
    await this.#all(`INSERT INTO excel SELECT ${kinds.map((kind, at) => `value${at}::${kind}`).join(", ")} FROM unnest(${kinds.map((_, at) => `$${at + 1}::text[]`).join(", ")}) AS each (${kinds.map((_, at) => `value${at}`).join(", ")})`, columns.map((_, at) => rows.map(row => row[at] === null || row[at] === undefined ? null : String(row[at]))));
  }

  async #changesOf(entry: number, search = ""): Promise<Changed[]> {
    const words = wordsOf(search), matches = words.map((_, index) => ` AND concat(before, after) ILIKE $${index + 4}`).join("");
    const counts = await this.#all<{ table: string; change: Changed["change"]; count: number }>(`SELECT in_table AS "table", change, count(*) AS count FROM app_history_rows WHERE entry = $1 GROUP BY 1, 2 ORDER BY min(id)`, [entry]);
    const changes: Changed[] = [];
    for (const { table, change, count } of counts) {
      const first = (where = "", values: string[] = []) => this.#all<{ before: Row | null; after: Row | string | null }>(`SELECT before, after FROM app_history_rows WHERE entry = $1 AND in_table = $2 AND change = $3${where} ORDER BY id LIMIT ${few}`, [entry, table, change, ...values]);
      const matching = words.length ? await first(matches, words) : [];
      changes.push({
        table, change, count, first: (matching.length ? matching : await first()).map(({ before, after }) => typeof after === "string" ? { sql: after }
          : { ...before && { before: short(withMoments(before)) }, ...after && { after: short(withMoments(after)) } }),
      });
    }
    return changes;
  }

  async history({ search = "", before = Number.MAX_SAFE_INTEGER, most }: { search?: string; before?: number; most: number }): Promise<{ past: Past[]; more: boolean }> {
    const words = wordsOf(search), matches = words.map((_, index) => ` AND concat(each.name, ' ', each.through, ' ', before, after) ILIKE $${index + 2}`).join("");
    const found = await this.#all<Omit<Past, "changes">>(`SELECT id, at, name, through FROM app_history AS each WHERE id < $1 AND EXISTS (SELECT 1 FROM app_history_rows WHERE entry = each.id${matches}) ORDER BY id DESC LIMIT ${Number(most) + 1}`, [before, ...words]);
    const past: Past[] = [];
    for (const each of found.slice(0, most)) past.push({ ...each, changes: await this.#changesOf(each.id, search) });
    return { past, more: found.length > most };
  }

  async files() {
    const ids = new Set<string>(), sql = await this.#connection();
    for (const { name } of await this.#all<{ name: string }>(`SELECT c.relname::text AS name ${ofSchema}`)) {
      for await (const some of sql.unsafe(`SELECT each::text AS text FROM ${named(name)} AS each WHERE position('file_' IN each::text) > 0`, [], { simple: false }).cursor(batch)) for (const { text } of some) for (const id of fileIds(text)) ids.add(id);
    }
    return [...ids];
  }
}

/** Postgres cuts a longer name by itself, and then two can be the same. */
const cut = (name: string) => Buffer.from(name).subarray(0, 63).toString().replace(/\uFFFD$/u, "");

/** The parts of a statement that are no code: texts, names in quotes and comments. */
const literal = String.raw`\bE'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|\$([A-Za-z_]\w*)?\$[\s\S]*?\$\1\$|--[^\n]*|\/\*[\s\S]*?\*\/`;

/** Without comments, and without what stands after the last statement. */
const plain = (sql: string) => sql.replace(new RegExp(literal, "giu"), part => /^(?:--|\/\*)/u.test(part) ? " " : part).replace(/[\s;]+$/u, "").trim();

/** A function writes its values as `?` or `:name`, as in SQLite. Postgres counts them: $1, $2. */
export function withNumbers(sql: string, values: Values) {
  const given: unknown[] = [], list = Array.isArray(values);
  const text = sql.replace(new RegExp(`(${literal.replace(String.raw`\1`, String.raw`\2`)}|::)|(\\?)|(?<![\\w:]):([A-Za-z_]\\w*)`, "giu"), (part, skipped?: string, _tag?: string, question?: string, name?: string) => {
    if (skipped !== undefined || list !== (question !== undefined) || list && !values.length || name !== undefined && !(name in values)) return part;
    given.push(list ? values[given.length] : (values as Record<string, unknown>)[name!]);
    return `$${given.length}`;
  });
  if (list && !given.length) return { text, values: values.map(value => value ?? null) };
  if (list && given.length !== values.length) throw new Error(`The statement has ${given.length} places for values, and ${values.length} were given.`);
  return { text, values: given.map(value => value ?? null) };
}

/** The history has a moment as Postgres writes it in JSON. */
const withMoments = (row: Row): Row => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?[+-]\d\d:\d\d$/u.test(value) ? Date.parse(value) : value]));

/** What Postgres says went wrong, with its advice. */
function inWords(error: Error) {
  const { message, hint, code } = error as Error & { hint?: string; code?: string };
  // 25006 is a write in a transaction that only reads, and 42501 something that this login may not do.
  return new Error(code === "25006" ? refusals.readOnly : code === "57014" ? "The database stopped this, because it took too long." : hint ? `${message}. ${hint}` : message);
}
