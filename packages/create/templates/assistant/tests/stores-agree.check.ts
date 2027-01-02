import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { dropDatabase, makeDatabase, placeIn } from "../lib/postgres.ts";
import { PostgresStore, withNumbers } from "../lib/postgres-store.ts";
import { SqliteStore } from "../lib/sqlite-store.ts";
import { refusals, type Options, type Row, type Store, type Values, type Whole } from "../lib/store.ts";

// The same cases in both kinds of database behind the pages. What differs on purpose stands here as it is, and in the
// postgres skill. The part with a Postgres needs one: `TEST_POSTGRES=postgres://… npm test`.

type Open = () => Store;
type Dialect = "sqlite" | "postgres";

const by = { person: "test-person", name: "River Test", through: "Store check" };
const options: Options = { by, remembers: true };
const bounds = { most: 20, characters: 10_000 };
const columns = ["id", "DisplayName", "note", "qty"];
const quotedText = "It's ? :name ::";
const entries = [
  { id: 1, DisplayName: "ALPHA", note: quotedText, qty: 5 },
  { id: 2, DisplayName: "alpha", note: "Blue_100% shelf", qty: null },
  { id: 3, DisplayName: "Beta", note: "BlueX1000 shelf", qty: 2 },
];
const ordered = 'SELECT * FROM "Items" ORDER BY id';

async function usingStore<T>(open: Open, run: (store: Store) => T | Promise<T>): Promise<T> {
  const store = open();
  try { return await run(store); }
  finally { await store.close(); }
}

async function query(store: Store, sql: string, values?: Values): Promise<Row[]> {
  return JSON.parse(await store.query(sql, values));
}

async function sheet({ name, columns, rows }: Whole) {
  const data: unknown[][] = [];
  for await (const row of rows()) data.push(row);
  return { name, columns, rows: data };
}

