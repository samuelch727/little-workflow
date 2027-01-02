import { createHash, randomBytes } from "node:crypto";
import postgres, { type Sql } from "postgres";
import { tablesIn, type PostgresPlace } from "./postgres-store.ts";
import { named, quoted } from "./store.ts";

// With `DATABASES_POSTGRES` in the settings, new databases begin in that Postgres, on a server of your own or at Neon.
// Each is a database of its own there, which the app makes when a page first needs one. Nobody gets into one from another.
// These roles have to do with it:
//
// - `<database>` is the login of the app's program. It reads and writes rows in this one database.
// - `<database>_reads` only reads there. It is for other programs, such as Power BI, and begins when the owner of the database asks for it.
// - `<your login>_tables` owns the tables in all of them, and nobody signs in with it.
//
// The role in your setting makes them, and the history belongs to it. So not even the login of the app's program can write there.

/** How the app gets into one of them. It stands in the app's own database, and never goes to a browser. */
export type InPostgres = { database: string; password: string; key: string; /** Another program can read it. */ shown?: boolean };

export const postgresAddress = () => process.env.DATABASES_POSTGRES?.trim() || undefined;

function addressOf(change: { database?: string; username?: string; password?: string } = {}) {
  const address = postgresAddress();
  if (!address) throw new Error("This database is in a Postgres, and the app has no address of one. Put it into DATABASES_POSTGRES.");
  const url = new URL(address);
  if (change.database !== undefined) url.pathname = `/${encodeURIComponent(change.database)}`;
  if (change.username !== undefined) url.username = encodeURIComponent(change.username);
  if (change.password !== undefined) url.password = encodeURIComponent(change.password);
  return url.href;
}
export const placeIn = ({ database, password, key }: InPostgres, tries = false): PostgresPlace => ({ address: addressOf({ database, username: database, password }), key, ...tries && { tries } });

const shared = globalThis as { postgresForPages?: { address: string; sql: Sql } };
/** Signed in with your login, where your setting says. */
function admin() {
  const address = addressOf();
  if (shared.postgresForPages?.address !== address) shared.postgresForPages = { address, sql: postgres(address, { max: 3, idle_timeout: 20, connect_timeout: 20, onnotice: false }) };
  return shared.postgresForPages.sql;
}
/** Signed in with your login in one of the databases, for as long as it takes. */
async function adminIn<Answer>(database: string, work: (sql: Sql) => Promise<Answer>) {
  const sql = postgres(addressOf({ database }), { max: 1, connect_timeout: 20, onnotice: false });
  return await work(sql).finally(() => sql.end({ timeout: 5 }));
}

const secret = () => randomBytes(24).toString("base64url");

/** Makes a database, with a name that says to others what it is. */
export async function makeDatabase(name: string): Promise<InPostgres> {
  const words = name.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 36) || "database", sql = admin();
  const [{ version, me, may }] = await sql`SELECT current_setting('server_version_num')::int AS version, rolname AS me, rolsuper OR (rolcreatedb AND rolcreaterole) AS may FROM pg_roles WHERE rolname = current_user` as unknown as [{ version: number; me: string; may: boolean }];
  if (version < 150_000) throw new Error("This needs PostgreSQL 15 or newer.");
  if (!may) throw new Error(`The login in DATABASES_POSTGRES may not make databases and logins. Whoever runs the server can allow it: ALTER ROLE ${named(me)} CREATEDB CREATEROLE`);
  // No name comes twice, because a pooler can go on with the connections of a login that is gone.
  const made = { database: `pages_${words}_${randomBytes(3).toString("hex")}`, password: secret(), key: secret() };
  try {
    // From the template that nobody can be signed in to, or else it would have to wait for them.
    await sql.unsafe(`CREATE DATABASE ${named(made.database)} TEMPLATE template0`);
    await adminIn(made.database, sql => sql.begin(sql => sql.unsafe(statementsFor(made, `${me.slice(0, 50)}_tables`))));
  } catch (error) {
    await dropDatabase(made).catch(() => {});
    throw new Error(`The Postgres of the app could not make a database. ${(error as Error).message}`);
  }
  return made;
}

