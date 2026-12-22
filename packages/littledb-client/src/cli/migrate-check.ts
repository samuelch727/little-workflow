import { realpath, stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { isAbsolute, join, resolve } from "node:path";
import { parseArgs, parseEnv } from "node:util";
import { AGENT_ENTRY_FILES } from "../agents/bundle/index.js";
import { NAME_PATTERN } from "../agents/protocol.js";
import { safeMessage } from "../network-diagnostics.js";
import {
  defaultTraceWaitMs, liveCheckIds, liveChecks, validTraceId,
  type LiveCheckId, type LiveOptions, type MigrationLiveDependencies,
} from "./migrate-check-live.js";
import { localMigrationDependencies } from "./migrate-check-local.js";
import { inside, migrationCheckRoot } from "./migrate-files.js";
import { appendCheckHistory } from "./migrate-history.js";

export type ParityCase = {
  id: string;
  input: string | { messages: unknown[] };
  expected: {
    output: string;
    toolCalls?: { name: string; input: unknown }[];
  };
  note?: string;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isParityCase(value: unknown): value is ParityCase {
  if (!record(value) || typeof value.id !== "string" || !value.id.trim()) return false;
  const { input, expected, note } = value;
  if (typeof input !== "string" && !(record(input) && Array.isArray(input.messages))) return false;
  if (!record(expected) || typeof expected.output !== "string") return false;
  const calls = expected.toolCalls;
  return (note === undefined || typeof note === "string") && (
    calls === undefined || (Array.isArray(calls) && calls.every((call) => (
      record(call) && typeof call.name === "string" && call.name.trim() !== "" && Object.hasOwn(call, "input")
    )))
  );
}

/** Parse the contents of littledb-migration/parity.jsonl without running any case. */
export function parseParityFile(contents: string): ParityCase[] {
  if (contents === "") return [];
  const lines = contents.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line, index) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new Error(`Parity line ${index + 1} is not valid JSON.`);
    }
    if (!isParityCase(value)) throw new Error(`Parity line ${index + 1} does not match the parity case format.`);
    return value;
  });
}

export const migrationCheckCodes = [
  "build_failed",
  "build_warning",
  "deployment_failed",
  "deployment_mismatch",
  "deployment_read_failed",
  "few_cases",
  "invalid_parity",
  "invalid_tracing_key",
  "live_check_failed",
  "live_unavailable",
  "local_check_failed",
  "local_connectors",
  "needs_flag",
  "no_deployment",
  "no_entry",
  "no_instructions",
  "no_login",
  "no_parity",
  "no_reply",
  "no_smoke_script",
  "no_trace_id",
  "no_tracing_key",
  "no_tsconfig",
  "no_tsx",
  "no_turn",
  "no_typescript",
  "production_branch",
  "signed_user_required",
  "smoke_failed",
  "trace_missing",
  "trace_mode",
  "trace_read_failed",
  "trace_version_mismatch",
  "turn_failed",
  "type_errors",
  "unexpected_tools",
] as const;
export type MigrationCheckCode = (typeof migrationCheckCodes)[number];
export type Outcome = { detail: string; fix?: string } & (
  | { status: "pass"; code?: never }
  | { status: "warn" | "fail" | "skip"; code: MigrationCheckCode }
);
type Environment = Readonly<Record<string, string | undefined>>;
type RunOptions = { cwd: string; env: Environment };
export type MigrationDependencies = {
  cwd: string;
  env: Environment;
  home: string;
  node: string;
  now: () => number;
  fileKind: (path: string) => Promise<"file" | "directory" | undefined>;
  readText: (path: string) => Promise<string | undefined>;
  run: (command: string, args: readonly string[], options: RunOptions) => Promise<{ code: number; output: string }>;
  bundle: (options: RunOptions) => Promise<{ tools: number; skills: number; warnings: readonly string[] }>;
  live?: MigrationLiveDependencies;
};

type Context = MigrationDependencies & { folder: string; projectEnv: Environment; redact: (value: string) => Promise<string> };
type Check = (context: Context) => Promise<Outcome[]>;

const checkFolder: Check = async ({ folder, fileKind }) => {
  for (const entry of AGENT_ENTRY_FILES) {
    if (await fileKind(join(folder, entry)) === "file") {
      return [{ status: "pass", detail: `Found ${entry}.` }];
    }
  }
  return [{ status: "fail", code: "no_entry", detail: "No supported agent entry file.", fix: "Add agent.ts with a default export from createHarness(...)." }];
};

