import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";

/** Everything the app keeps on this computer. Delete the folder to start again. */
export const dataFolder = process.env.DATA_FOLDER ?? "data";

// Next.js builds each route on its own, so the open file is shared through `globalThis`.
const shared = globalThis as typeof globalThis & { appDatabase?: ReturnType<typeof open> };

/**
 * One SQLite file, through Drizzle. The tables are in `schema.ts`. SQLite answers at once, so a query here
 * ends in `.all()`, `.get()` or `.run()`. A hosted database needs its own driver here, its own column types
 * in `schema.ts`, its `provider` in `auth.ts`, and an `await` for each query.
 */
export function db() {
  return shared.appDatabase ??= open(join(dataFolder, "app.sqlite"));
}

function open(file: string) {
  mkdirSync(dirname(file), { recursive: true });
  const client = new DatabaseSync(file, { timeout: 5000 });
  client.exec("PRAGMA journal_mode = WAL");
  const database = drizzle({ client });
  // Brings the tables up to date with the steps in `drizzle/`.
  migrate(database, { migrationsFolder: "drizzle" });
  return database;
}