/** Counts on from the rows that are there. What is taken back leaves a gap in the numbers of a Postgres, and after examples that others tried the first row should be 1 all the same. */
export const countAgain = ({ database }: InPostgres) => adminIn(database, sql => sql.unsafe(`DO $$ DECLARE each record; BEGIN
  FOR each IN SELECT counter.oid::regclass AS counter, attrelid::regclass AS counted, attname AS name FROM pg_depend JOIN pg_class AS counter ON counter.oid = objid AND counter.relkind = 'S' JOIN pg_attribute ON attrelid = refobjid AND attnum = refobjsubid
    WHERE counter.relnamespace = '${tablesIn}'::regnamespace AND counter.relowner <> current_user::regrole LOOP
    EXECUTE format('SELECT setval(%L, coalesce(max(%I), 0) + 1, false) FROM %s', each.counter, each.name, each.counted);
  END LOOP;
END $$`));

const drop = (database: string) => admin().unsafe(`DROP DATABASE IF EXISTS ${named(database)} WITH (FORCE)`);

/** The copies of one that are there now. Their names say when they began. */
async function copiesOf(database: string) {
  const found = await admin()`SELECT datname AS copy FROM pg_database WHERE starts_with(datname, ${`${database}_try_`})`;
  return found.map(({ copy }) => ({ copy: copy as string, at: parseInt((copy as string).split("_").at(-1)!, 36) }));
}

/** In milliseconds. A copy that is older was left behind when the app stopped. */
const oldCopy = 15 * 60_000;

/** A copy with everything that is in it, which the same login gets into. */
export async function copyDatabase({ database, password, key }: InPostgres): Promise<{ place: PostgresPlace; drop: () => Promise<void> }> {
  const copy = `${database}_try_${Date.now().toString(36)}`, login = named(database);
  for (const { copy, at } of await copiesOf(database)) if (Date.now() - at > oldCopy) await drop(copy);
  // Postgres copies only a database that nobody is in, and waits five seconds for that. Nobody new gets in meanwhile. So whoever has nothing to do there is signed out, and signs in again by itself.
  const signOut = () => void admin()`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = ${database} AND usename IN (${database}, ${`${database}_reads`}) AND state = 'idle'`.catch(() => {});
  signOut();
  const again = setInterval(signOut, 100);
  await admin().unsafe(`CREATE DATABASE ${named(copy)} TEMPLATE ${login}`).catch((error: Error & { code?: string }) => {
    throw new Error(error.code === "55006" ? "No copy of its database can be made while another program works there. Go on without using the page." : `The Postgres of the app could not copy the database. ${error.message}`);
  }).finally(() => clearInterval(again));
  await admin().unsafe(`REVOKE ALL ON DATABASE ${named(copy)} FROM PUBLIC; GRANT CONNECT, TEMPORARY ON DATABASE ${named(copy)} TO ${login}`).catch(async error => { await drop(copy).catch(() => {}); throw error; });
  return { place: { address: addressOf({ database: copy, username: database, password }), key }, drop: async () => void await drop(copy) };
}

/** Everything in it is gone then, and whoever is signed in there is signed out. */
export async function dropDatabase({ database }: Pick<InPostgres, "database">) {
  for (const { copy } of await copiesOf(database)) await drop(copy);
  await drop(database);
  for (const role of [database, `${database}_reads`]) await admin().unsafe(`DROP ROLE IF EXISTS ${named(role)}`);
}

/** What another program signs in with. */
export type Login = { server: string; database: string; user: string; password: string; address: string };

/** A login for another program, which can only read. The one from before stops working. */
export async function showToOthers({ database }: InPostgres): Promise<Login> {
  const user = `${database}_reads`, reads = named(user), password = secret();
  const [known] = await admin()`SELECT 1 FROM pg_roles WHERE rolname = ${user}`;
  if (!known) await adminIn(database, sql => sql.begin(sql => sql.unsafe(`
CREATE ROLE ${reads} NOLOGIN;
GRANT ${reads} TO CURRENT_USER;
GRANT CONNECT ON DATABASE ${named(database)} TO ${reads};
GRANT USAGE ON SCHEMA ${tablesIn} TO ${reads};
GRANT SELECT ON ALL TABLES IN SCHEMA ${tablesIn} TO ${reads};
-- Also what is made later.
DO $$ BEGIN EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA ${tablesIn} GRANT SELECT ON TABLES TO ${reads}', (SELECT proowner::regrole::name FROM pg_proc WHERE oid = '${tablesIn}.app_shape(text)'::regprocedure)); END $$`)));
  await changeLogin(user, `LOGIN PASSWORD ${quoted(password)}`);
  const address = addressOf({ database, username: user, password });
  return { server: new URL(address).host, database, user, password, address };
}
export const hideFromOthers = ({ database }: InPostgres) => changeLogin(`${database}_reads`, "NOLOGIN PASSWORD NULL");