const checkInstructions: Check = async ({ folder, readText }) => {
  const instructions = await readText(join(folder, "instructions.md"));
  return instructions?.trim()
    ? [{ status: "pass", detail: "instructions.md contains instructions." }]
    : [{ status: "warn", code: "no_instructions", detail: "instructions.md is missing or empty.", fix: "Write the agent's instructions in instructions.md." }];
};

const rerunBuild = "littledb migrate check --run-project --only build";
const buildFix = `Fix the reported agent configuration or import and rerun ${rerunBuild}.`;
const checkBuild: Check = async ({ folder, projectEnv, bundle, redact }) => {
  try {
    const { tools, skills, warnings } = await bundle({ cwd: folder, env: { ...projectEnv, LITTLE_DEMO: "1" } });
    const result: Outcome[] = [{ status: "pass", detail: `Bundled ${tools} ${tools === 1 ? "tool" : "tools"} and ${skills} ${skills === 1 ? "skill" : "skills"}.` }];
    for (const warning of warnings) {
      result.push({ status: "warn", code: "build_warning", detail: await redact(warning), fix: `Address the warning and rerun ${rerunBuild}.` });
    }
    return result;
  } catch (error) {
    return [{ status: "fail", code: "build_failed", detail: await redact(error instanceof Error ? error.message : String(error)), fix: buildFix }];
  }
};

const checkConnectors: Check = async ({ folder, fileKind }) => (
  await fileKind(join(folder, "connectors")) === "directory"
    ? [{ status: "warn", code: "local_connectors", detail: "Managed deploys leave connectors/ on your server.", fix: "Run those connectors on your server and call them from the managed agent over HTTP or MCP." }]
    : [{ status: "pass", detail: "No connectors/ directory." }]
);

function diagnostic(output: string, end: "first" | "last"): string {
  const lines = output.trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return (end === "first" ? lines.slice(0, 5) : lines.slice(-5)).join(" | ");
}

const checkTypecheck: Check = async ({ folder, projectEnv, fileKind, run, node, redact }) => {
  let config = "tsconfig.little.json";
  if (await fileKind(join(folder, config)) !== "file") {
    config = "tsconfig.json";
    if (await fileKind(join(folder, config)) !== "file") {
      return [{ status: "skip", code: "no_tsconfig", detail: "No project tsconfig." }];
    }
  }
  const tsc = join(folder, "node_modules", "typescript", "bin", "tsc");
  if (await fileKind(tsc) !== "file") {
    return [{ status: "skip", code: "no_typescript", detail: "Local TypeScript is missing.", fix: "Install the project's dev dependencies." }];
  }
  const result = await run(node, [tsc, "--noEmit", "-p", config], { cwd: folder, env: projectEnv });
  return result.code === 0
    ? [{ status: "pass", detail: `TypeScript passed using ${config}.` }]
    : [{ status: "fail", code: "type_errors", detail: diagnostic(await redact(result.output), "first") || "TypeScript exited unsuccessfully.", fix: `Fix the errors reported by tsc --noEmit -p ${config}.` }];
};

const checkSmoke: Check = async ({ folder, projectEnv, fileKind, run, node, redact }) => {
  const script = "scripts/little-smoke.mts";
  if (await fileKind(join(folder, script)) !== "file") {
    return [{ status: "skip", code: "no_smoke_script", detail: "No scripts/little-smoke.mts.", fix: "Use create-little-stack to generate a keyless smoke script." }];
  }
  const tsx = join(folder, "node_modules", "tsx", "dist", "cli.mjs");
  if (await fileKind(tsx) !== "file") {
    return [{ status: "fail", code: "no_tsx", detail: "Local tsx is missing.", fix: "Install the project's dev dependencies, including tsx." }];
  }
  const result = await run(node, [tsx, script], { cwd: folder, env: { ...projectEnv, LITTLE_DEMO: "1" } });
  return result.code === 0
    ? [{ status: "pass", detail: "Smoke script passed with LITTLE_DEMO=1." }]
    : [{ status: "fail", code: "smoke_failed", detail: diagnostic(await redact(result.output), "last") || "The smoke script exited unsuccessfully.", fix: "Fix scripts/little-smoke.mts to pass in keyless demo mode." }];
};

