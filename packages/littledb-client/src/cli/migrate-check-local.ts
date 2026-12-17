import { spawn, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import type { Readable } from "node:stream";
import type { MigrationDependencies } from "./migrate-check.js";

const bundler = new URL("../agents/bundle/index.js", import.meta.url).href;

function missing(error: unknown) {
  return ["ENOENT", "ENOTDIR", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "");
}

const fileKind: MigrationDependencies["fileKind"] = async (path) => {
  const info = await stat(path).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  if (info?.isFile()) return "file";
  if (info?.isDirectory()) return "directory";
};

const readText: MigrationDependencies["readText"] = async (path) => {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch((error: unknown) => {
    if (!missing(error)) throw error;
  });
  if (!file) return undefined;
  try {
    if ((await file.stat()).isFile()) return await file.readFile("utf8");
  } finally {
    await file.close();
  }
};

const marker = "LITTLEDB_MIGRATION_BUILD_RESULT ";
const bundleScript = `
const { bundleAgent } = await import(${JSON.stringify(bundler)});
let result;
try {
  const { manifest, warnings } = await bundleAgent(process.cwd());
  result = { tools: manifest.tools.length, skills: manifest.skills.length, warnings };
} catch (error) {
  result = { error: error instanceof Error ? error.message : String(error) };
  process.exitCode = 1;
}
process.stdout.write("\\n" + ${JSON.stringify(marker)} + JSON.stringify(result) + "\\n");
`;

type SpawnProject = (
  command: string,
  args: readonly string[],
  options: SpawnOptionsWithStdioTuple<"ignore", "pipe", "pipe">,
) => {
  stdout: Readable;
  stderr: Readable;
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "close", listener: (code: number | null) => void): void;
};

export function localMigrationDependencies(now: () => number, spawnChild: SpawnProject = spawn): MigrationDependencies {
  const run = (command: string, args: readonly string[], { cwd, env }: Parameters<MigrationDependencies["run"]>[2]) => (
    new Promise<{ code: number; output: string; stdout: string }>((resolve, reject) => {
      const child = spawnChild(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      let stdout = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => { output += text; stdout += text; });
      child.stderr.setEncoding("utf8").on("data", (text: string) => { output += text; });
      child.once("error", reject);
      child.once("close", (code) => resolve({ code: code ?? 1, output, stdout }));
    })
  );
  const bundle: MigrationDependencies["bundle"] = async (options) => {
    const { code, stdout } = await run(process.execPath, ["--input-type=module", "--eval", bundleScript], options);
    const report = stdout.split("\n").reverse().find((line) => line.startsWith(marker));
    const result = report ? JSON.parse(report.slice(marker.length)) as { error?: string; tools?: number; skills?: number; warnings?: string[] } : undefined;
    if (code !== 0) throw new Error(result?.error ?? "The agent build exited before reporting a result.");
    if (typeof result?.tools !== "number" || typeof result.skills !== "number" || !Array.isArray(result.warnings) || !result.warnings.every((value) => typeof value === "string")) {
      throw new Error("The agent build did not report a bundle manifest.");
    }
    return { tools: result.tools, skills: result.skills, warnings: result.warnings };
  };
  return { cwd: process.cwd(), env: process.env, home: homedir(), node: process.execPath, now, fileKind, readText, run, bundle };
}