/** Whoever is signed in with it has to do that again. */
const changeLogin = (user: string, change: string) => admin().unsafe(`ALTER ROLE ${named(user)} ${change}; SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = ${quoted(user)}`);

/** What a database begins with. */
function statementsFor({ database, password, key }: InPostgres, owner: string) {
  const login = named(database), tables = named(owner), here = tablesIn;
  const pinned = "SECURITY DEFINER SET search_path = pg_catalog, pg_temp";
  return `
REVOKE ALL ON DATABASE ${login} FROM PUBLIC;
ALTER DATABASE ${login} SET search_path = ${here};
-- The first database of a server makes the role that owns the tables, and two can be the first.
DO $$ BEGIN CREATE ROLE ${tables} NOLOGIN; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$;
CREATE ROLE ${login} LOGIN PASSWORD ${quoted(password)};
-- So that the app can sign it out when the database goes.
GRANT ${tables}, ${login} TO CURRENT_USER;
GRANT CONNECT, TEMPORARY ON DATABASE ${login} TO ${login};
CREATE SCHEMA ${here};
GRANT USAGE ON SCHEMA ${here} TO ${login};
GRANT USAGE, CREATE ON SCHEMA ${here} TO ${tables};

-- The history. The column "run" is the transaction that writes it now.
CREATE TABLE ${here}.app_history (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT now(), person text, name text, through text NOT NULL, run xid8 UNIQUE DEFAULT pg_current_xact_id());
CREATE TABLE ${here}.app_history_rows (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, entry bigint NOT NULL REFERENCES ${here}.app_history ON DELETE CASCADE, in_table text NOT NULL, change text NOT NULL, before json, after json);
CREATE INDEX ON ${here}.app_history_rows (entry);
GRANT SELECT ON ${here}.app_history, ${here}.app_history_rows TO ${login}, ${tables};

-- At the end of a transaction. What changed nothing is no history.
CREATE FUNCTION ${here}.app_end() RETURNS trigger LANGUAGE plpgsql ${pinned} AS $$ BEGIN
  IF EXISTS (SELECT 1 FROM ${here}.app_history_rows WHERE entry = NEW.id) THEN UPDATE ${here}.app_history SET run = NULL WHERE id = NEW.id; ELSE DELETE FROM ${here}.app_history WHERE id = NEW.id; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER app_end AFTER INSERT ON ${here}.app_history DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ${here}.app_end();

-- The app says who changes something from here on, and waits until nobody else in the app does. The key proves that it is the app, and no statement that the assistant wrote.
CREATE FUNCTION ${here}.app_begin(app_key text, person text, name text, through text, begins boolean) RETURNS bigint LANGUAGE plpgsql ${pinned} AS $$ DECLARE mine bigint; BEGIN
  IF encode(sha256(convert_to(app_key, 'UTF8')), 'hex') IS DISTINCT FROM '${createHash("sha256").update(key).digest("hex")}' THEN RAISE EXCEPTION 'Only the app can call this.'; END IF;
  LOCK TABLE ${here}.app_history IN SHARE UPDATE EXCLUSIVE MODE;
  IF begins OR EXISTS (SELECT 1 FROM ${here}.app_history) THEN INSERT INTO ${here}.app_history (person, name, through) VALUES (app_begin.person, app_begin.name, app_begin.through) RETURNING id INTO mine; END IF;
  RETURN mine;
END $$;

-- On every table. Another program that writes here stands in the history under the name of its login.
CREATE FUNCTION ${here}.app_remember() RETURNS trigger LANGUAGE plpgsql ${pinned} AS $$ DECLARE mine bigint; was json; now_is json; BEGIN
  SELECT id INTO mine FROM ${here}.app_history WHERE run = pg_current_xact_id();
  IF mine IS NULL THEN
    IF NOT EXISTS (SELECT 1 FROM ${here}.app_history) THEN RETURN NULL; END IF;
    IF session_user = ${quoted(database)} THEN RAISE EXCEPTION 'The app keeps app_history by itself, and nobody can write without it.'; END IF;
    INSERT INTO ${here}.app_history (name, through) VALUES (session_user, coalesce(nullif(current_setting('application_name', true), ''), 'Another program')) RETURNING id INTO mine;
  END IF;
  IF TG_OP <> 'INSERT' THEN was := to_json(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN now_is := to_json(NEW); END IF;
  IF TG_OP = 'UPDATE' THEN
    SELECT json_object_agg(key, value) INTO now_is FROM json_each(now_is) WHERE (was -> key)::text IS DISTINCT FROM value::text;
    IF now_is IS NULL THEN RETURN NULL; END IF;
  END IF;
  INSERT INTO ${here}.app_history_rows (entry, in_table, change, before, after) VALUES (mine, TG_TABLE_NAME, CASE TG_OP WHEN 'INSERT' THEN 'added' WHEN 'DELETE' THEN 'removed' ELSE 'changed' END, was, now_is);
  RETURN NULL;
END $$;
CREATE FUNCTION ${here}.app_note(statement text) RETURNS void LANGUAGE plpgsql ${pinned} AS $$ BEGIN
  INSERT INTO ${here}.app_history_rows (entry, in_table, change, after)
    SELECT id, coalesce((regexp_match(statement, '^create\\s+(?:unique\\s+)?index\\s.*?\\son\\s+(?:only\\s+)?"?([^\\s"(]+)', 'i'))[1], (regexp_match(statement, '\\m(?:table|view|index)\\s+(?:if\\s+(?:not\\s+)?exists\\s+)?(?:only\\s+)?"?([^\\s"(]+)', 'i'))[1], ''), 'shaped', to_json(statement) FROM ${here}.app_history WHERE run = pg_current_xact_id();
  IF NOT FOUND AND EXISTS (SELECT 1 FROM ${here}.app_history) THEN RAISE EXCEPTION 'The app keeps app_history by itself, and nobody can write without it.'; END IF;
END $$;
REVOKE ALL ON FUNCTION ${here}.app_end(), ${here}.app_begin(text, text, text, text, boolean), ${here}.app_remember(), ${here}.app_note(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${here}.app_begin(text, text, text, text, boolean) TO ${login};
GRANT EXECUTE ON FUNCTION ${here}.app_remember(), ${here}.app_note(text) TO ${tables};

-- The only way to make and change tables. It sees to it that each has the history on it, and lets nobody take that off.
SET LOCAL ROLE ${tables};
CREATE FUNCTION ${here}.app_shape(statement text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ${here}, pg_temp AS $$
DECLARE
  bare text := regexp_replace(statement, '''([^'']|'''')*''|"([^"]|"")*"', '""', 'g');
  made record;
BEGIN
  IF statement ~ '[\\\\$]' OR statement ~* '\\mapp_(begin|end|note|remember|shape)\\M' OR bare ~ ';|--|/\\*' OR bare ~* '\\m(trigger|owner\\s+to|set\\s+schema|row\\s+level)\\M'
    OR statement !~* '^(create\\s+(or\\s+replace\\s+)?(unique\\s+)?(materialized\\s+)?(table|index|view)|alter\\s+(table|index|view|materialized\\s+view)|drop\\s+(table|index|view|materialized\\s+view))\\M'
  THEN RAISE EXCEPTION 'Only tables, indexes and views can be made, changed and dropped here, one in each statement and without $, \\ and triggers. A column with the name "trigger" needs quotes.'; END IF;
  EXECUTE statement;
  IF EXISTS (SELECT 1 FROM pg_class WHERE relowner = current_user::regrole AND relnamespace <> '${here}'::regnamespace AND relkind IN ('r', 'p', 'v', 'm')) THEN RAISE EXCEPTION 'Everything stays in the schema ${here}.'; END IF;
  FOR made IN SELECT oid::regclass AS name, relkind AS kind, EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = pg_class.oid AND tgname = 'app_remember') AS remembers FROM pg_class WHERE relowner = current_user::regrole AND relkind IN ('r', 'p', 'v', 'm', 'S') LOOP
    IF made.kind = 'S' THEN EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO ${login}', made.name); CONTINUE; END IF;
    IF made.kind IN ('r', 'p') AND NOT made.remembers THEN EXECUTE format('CREATE TRIGGER app_remember AFTER INSERT OR UPDATE OR DELETE ON %s FOR EACH ROW EXECUTE FUNCTION ${here}.app_remember()', made.name); END IF;
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %s TO ${login}', made.name);
  END LOOP;
  PERFORM ${here}.app_note(statement);
END $$;
REVOKE ALL ON FUNCTION ${here}.app_shape(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ${here}.app_shape(text) TO ${login};
RESET ROLE`;
}