const checkLogin = async ({ env, home, readText }: Pick<MigrationDependencies, "env" | "home" | "readText">): Promise<Outcome[]> => {
  if (env.LITTLEDB_MANAGEMENT_KEY?.trim()) {
    return [{ status: "pass", detail: "LITTLEDB_MANAGEMENT_KEY is set." }];
  }
  const saved = await readText(join(home, ".config", "littledb", "config.json"));
  if (saved !== undefined) {
    try {
      const login: unknown = JSON.parse(saved);
      if (record(login) && typeof login.url === "string" && login.url && typeof login.key === "string" && /^ldbm_\S+$/.test(login.key)) {
        return [{ status: "pass", detail: "Found a saved LittleDB sign-in." }];
      }
    } catch { /* A corrupt config requires a new sign-in. */ }
  }
  return [{ status: "fail", code: "no_login", detail: "No LittleDB terminal sign-in.", fix: "Run littledb login." }];
};

async function dotenv({ folder, readText }: Pick<Context, "folder" | "readText">, file: string) {
  const contents = await readText(join(folder, file));
  return { contents, values: contents === undefined ? {} : parseEnv(contents) };
}

const checkTracingKey: Check = async (context) => {
  const { env } = context;
  const key = env.LITTLEDB_API_KEY ?? (await dotenv(context, ".env.local")).values.LITTLEDB_API_KEY ?? (await dotenv(context, ".env")).values.LITTLEDB_API_KEY;
  if (!key) return [{ status: "skip", code: "no_tracing_key", detail: "LITTLEDB_API_KEY is unset. Only apps sending their own traces need it." }];
  if (/^ldb_\S+$/.test(key)) return [{ status: "pass", detail: "LITTLEDB_API_KEY has the project key prefix ldb_." }];
  return [{ status: "fail", code: "invalid_tracing_key", detail: key.startsWith("ldbm_")
    ? "LITTLEDB_API_KEY has the management key prefix ldbm_."
    : "LITTLEDB_API_KEY does not have a valid project key format.", fix: "Set LITTLEDB_API_KEY to a project API key with the ldb_ prefix." }];
};

const checkParity: Check = async ({ folder, readText }) => {
  const file = "littledb-migration/parity.jsonl";
  const contents = await readText(join(folder, file));
  if (contents === undefined) return [{ status: "skip", code: "no_parity", detail: `No ${file}.` }];
  let count;
  try {
    count = parseParityFile(contents).length;
  } catch (error) {
    return [{ status: "fail", code: "invalid_parity", detail: (error as Error).message, fix: `Correct the named line in ${file}.` }];
  }
  return count >= 5
    ? [{ status: "pass", detail: `Validated ${count} parity cases.` }]
    : [{ status: "warn", code: "few_cases", detail: `Found ${count} valid parity ${count === 1 ? "case" : "cases"}. Aim for at least 5.`, fix: `Record at least 5 old-agent inputs and expected outputs in ${file}.` }];
};

const checks = {
  folder: checkFolder,
  instructions: checkInstructions,
  build: checkBuild,
  connectors: checkConnectors,
  typecheck: checkTypecheck,
  smoke: checkSmoke,
  login: checkLogin,
  "tracing-key": checkTracingKey,
  parity: checkParity,
} satisfies Record<string, Check>;
type LocalCheckId = keyof typeof checks;
type CheckId = LocalCheckId | LiveCheckId;
type CheckResult = { id: CheckId } & Outcome & { ms: number };
export const migrationCheckIds = [...Object.keys(checks) as LocalCheckId[], ...liveCheckIds] as const;
const projectChecks = new Set<LocalCheckId>(["build", "typecheck", "smoke"]);
const isLiveCheck = (id: CheckId): id is LiveCheckId => !Object.hasOwn(checks, id);
const flags = "[folder] [--json] [--only <id,id>] [--run-project] [--live (--branch <name> | --trace <id>) [--agent <name>] [--message <text>] [--wait <seconds>]]";
export const migrationCheckUsage = [`migrate check ${flags}`, `doctor ${flags}`] as const;
const projectPermissions = "Project code can read or write files and use your network permissions.";
const usage = `${migrationCheckUsage.map((line) => `littledb ${line}`).join("\n")}\nChecks: ${migrationCheckIds.join(", ")}.\n--run-project runs selected build, typecheck and smoke checks in a trusted project. ${projectPermissions}\n--live checks a deployment or trace. A branch turn sends one message and the project pays for the model call. --wait sets the trace wait in positive seconds.`;

// Pass ordinary runtime settings without credentials, proxy URLs or preload hooks.
const projectSettingNames = new Set([
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "TMPDIR", "TEMP", "TMP", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TZ", "NODE_ENV",
]);

