import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { AGENT_NAME_PATTERN, pullStandardAgent } from "@little-stack/littledb/agents/pull";
import { invokingPackageManager, planSetupProject, SETUP_DEFAULTS, type ResolvedSetupOptions, type SetupOptions } from "./setup-plan.js";
import { applySetupPlan, readText, recoverSetup } from "./setup-transaction.js";

type Io = { cwd?: string; stdout?: (text: string) => void | Promise<void>; stderr?: (text: string) => void | Promise<void>; isTTY?: boolean };
export const setupUsage = `Usage: npm create @little-stack@alpha [directory] -- [options]

Target: a directory, or --here for the current directory.
  --here                    Use the current directory as the target
  --template <name>         node (default), next, existing-node, or existing-next
                            Existing templates add Little to the target app
  --littledb                Leave deployed model selection to the LittleDB project
  --agent <name>            Start from an agent made in the LittleDB web app
  --littledb-url <origin>    LittleDB sign-in origin for --agent
  --project <slug>          LittleDB project for --agent
  --workflow                Wire a durable, keyless Workflow example into Harness
  --provider <id>           Harness catalog provider for the live model (default: openai)
  --model <id>              Provider model (defaults to its catalog choice)
  --package-manager <name>  npm, pnpm, or Yarn Classic (default: invoking package manager)
  --route <path>            Chat route (default: api/little/chat)
  --page <path>             Chat page (default: little)
  --plan                    Preview files, dependencies, warnings and conflicts
  --yes                     Apply the preview without an interactive confirmation
  --install                 Install dependencies with lifecycle scripts disabled
  --no-install              Generate only (default in noninteractive mode)
  --allow-native-build      Permit only better-sqlite3's build after --install
  --verify                  Run generated typecheck and deterministic keyless smoke
  --rollback                Recover an interrupted transaction in --here/directory
  --help                    Show this help

Node >=22 and AI SDK 7. No major upgrades, keys, paid provisioning or deployment.
Existing Next: TypeScript App Router with explicit moduleResolution "bundler".
New templates: one repo, agent definitions shared by the CLI and web entrypoint.
Use --littledb for a LittleDB-managed starter; a LittleDB account is required.
Examples:
  npm create @little-stack@alpha my-app -- --template next --workflow --yes --install --allow-native-build --verify
  pnpm create @little-stack@alpha agents --template node --yes --install --verify
  npm create @little-stack@alpha -- --here --template existing-next --plan
`;

type Parsed = { dir?: string; agent?: string; littledbUrl?: string; project?: string; options: Omit<ResolvedSetupOptions, "model" | "packageManager" | "agent"> & Pick<SetupOptions, "model" | "packageManager">; plan: boolean; yes: boolean; install: boolean; verify: boolean; native: boolean; here: boolean; rollback: boolean; explicitTemplate: boolean; noInstall: boolean };
function parseArgs(args: readonly string[]): Parsed {
  const result: Parsed = { options: { ...SETUP_DEFAULTS }, plan: false, yes: false, install: false, verify: false, native: false, here: false, rollback: false, explicitTemplate: false, noInstall: false };
  const fields: Record<string, keyof SetupOptions> = { "--template": "template", "--provider": "provider", "--model": "model", "--package-manager": "packageManager", "--route": "route", "--page": "page" };
  const pullFields = { "--agent": "agent", "--littledb-url": "littledbUrl", "--project": "project" } as const;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const [flag, inline] = arg.split(/=(.*)/s);
    if (Object.hasOwn(pullFields, flag!)) {
      const value = inline ?? args[++i];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
      result[pullFields[flag as keyof typeof pullFields]] = value;
    } else if (Object.hasOwn(fields, flag!)) {
      const value = inline ?? args[++i];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
      (result.options as unknown as Record<string, unknown>)[fields[flag!]!] = value;
      if (flag === "--template") result.explicitTemplate = true;
    } else if (arg === "--here") { result.here = true; }
    else if (arg === "--plan") result.plan = true;
    else if (arg === "--yes" || arg === "-y") result.yes = true;
    else if (arg === "--littledb") result.options.littledb = true;
    else if (arg === "--workflow") result.options.workflow = true;
    else if (arg === "--install") { result.install = true; result.noInstall = false; }
    else if (arg === "--no-install") { result.install = false; result.noInstall = true; }
    else if (arg === "--verify") result.verify = true;
    else if (arg === "--allow-native-build") result.native = true;
    else if (arg === "--rollback") result.rollback = true;
    else if (arg.startsWith("-")) throw new Error(`Unknown create option: ${arg}`);
    else if (result.dir) throw new Error("Provide one target directory.");
    else result.dir = arg;
  }
  if (result.here && result.dir) throw new Error("Choose a directory or --here, not both.");
  if (result.agent !== undefined && !AGENT_NAME_PATTERN.test(result.agent)) throw new Error("Invalid agent name.");
  if (!result.agent && (result.littledbUrl !== undefined || result.project !== undefined)) throw new Error("--littledb-url and --project require --agent.");
  if (!["node", "next", "existing-next", "existing-node"].includes(result.options.template)) throw new Error("Template must be node, next, existing-next, or existing-node.");
  if (result.options.packageManager && !["npm", "pnpm", "yarn"].includes(result.options.packageManager)) throw new Error("Package manager must be npm, pnpm, or yarn.");
  return result;
}

