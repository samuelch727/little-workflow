import { readFileSync } from "node:fs";

export const { version: littledbPackageVersion } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { version: string };

/** A copyable command for the same installed package, never the unrelated unscoped package. */
export function commandHint(command: string, legacy = false): string {
  const executable = legacy
    ? "littledb-agents"
    : process.env.npm_command === "dlx"
      ? `pnpm dlx @little-stack/littledb@${littledbPackageVersion}`
      : process.env.npm_command === "exec"
        ? `npx @little-stack/littledb@${littledbPackageVersion}`
        : "littledb";
  return `${executable} ${command}`;
}

export function privateAgentOpening(agent: string): string {
  return commandHint(`settings set ${agent} --users anonymous --allowed-origins '["https://app.example"]'`);
}
