---
name: postgres
description: What is different when the database of a page is a PostgreSQL and no SQLite, in write_function, ask_database and change_database, and how a page moves there. Read it before the first SQL for one that find_databases calls "PostgreSQL".
---

find_databases says which SQL each database takes, and in `newOnes` which one a new `store` begins with. A database stays what it is. What the pages-that-save, live-pages and databases skills say holds here too, with other SQL:

| In SQLite | Here |
| --- | --- |
| `id integer primary key` | `id bigint generated always as identity primary key` |
| `at integer`, with `Date.now()` | `at timestamptz not null default now()` |
| `date('now', 'localtime')` | `current_date`, in a column of the type `date` |
| `strftime('%Y-%m', at / 1000, 'unixepoch', 'localtime')` | `to_char(at, 'YYYY-MM')`, and the day is `at::date` |
| `at >= unixepoch('now', 'localtime', 'start of day', '-90 days', 'utc') * 1000` | `at >= current_date - 90` |
| `lower(name) like lower('%' || :search || '%')` | `name ilike '%' || :search || '%'` |
| `done_by as doneBy` | `done_by as "doneBy"`. Without the quotes it becomes `doneby` |
| `insert or ignore`, `insert or replace` | `on conflict (lot) do nothing`, `on conflict (lot) do update set qty = excluded.qty` |
| `pragma_table_info`, then `alter table` | `alter table items add column if not exists unit text` |
| `group_concat(name)` | `string_agg(name, ', ')` |
| `json_extract(before, '$.qty')` | `before ->> 'qty'` |
| 1 and 0 | `boolean`, with true and false |

- Values go in as `?` or `:name`, as before. When Postgres can't tell what one is, say it: `:day::date`.
- A moment in a `timestamptz` comes to the page as milliseconds since 1970, and can go back in as that number. A `date` is "2027-03-01". A day begins and ends where the person is.
- Take `numeric` for an amount and `bigint` for a count. Text has no number in it: `"Qty"::numeric` makes one, and fails when it is none.
- Say what may never happen in the table, such as `qty numeric not null check (qty >= 0)`. A colleague's page and an import then can't do it either. Catch that error in `save` and say it in words.
- Everything that a function or a `save` does is kept together, or nothing of it. When one statement fails and you catch it, the others go on.
- The numbers of an identity can have gaps, so count with `count(*)`.
- You can make tables, indexes and views. There are no functions, triggers or extensions, and a statement that makes or changes a table has no `$` and no `\` in it.
- Put an index on what a page looks for in a large table: `create index if not exists log_at on log (at)`.
- There are no copies to go back to in the app. Whoever runs the server has them, such as Neon, and can bring back an earlier moment. Say that when the person asks, and before you change much at once.
- Other programs, such as Power BI, can read it. Its owner makes a login for one in the menu of the database.

## Move a page here

When a page's database is a SQLite, and `newOnes` says "PostgreSQL", the person can ask to have it moved. Say first that people should enter nothing in it meanwhile, and that the history of before stays in the old one.

1. Read the page and its functions with open_page and read_function, and write each again with write_function in the SQL above. Give it a new `store`, such as "pathology stock (Postgres)", since the old one keeps its name.
2. For each table, get everything out with ask_database and `excel`, and bring it in with change_database and that document as `rows`. Take moments out as text, `cast(at as text) as at`, and bring them in with `to_timestamp("at"::numeric / 1000)`. Keep the numbers that other tables go by: `insert into items (id, name) overriding system value select …`. Then let it count on from the highest one: `alter table items alter column id restart with 321`.
3. Count the rows of each table in both. Put the new functions into the page with edit_ui, look at it, and keep it with save_page.
4. Ask the person to share the new one with the same people, under Data in the menu of the page (⋯). Delete nothing: the old one stands under Databases now, and they delete it there once everybody is happy.
