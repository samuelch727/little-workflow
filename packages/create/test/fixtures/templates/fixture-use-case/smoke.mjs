import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("runs inside a generated fixture", async () => {
  const manifest = JSON.parse(await readFile("package.json", "utf8"));
  assert.match(manifest.devDependencies["@little-stack/harness"], /^\d+\.\d+\.\d+/);
  assert.equal(await readFile(".gitignore", "utf8"), "node_modules/\n");
});