async function sharedCases(t: TestContext, open: Open, dialect: Dialect) {
  const postgres = dialect === "postgres";
  await usingStore(open, async store => {
    await store.change({
      statements: ['CREATE TABLE "Items" (id integer primary key, "DisplayName" text, note text, qty integer)'],
      keep: true,
    });
  });
  await usingStore(open, async store => {
    await store.begin();
    for (const row of entries) {
      await store.query('INSERT INTO "Items" VALUES (:id, :DisplayName, :note, :qty)', row);
    }
    await store.commit();
  });

  const cases: [string, (store: Store) => Promise<void>][] = [
    ["query keeps integer division and uses a decimal operand for fractional division", async store => {
      assert.deepEqual(await query(store, "SELECT 5 / ? AS quotient, -5 / ? AS negative, 5.0 / ? AS fraction", [2, 2, 2]),
        [{ quotient: 2, negative: -2, fraction: 2.5 }]);
    }],
    ["query returns the largest safe integer as a number", async store => {
      assert.deepEqual(await query(store, "SELECT CAST(9007199254740991 AS BIGINT) AS value"), [{ value: Number.MAX_SAFE_INTEGER }]);
    }],
    ["query returns integers outside the safe JS range without losing digits", async store => {
      assert.deepEqual(await query(store, "SELECT CAST(9007199254740993 AS BIGINT) AS above, CAST(-9007199254740993 AS BIGINT) AS below"),
        [{ above: "9007199254740993", below: "-9007199254740993" }]);
    }],
    ["ask agrees on explicit NULL placement and exposes the SQL defaults", async store => {
      const select = 'SELECT id FROM "Items" ORDER BY qty';
      const first = { rows: [{ id: 2 }, { id: 3 }, { id: 1 }] };
      const last = { rows: [{ id: 3 }, { id: 1 }, { id: 2 }] };
      assert.deepEqual(await store.ask(select + " NULLS FIRST", bounds), first);
      assert.deepEqual(await store.ask(select + " NULLS LAST", bounds), last);
      assert.deepEqual(await store.ask(select, bounds), postgres ? last : first);
    }],
    ["query and ask return native booleans and preserve NULL", async store => {
      const sql = "SELECT 2 > 1 AS yes, 1 > 2 AS no, CAST(NULL AS boolean) AS missing";
      // The postgres skill documents true/false versus SQLite's 1/0.
      const expected = [{ yes: postgres ? true : 1, no: postgres ? false : 0, missing: null }];
      assert.deepEqual(await query(store, sql), expected);
      assert.deepEqual(await query(store, "SELECT CAST(:yes AS boolean) AS yes, CAST(:no AS boolean) AS no, CAST(:missing AS boolean) AS missing",
        { yes: true, no: false, missing: null }), expected);
      assert.deepEqual(await store.ask(sql, bounds), { rows: expected });
    }],
    ["query returns date text and epoch milliseconds and uses the person's local day", async store => {
      const instant = Date.parse("2027-03-01T23:30:15.123Z");
      const localDay = new Date(instant - new Date(instant).getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
      // Use the date and timestamp expressions documented for each dialect.
      const sql = postgres
        ? "SELECT :day::date AS day, :at::timestamptz AS at, :at::timestamptz::date AS local_day"
        : "SELECT date(:day) AS day, :at AS at, date(:at / 1000, 'unixepoch', 'localtime') AS local_day";
      assert.deepEqual(await query(store, sql, { day: "2027-03-01", at: instant }),
        [{ day: "2027-03-01", at: instant, local_day: localDay }]);
    }],
    ["query keeps quoted text, binds values, and preserves quoted capitalized names", async store => {
      const sql = `SELECT "DisplayName" AS "itemName", 'It''s ? :name ::' AS "literal", note
        FROM "Items" WHERE note = :name AND id = :id`;
      const expected = [{ itemName: "ALPHA", literal: quotedText, note: quotedText }];
      assert.deepEqual(await query(store, sql, { name: quotedText, id: 1 }), expected);
      assert.deepEqual(await query(store, sql.replace("= :name", "= ?").replace("= :id", "= ?"), [quotedText, 1]), expected);
      assert.deepEqual(await query(store, 'SELECT "DisplayName" AS itemName FROM "Items" WHERE id = 1'),
        postgres ? [{ itemname: "ALPHA" }] : [{ itemName: "ALPHA" }]);
    }],
    ["query matches capitalized text using each dialect's case-insensitive LIKE", async store => {
      const condition = postgres ? '"DisplayName" ILIKE :name' : 'lower("DisplayName") LIKE lower(:name)';
      assert.deepEqual(await query(store, `SELECT "DisplayName" FROM "Items" WHERE ${condition} ORDER BY id`, { name: "AlPh%" }),
        [{ DisplayName: "ALPHA" }, { DisplayName: "alpha" }]);
      assert.deepEqual(await query(store, 'SELECT id FROM "Items" WHERE "DisplayName" LIKE :name ORDER BY id', { name: "ALPH%" }),
        postgres ? [{ id: 1 }] : [{ id: 1 }, { id: 2 }]);
    }],
    ["ask limits the preview and whole yields every row with column names", async store => {
      assert.deepEqual(await store.ask(ordered, { ...bounds, most: 2 }), { rows: entries.slice(0, 2), more: true });
      const [result] = await store.whole(ordered);
      assert.deepEqual(await sheet(result!), { name: "Rows", columns, rows: entries.map(row => Object.values(row)) });
      assert.deepEqual((await store.whole()).map(({ name, columns }) => ({ name, columns })),
        [{ name: "Items", columns }, { name: "History", columns: ["at", "who", "through", "table", "change", "before", "after"] }]);
    }],
    ["query, ask, rows and whole describe an empty result", async store => {
      const sql = 'SELECT id, "DisplayName" FROM "Items" WHERE id = 99';
      assert.equal(await store.query(sql), "[]");
      assert.deepEqual(await store.ask(sql, bounds), { rows: [] });
      assert.deepEqual(await store.rows({ table: "Items", search: "absent", most: 10 }), { columns, rows: [], count: 0 });
      const [result] = await store.whole(sql);
      assert.deepEqual(await sheet(result!), { name: "Rows", columns: ["id", "DisplayName"], rows: [] });
    }],
    ["rows searches literal percent and underscore, counts matches and pages them", async store => {
      assert.deepEqual(await store.rows({ table: "Items", search: "BLUE_100% ALPHA", most: 5 }),
        { columns, rows: [entries[1]], count: 1 });
      assert.deepEqual(await store.rows({ table: "Items", search: "blue shelf", from: 1, most: 1 }),
        { columns, rows: [entries[1]], count: 2 });
    }],
    ["history searches across actor and row, matches literal wildcards, and pages by ID", async store => {
      const { past, more } = await store.history({ search: "RIVER BLUE_100%", most: 1 });
      assert.equal(more, false);
      assert.equal(past.length, 1);
      const entry = past[0]!;
      assert(Number.isSafeInteger(entry.at) && entry.at > 0);
      // An actor word can match the entry without matching its row samples.
      assert.deepEqual([entry.name, entry.through, entry.changes], [by.name, by.through, [
        { table: "Items", change: "added", count: 3, first: entries.map(after => ({ after })) },
      ]]);
      const matching = await store.history({ search: "BLUE_100%", most: 1 });
      assert.deepEqual(matching, { past: [{ ...entry, changes: [
        { table: "Items", change: "added", count: 3, first: [{ after: entries[1] }] },
      ] }], more: false });
      assert.equal((await store.history({ most: 1 })).more, true);
      const earlier = await store.history({ before: entry.id, most: 1 });
      assert.deepEqual(earlier.past.map(({ changes }) => changes.map(({ table, change, count }) => [table, change, count])),
        [[["Items", "shaped", 1]]]);
      assert.equal(earlier.more, false);
      assert.deepEqual(await store.history({ search: "absent", most: 1 }), { past: [], more: false });
    }],
  ];

  for (const [name, run] of cases) await t.test(name, () => usingStore(open, run));

  await t.test("one failed statement leaves the transaction usable and undoes its partial insert", async () => {
    await usingStore(open, async store => {
      await store.begin();
      await store.query("CREATE TABLE stock (qty integer CHECK (qty >= 0))");
      await store.query("INSERT INTO stock VALUES (1)");
      await assert.rejects(async () => store.query("INSERT INTO stock VALUES (2), (-1), (3)"), /check constraint/i);
      await store.query("INSERT INTO stock VALUES (4)");
      await store.commit();
    });
    await usingStore(open, async store => {
      assert.deepEqual(await query(store, "SELECT qty FROM stock ORDER BY qty"), [{ qty: 1 }, { qty: 4 }]);
      const { past } = await store.history({ most: 1 });
      assert.deepEqual(past[0]?.changes.map(({ change, count }) => [change, count]), [["shaped", 1], ["added", 2]]);
    });
  });

  await t.test("a change that fails midway rolls back its earlier statements and history on close", async () => {
    const previous = await usingStore(open, store => store.history({ most: 10 }));
    await usingStore(open, async store => {
      await assert.rejects(async () => store.change({
        statements: [
          "CREATE TABLE partial_change (qty integer CHECK (qty >= 0))",
          "INSERT INTO partial_change VALUES (8)",
          "INSERT INTO partial_change VALUES (-1)",
          "INSERT INTO partial_change VALUES (10)",
        ],
        keep: true,
      }), /check constraint/i);
    });
    await usingStore(open, async store => {
      assert(!(await store.tables()).some(({ name }) => name === "partial_change"));
      assert.deepEqual(await store.history({ most: 10 }), previous);
    });
  });

  await t.test("a sheet import preserves NULL cells, zero, and empty text", async () => {
    await usingStore(open, async store => {
      const result = await store.change({
        excel: {
          columns: ["Label", "Qty", "Note", "Empty"],
          rows: [["First", 0, "", null], ["Second", null, "filled", null], ["Third", 2.5, null, null]],
        },
        statements: [
          "CREATE TABLE imported (label text primary key, qty numeric, note text, empty text)",
          'INSERT INTO imported SELECT "Label", "Qty", "Note", "Empty" FROM excel',
        ],
        keep: true,
      });
      assert.equal(result.counts, "imported shaped 1, imported added 3");
    });
    await usingStore(open, async store => {
      const [result] = await store.whole("SELECT * FROM imported ORDER BY label");
      assert.deepEqual(await sheet(result!), {
        name: "Rows", columns: ["label", "qty", "note", "empty"],
        rows: [["First", 0, "", null], ["Second", null, "filled", null], ["Third", 2.5, null, null]],
      });
    });
  });

  await t.test("change preview and commit agree on counts and samples and reject what differs", async () => {
    const statements = [
      "CREATE TABLE ledger (id integer primary key, label text)",
      "INSERT INTO ledger VALUES (1, 'First'), (2, 'Second'), (3, 'Third')",
      "UPDATE ledger SET label = 'Changed' WHERE id = 1",
      "UPDATE ledger SET label = label WHERE id = 2",
      "DELETE FROM ledger WHERE id = 3",
    ];
    const expected = {
      counts: "ledger shaped 1, ledger added 3, ledger changed 1, ledger removed 1",
      changes: [
        { table: "ledger", change: "shaped", count: 1, first: [{ sql: statements[0] }] },
        { table: "ledger", change: "added", count: 3, first: [
          { after: { id: 1, label: "First" } }, { after: { id: 2, label: "Second" } }, { after: { id: 3, label: "Third" } },
        ] },
        { table: "ledger", change: "changed", count: 1, first: [{ before: { id: 1, label: "First" }, after: { label: "Changed" } }] },
        { table: "ledger", change: "removed", count: 1, first: [{ before: { id: 3, label: "Third" } }] },
      ],
    };
    const { same, ...would } = await usingStore(open, store => store.change({ statements, keep: false }));
    assert.deepEqual(would, expected);
    await usingStore(open, async store => {
      assert(!(await store.tables()).some(({ name }) => name === "ledger"));
    });
    await usingStore(open, async store => {
      await assert.rejects(async () => store.change({ statements, keep: true, expects: "something else" }),
        { message: refusals.meanwhile });
    });
    await usingStore(open, async store => assert.deepEqual(await store.change({ statements, keep: true, expects: same }), { ...expected, same }));
    await usingStore(open, async store => {
      assert.deepEqual(await query(store, "SELECT * FROM ledger ORDER BY id"), [{ id: 1, label: "Changed" }, { id: 2, label: "Second" }]);
      const { past } = await store.history({ search: "Changed", most: 10 });
      assert.deepEqual(past.map(({ changes }) => changes), [expected.changes]);
    });
  });
}

test("SQLite Store", async t => {
  const directory = await mkdtemp(join(tmpdir(), "stores-agree-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await sharedCases(t, () => new SqliteStore(join(directory, "store.sqlite"), options), "sqlite");
});

const address = process.env.TEST_POSTGRES;
test("PostgreSQL Store", { skip: address ? false : "There is no TEST_POSTGRES." }, async t => {
  const previous = process.env.DATABASES_POSTGRES;
  process.env.DATABASES_POSTGRES = address;
  try {
    const database = await makeDatabase("stores agree check");
    try {
      await sharedCases(t, () => new PostgresStore(placeIn(database), { ...options, seconds: 10 }), "postgres");
    } finally { await dropDatabase(database); }
  } finally {
    if (previous === undefined) delete process.env.DATABASES_POSTGRES;
    else process.env.DATABASES_POSTGRES = previous;
  }
});

test("withNumbers numbers positional values without touching quoted text or comments", () => {
  const sql = `SELECT 'It''s ? :name ::', "a""?:name", E'it\\'s ?', $$? :name ::$$, $tag$? :name ::$tag$,
    ?::int, /* ? :hidden */ ? -- ? :hidden
  `;
  assert.deepEqual(withNumbers(sql, [7, undefined]),
    { text: sql.replace("?::int", "$1::int").replace("*/ ?", "*/ $2"), values: [7, null] });
});

test("withNumbers binds repeated names in SQL order and preserves casts and literals", () => {
  const sql = "SELECT :day::date, ':day::date', /* :day */ :day, :other, :missing -- :day";
  assert.deepEqual(withNumbers(sql, { other: null, day: "2027-03-01" }), {
    text: "SELECT $1::date, ':day::date', /* :day */ $2, $3, :missing -- :day",
    values: ["2027-03-01", "2027-03-01", null],
  });
});

test("withNumbers leaves native numbered bindings intact and rejects a positional count mismatch", () => {
  assert.deepEqual(withNumbers("SELECT $1::text", [undefined]), { text: "SELECT $1::text", values: [null] });
  assert.throws(() => withNumbers("SELECT ?::int, ?::int", [1]), /2 places for values, and 1 were given/);
  assert.throws(() => withNumbers("SELECT ?::int", [1, 2]), /1 places for values, and 2 were given/);
});