function projectEnvironment(env: Environment): Environment {
  const names = Object.keys(env).filter((name) => projectSettingNames.has(name.toUpperCase()));
  return Object.fromEntries(names.map((name) => [name, env[name]]));
}

export function diagnosticRedactor(
  context: Pick<Context, "folder" | "env" | "readText">,
  sanitize: (value: string, secrets: readonly string[]) => string = safeMessage,
) {
  let secrets: Promise<string[]> | undefined;
  return async (value: string) => {
    secrets ??= (async () => {
      // Only inspect value sources when an external diagnostic needs sanitizing.
      const environment = Object.entries(context.env)
        .filter(([name]) => /key|token|secret|password|credential/i.test(name))
        .map(([, value]) => value);
      for (const file of [".env.local", ".env"]) {
        const { contents, values } = await dotenv(context, file).catch(() => ({ contents: undefined, values: {} }));
        environment.push(...Object.values(values), ...(contents?.split(/\r?\n/).map((line) => line.trim()) ?? []));
      }
      return [...new Set(environment.filter((value): value is string => Boolean(value)))].sort((a, b) => b.length - a.length);
    })();
    return sanitize(value, await secrets)
      .replace(/\b(?:ldbm_|ldbak_|ldbgk_|ldb_)[A-Za-z0-9_-]+/g, "[redacted]");
  };
}

