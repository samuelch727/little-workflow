import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import * as contract from "../src/contract.ts";
import { generateWireSchemas, schemaDirectory } from "../src/test/wire-schemas.ts";

const schemas = generateWireSchemas(contract);
await mkdir(schemaDirectory, { recursive: true });
await Promise.all(Array.from(schemas, ([name, json]) => writeFile(new URL(name, schemaDirectory), json)));

// Compile the test generator in memory so it can use the SDK's normal .js specifiers.
const { outputFiles: [redaction] } = await build({
  entryPoints: [fileURLToPath(new URL("../src/test/wire-redaction.ts", import.meta.url))],
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
});
const { generateWireRedaction } = await import(`data:text/javascript;base64,${Buffer.from(redaction.contents).toString("base64")}`);
await writeFile(new URL("../redaction.json", schemaDirectory), generateWireRedaction());