export async function setupCommand(args: readonly string[], io: Io = {}): Promise<number> {
  const out = io.stdout ?? ((text: string) => { process.stdout.write(text); });
  const err = io.stderr ?? ((text: string) => { process.stderr.write(text); });
  try {
    if (args.includes("--help") || args.includes("-h")) {
      await out(setupUsage);
      return 0;
    }
    const parsed = parseArgs(args);
    const tty = io.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    let interactiveInstall = false;
    if (tty && !parsed.yes && !parsed.plan && !parsed.rollback) {
      await out("Little Harness is included. Workflow is optional. Use --littledb for a managed-model starter.\n");
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      try {
        if (!parsed.here && !parsed.dir) parsed.dir = (await readline.question("Project directory [little-app]: ")).trim() || "little-app";
        if (!parsed.explicitTemplate) {
          const answer = (await readline.question("Template: new Next.js app, standalone Node agent, or add to an existing app [next/node/existing-next/existing-node; next]: ")).trim() || "next";
          if (!["node", "next", "existing-next", "existing-node"].includes(answer)) throw new Error("Template must be node, next, existing-next, or existing-node.");
          parsed.options.template = answer as ResolvedSetupOptions["template"];
        }
        parsed.options.workflow = parsed.options.workflow || (await readline.question("Add Little Workflow's durable keyless example? [y/N]: ")).toLowerCase() === "y";
        parsed.options.provider = (await readline.question(`Live provider (any Harness catalog id) [${parsed.options.provider}]: `)).trim() || parsed.options.provider;
        parsed.options.model = (await readline.question(`Live model [${parsed.options.model ?? "catalog default"}]: `)).trim() || parsed.options.model;
        if (!parsed.options.template.startsWith("existing-") && !parsed.options.packageManager) {
          const defaultManager = invokingPackageManager();
          const manager = (await readline.question(`Package manager [npm/pnpm/yarn; ${defaultManager}]: `)).trim();
          if (manager && !["npm", "pnpm", "yarn"].includes(manager)) throw new Error("Package manager must be npm, pnpm, or yarn.");
          if (manager) parsed.options.packageManager = manager as SetupOptions["packageManager"];
        }
        interactiveInstall = true;
      } finally { readline.close(); }
    }
    const root = resolve(io.cwd ?? process.cwd(), parsed.here ? "." : parsed.dir ?? ".");
    if (!parsed.dir && !parsed.here) throw new Error("Provide a project directory or --here. Run npm create @little-stack@alpha -- --help for examples.");
    if (parsed.rollback) {
      const recovery = await recoverSetup(root);
      if (recovery.retained.length) throw new Error(`Rollback preserved edited files: ${recovery.retained.join(", ")}. Recover the remaining journal manually.`);
      if (recovery.status === "nothing-to-recover") {
        await out(`No setup transaction found in ${root}; nothing to recover.\n`);
      } else if (recovery.status === "completed-cleanup") {
        await out("Completed cleanup of the committed setup; generated project files were preserved.\n");
      } else {
        await out("Recovered unchanged CLI-owned files; dependencies, caches and user edits were preserved.\n");
      }
      return 0;
    }
    const agent = parsed.agent;
    const plan = await planSetupProject(root, parsed.options, agent ? {
      name: agent,
      load: () => pullStandardAgent(agent, {
        url: parsed.littledbUrl,
        project: parsed.project,
        interactive: tty && !parsed.yes,
        report: (line) => { void err(`${line}\n`); },
      }),
    } : undefined);
    await out(`${JSON.stringify({ root: plan.root, options: plan.options, files: plan.files.map(f => ({ path: f.path, action: f.before === null ? "create" : "merge", ...(f.path === "package.json" ? { before: f.before && JSON.parse(f.before), after: JSON.parse(f.after) } : {}) })), warnings: plan.warnings, conflicts: plan.conflicts }, null, 2)}\n`);
    if (parsed.plan) return plan.conflicts.length ? 1 : 0;
    if (plan.conflicts.length) throw new Error("No files changed. Resolve the previewed conflicts, then rerun.");
    if (!parsed.yes) {
      if (!tty) throw new Error("No files changed. Noninteractive creation requires --yes to apply or --plan to preview.");
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      try {
        if ((await readline.question("Apply these changes? [y/N]: ")).toLowerCase() !== "y") { await out("Cancelled; no files changed.\n"); return 0; }
        if (interactiveInstall && !parsed.noInstall) parsed.install ||= (await readline.question("Install dependencies with lifecycle scripts disabled? [y/N]: ")).toLowerCase() === "y";
        if (parsed.install && parsed.options.workflow && !parsed.native) parsed.native = (await readline.question("Allow only better-sqlite3's native build? [y/N]: ")).toLowerCase() === "y";
        if (parsed.install) parsed.verify ||= (await readline.question("Run typecheck and keyless smoke? [Y/n]: ")).toLowerCase() !== "n";
      } finally { readline.close(); }
    }
    if (parsed.install && plan.options.workflow && !parsed.native) throw new Error("Workflow install requires explicit --allow-native-build. No files changed; use --no-install to generate only.");
    if (parsed.install) await checkInstallBoundary(root, plan.options.packageManager!);
    await applySetupPlan(plan, { complete: async () => {
      if (parsed.install) {
        const manager = plan.options.packageManager!;
        await run(manager, ["install", "--ignore-scripts", ...(manager === "pnpm" ? ["--no-frozen-lockfile"] : [])], root);
        if (plan.options.workflow) {
          // npm rebuild targets just this named package, also with pnpm's node_modules layout.
          await run("npm", ["rebuild", "better-sqlite3", "--ignore-scripts=false"], root);
        }
      }
      if (parsed.verify) {
        await run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "-p", "tsconfig.little.json"], root);
        await run(process.execPath, [join(root, "node_modules/tsx/dist/cli.mjs"), "scripts/little-smoke.mts"], root, { LITTLE_DEMO: "1" });
      }
    } });
    await out(`${plan.files.length ? "Little project ready" : "Already configured (no file changes)"}. ${parsed.install ? "Dependencies installed. " : "Install dependencies before running. "}${parsed.verify ? "Typecheck and keyless smoke passed. " : ""}See LITTLE.md.\n`);
    return 0;
  } catch (error) { await err(`${error instanceof Error ? error.message : String(error)}\n`); return 1; }
}

