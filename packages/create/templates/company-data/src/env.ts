import nextEnv from "@next/env";

export function loadLocalEnv() {
  nextEnv.loadEnvConfig(process.cwd(), false);
}
