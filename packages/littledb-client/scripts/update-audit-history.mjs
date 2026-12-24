// Refresh the CLI's copy of the server's audit sentences and filters.
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const source = process.argv[2];
if (!source) throw new Error("Pass the path to littledb/packages/core/src/audit-history.ts.");
const directory = dirname(source);
for (const name of ["audit-history", "audit-groups"]) {
  const destination = new URL(`../src/cli/${name}.generated.ts`, import.meta.url);
  const header = `// Generated from littledb/packages/core/src/${name}.ts. Keep the audit format in sync.\n`;
  const text = await readFile(join(directory, `${name}.ts`), "utf8");
  await writeFile(destination, header + text.replace('from "./audit-history.js";', 'from "./audit-history.generated.js";'));
}
