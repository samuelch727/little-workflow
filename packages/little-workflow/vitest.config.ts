import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "#workflow-sqlite": fileURLToPath(new URL("./src/event-storage-sqlite.ts", import.meta.url)) },
  },
  test: {
    exclude: ["**/dist/**", "**/node_modules/**"],
    setupFiles: ["./src/test-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    maxWorkers: 4,
  },
});