async function checkInstallBoundary(root: string, manager: string): Promise<void> {
  let dir = root;
  while (true) {
    const pkgText = await readText(dir, "package.json");
    if (pkgText && JSON.parse(pkgText).workspaces) throw new Error("Automatic install inside a workspace is not supported in this alpha. Use --no-install and install at your workspace root after reviewing the plan.");
    if (await readText(dir, "pnpm-workspace.yaml") !== null) throw new Error("Automatic install inside a pnpm workspace is not supported. Use --no-install, then install at the workspace root.");
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  if (manager === "yarn") {
    if (await readText(root, ".yarnrc.yml") !== null) throw new Error("Yarn Berry/PnP is not supported by the filesystem CLI loader. Use --no-install or a Yarn Classic node_modules project.");
  }
}
async function run(command: string, args: string[], cwd: string, extraEnv: Record<string, string> = {}): Promise<void> {
  await new Promise<void>((accept, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...extraEnv }, shell: false });
    const interrupt = () => child.kill("SIGTERM");
    process.on("SIGINT", interrupt); process.on("SIGTERM", interrupt);
    const cleanup = () => { process.off("SIGINT", interrupt); process.off("SIGTERM", interrupt); };
    child.once("error", error => { cleanup(); reject(error); });
    child.once("exit", (code, signal) => { cleanup(); code === 0 ? accept() : reject(new Error(`${command} ${args.join(" ")} failed (${signal ?? code}). Generated file changes will be rolled back; dependency artifacts are preserved.`)); });
  });
}