const marks = { pass: "✓", warn: "!", fail: "✗", skip: "–" };
function oneLine(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

export async function runMigrationCheck(
  command: "migrate" | "doctor",
  args: string[],
  out: (line: string) => void,
  err: (line: string) => void,
  dependencies?: MigrationDependencies,
): Promise<0 | 1 | 2> {
  if (command === "migrate" && args[0] === "check") args = args.slice(1);
  else if (command === "migrate" && !(args.length === 1 && (args[0] === "--help" || args[0] === "-h"))) {
    err(`Use littledb migrate check.\n${usage}`);
    return 2;
  }
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: {
      json: { type: "boolean" }, only: { type: "string" }, "run-project": { type: "boolean" }, help: { type: "boolean", short: "h" },
      live: { type: "boolean" }, branch: { type: "string" }, trace: { type: "string" },
      agent: { type: "string" }, message: { type: "string" }, wait: { type: "string" },
    } });
  } catch {
    err(`Invalid migration check arguments.\n${usage}`);
    return 2;
  }
  if (parsed.values.help) {
    out(usage);
    return 0;
  }
  if (parsed.positionals.length > 1) {
    err(`Specify one folder at most.\n${usage}`);
    return 2;
  }
  const selected = parsed.values.only?.split(",").map((id) => id.trim());
  if (selected?.some((id) => !migrationCheckIds.some((check) => check === id))) {
    err(`Unknown check in --only.\n${usage}`);
    return 2;
  }
  const { live, branch, trace, agent, message, wait } = parsed.values;
  const waitMs = wait === undefined ? defaultTraceWaitMs : Math.ceil(Number(wait) * 1_000);
  const liveFlagError = !live && [branch, trace, agent, message, wait].some((value) => value !== undefined)
    ? "--branch, --trace, --agent, --message and --wait require --live."
    : live && (branch === undefined) === (trace === undefined)
      ? "--live requires exactly one of --branch and --trace."
      : undefined;
  if (liveFlagError !== undefined) {
    err(`${liveFlagError}\n${usage}`);
    return 2;
  }
  if ((branch !== undefined && !NAME_PATTERN.test(branch)) || (agent !== undefined && !NAME_PATTERN.test(agent)) ||
      (trace !== undefined && !validTraceId(trace)) || (message !== undefined && !message.trim()) ||
      (wait !== undefined && (!/^\d+(?:\.\d+)?$/.test(wait) || !Number.isSafeInteger(waitMs) || waitMs <= 0))) {
    err(`Invalid --branch, --agent, --trace, --message or --wait value.\n${usage}`);
    return 2;
  }
  if (branch !== undefined && selected?.includes("trace") && !selected.includes("turn")) {
    err(`A branch trace check requires turn in --only.\n${usage}`);
    return 2;
  }
  const deps = dependencies ?? localMigrationDependencies(performance.now.bind(performance));
  let folder = resolve(deps.cwd, parsed.positionals[0] ?? ".");
  const trustedRoot = deps.env[migrationCheckRoot];
  if (trustedRoot !== undefined) {
    // Honor the local-only boundary even if the live-check lane adds this option to the parser.
    if ("live" in parsed.values && parsed.values.live === true) {
      err("The migration agent's launcher runs local checks only. Run live checks yourself.");
      return 2;
    }
    const target = await realpath(folder).catch(() => undefined);
    if (!isAbsolute(trustedRoot) || await realpath(trustedRoot).catch(() => undefined) !== trustedRoot
        || !target || !inside(trustedRoot, target) || !(await stat(target).catch(() => undefined))?.isDirectory()) {
      err("Choose an existing folder inside the trusted migration project.");
      return 2;
    }
    folder = target;
  }
  const selectedIds = migrationCheckIds.filter((id) => !selected || selected.includes(id));
  const runProject = parsed.values["run-project"];
  const executionChecks = selectedIds.filter((id) => !isLiveCheck(id) && projectChecks.has(id));
  const projectEnv = runProject && executionChecks.length ? projectEnvironment(deps.env) : {};
  if (runProject && executionChecks.length) {
    err(`Project execution enabled for ${executionChecks.join(", ")}. ${projectPermissions}`);
  }
  const context: Context = { ...deps, folder, projectEnv, redact: diagnosticRedactor({ ...deps, folder }) };
  const liveOptions: LiveOptions | undefined = branch !== undefined
    ? { branch, waitMs, ...(agent === undefined ? {} : { agent }), ...(message === undefined ? {} : { message }) }
    : trace !== undefined ? { trace, waitMs } : undefined;
  const activeLiveChecks = liveOptions && deps.live
    ? liveChecks(liveOptions, { ...deps.live, folder, folderArgument: parsed.positionals[0] ?? ".", now: deps.now, redact: context.redact })
    : undefined;
  let loginResult: ReturnType<typeof checkLogin> | undefined;
  const login = () => loginResult ??= checkLogin(context);
  let announced = false;
  const liveOutcome = async (id: LiveCheckId): Promise<Outcome> => {
    if (!(await login()).some(({ status }) => status === "pass")) {
      return { status: "skip", code: "no_login", detail: "Live checks require a LittleDB terminal sign-in.", fix: "Run littledb login." };
    }
    if (!activeLiveChecks) return { status: "fail", code: "live_unavailable", detail: "The live transport is unavailable." };
    if (!announced && (branch !== undefined || id === "trace")) {
      err(branch === undefined
        ? "Live verification will read the specified trace. No model call is needed."
        : selectedIds.includes("turn")
          ? "Live verification will send one message to the selected branch. The project pays for the model call."
          : "Live verification will read the selected branch deployment. No model call is needed.");
      announced = true;
    }
    return activeLiveChecks[id]();
  };
  const results: CheckResult[] = [];
  for (const id of selectedIds) {
    if (!live && isLiveCheck(id)) {
      results.push({ id, status: "skip", code: "needs_flag", detail: "Live checks require --live.", ms: 0 });
      continue;
    }
    if (!runProject && !isLiveCheck(id) && projectChecks.has(id)) {
      results.push({ id, status: "skip", code: "needs_flag", detail: "Project execution requires --run-project.", fix: `For a trusted project, rerun littledb migrate check --run-project --only ${id}.`, ms: 0 });
      continue;
    }
    const started = deps.now();
    let outcomes: Outcome[];
    try {
      outcomes = isLiveCheck(id) ? [await liveOutcome(id)] : id === "login" ? await login() : await checks[id](context);
    } catch {
      if (isLiveCheck(id)) {
        outcomes = [{ status: "fail", code: "live_check_failed", detail: "Could not complete the live check. Review the terminal sign-in and the selected target." }];
      } else {
        const runFlag = projectChecks.has(id) ? " --run-project" : "";
        outcomes = [{ status: "fail", code: "local_check_failed", detail: "Could not read the required local files or start the check.", fix: `Check local file access and rerun littledb migrate check${runFlag} --only ${id}.` }];
      }
    }
    const ms = Math.max(0, Math.round(deps.now() - started));
    for (const outcome of outcomes) results.push({ id, ...outcome, ms });
  }
  await appendCheckHistory(trustedRoot ?? deps.cwd, results);
  const ok = results.every(({ status }) => status !== "fail");
  if (parsed.values.json) {
    out(JSON.stringify({ ok, version: 1, folder, checks: results }, null, 2));
  } else {
    for (const { id, status, detail, fix } of results) {
      out(`${marks[status]} ${id} ${oneLine(detail)}`);
      if (fix !== undefined) out(`  Fix: ${oneLine(fix)}`);
    }
  }
  return ok ? 0 : 1;
}
