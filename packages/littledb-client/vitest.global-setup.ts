import { execFileSync, execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

export default function setup() {
  const options = {
    cwd: fileURLToPath(new URL("./", import.meta.url)),
    stdio: "pipe" as const,
  };

  // Direct Vitest runs can start before the workspace dependencies are built.
  if (
    !existsSync(new URL("../little-harness/dist/index.d.ts", import.meta.url)) ||
    !existsSync(new URL("../little-workflow/dist/index.js", import.meta.url))
  ) {
    execSync('pnpm --filter "@little-stack/littledb^..." run build', options);
  }

  // Build once before any test worker imports or spawns the compiled SDK.
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, ["scripts/prepare-harness-contract.mjs"], options);
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], options);
  execFileSync(process.execPath, ["scripts/prepare-harness-contract.mjs", "--copy-dist"], options);
}
