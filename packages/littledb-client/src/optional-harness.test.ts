import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

it("imports the built client from a consumer without the Harness or AI SDK peer", () => {
  const root = mkdtempSync(join(tmpdir(), "littledb-no-harness-"));
  try {
    const consumerModules = join(root, "node_modules");
    const sdk = join(consumerModules, "@little-stack", "littledb");
    mkdirSync(sdk, { recursive: true });
    cpSync(new URL("../package.json", import.meta.url), join(sdk, "package.json"));
    cpSync(new URL("../dist", import.meta.url), join(sdk, "dist"), { recursive: true });
    for (const name of ["zod", "esbuild", "typescript"]) {
      symlinkSync(fileURLToPath(new URL(`../node_modules/${name}`, import.meta.url)), join(consumerModules, name), "dir");
    }
    execFileSync(process.execPath, ["--input-type=module", "--eval", `
      import assert from "node:assert/strict";
      import { createLittleDB, littleDBFromEnv } from "@little-stack/littledb";
      assert.throws(() => import.meta.resolve("@little-stack/harness"), { code: "ERR_MODULE_NOT_FOUND" });
      assert.throws(() => import.meta.resolve("ai"), { code: "ERR_MODULE_NOT_FOUND" });
      assert.equal(typeof createLittleDB, "function");
      const db = littleDBFromEnv({}, {});
      const turn = await db.aiSDK({ slug: "desk", bootstrap: { system: "Hello" } }).turn();
      assert.equal(turn.content.system, "Hello");
      await db.shutdown();
    `], { cwd: root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
