import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { AGENT_NAME_PATTERN, pullStandardAgent } from "@little-stack/littledb/agents/pull";
import { discoverTemplates, FRAMEWORK_TEMPLATES, isFrameworkTemplate, NATIVE_BUILD_PACKAGE, selectTemplate } from "./bundled-templates.js";
import { planSummary } from "./plan-summary.js";
import { invokingPackageManager, ownVersion, planSetupProject, SETUP_DEFAULTS, useCaseOptions, type SetupOptions } from "./setup-plan.js";
import { applySetupPlan, readText, recoverSetup } from "./setup-transaction.js";

type Io = { templatesRoot?: string; cwd?: string; stdout?: (text: string) => void | Promise<void>; stderr?: (text: string) => void | Promise<void>; isTTY?: boolean };
export const setupUsage = `Usage: npm create @little-stack@alpha [directory] -- [options]
       pnpm create @little-stack@alpha [directory] [options]

Target: a directory, or --here for the current directory.
  --here                    Use the current directory as the target
  --template <name>         node (default), next, existing-next, existing-node,
                            or a bundled use-case template
  --list-templates          List bundled use-case templates without a directory
  --json                    Print --list-templates as JSON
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
  --verify                  Run keyless verification for the selected template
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

type Parsed = {
  dir?: string;
  agent?: string;
  littledbUrl?: string;
  project?: string;
  options: SetupOptions;
  plan: boolean;
  yes: boolean;
  install: boolean;
  verify: boolean;
  native: boolean;
  here: boolean;
  rollback: boolean;
  noInstall: boolean;
  listTemplates: boolean;
  json: boolean;
};
function parseArgs(args: readonly string[]): Parsed {
  const result: Parsed = {
    options: {}, plan: false, yes: false, install: false, verify: false, native: false,
    here: false, rollback: false, noInstall: false, listTemplates: false, json: false,
  };
  const fields: Record<string, keyof SetupOptions> = { "--template": "template", "--provider": "provider", "--model": "model", "--package-manager": "packageManager", "--route": "route", "--page": "page" };
  const pullFields = { "--agent": "agent", "--littledb-url": "littledbUrl", "--project": "project" } as const;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") continue; // npm removes it, and pnpm passes it on.
    const [flag, inline] = arg.split(/=(.*)/s);
    if (Object.hasOwn(pullFields, flag!)) {
      const value = inline ?? args[++i];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
      result[pullFields[flag as keyof typeof pullFields]] = value;
    } else if (Object.hasOwn(fields, flag!)) {
      const value = inline ?? args[++i];
      if (!value || value.startsWith("--")) throw new Error(`${flag} requires a value.`);
      (result.options as unknown as Record<string, unknown>)[fields[flag!]!] = value;
    } else if (arg === "--here") { result.here = true; }
    else if (arg === "--list-templates") result.listTemplates = true;
    else if (arg === "--json") result.json = true;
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
  if (!result.agent && (result.littledbUrl !== undefined || result.project !== undefined)) throw new Error("--littledb-url and --project require --agent.");
  if (result.options.packageManager && !["npm", "pnpm", "yarn"].includes(result.options.packageManager)) throw new Error("Package manager must be npm, pnpm, or yarn.");
  if (result.json && !result.listTemplates) throw new Error("--json requires --list-templates.");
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
    if (parsed.listTemplates) {
      const templates = (await discoverTemplates(io.templatesRoot)).map(template => template.metadata);
      if (parsed.json) await out(`${JSON.stringify(templates, null, 2)}\n`);
      else if (templates.length === 0) await out("No bundled use-case templates in this release.\n");
      else await out(templates.map(template =>
        `${template.name}  ${template.title}${template.status === "preview" ? " (preview)" : ""} — ${template.job}\n`,
      ).join(""));
      return 0;
    }
    let bundled = parsed.options.template ? await selectTemplate(parsed.options.template, io.templatesRoot) : undefined;
    const validateChoice = () => {
      if (bundled) useCaseOptions(bundled, parsed.options, [
        ...(parsed.here ? ["--here"] : []),
        ...(parsed.agent ? ["--agent"] : []),
      ]);
      if (parsed.agent !== undefined && !AGENT_NAME_PATTERN.test(parsed.agent)) throw new Error("Invalid agent name.");
    };
    validateChoice();
    const tty = io.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
    let interactiveInstall = false;
    if (tty && !parsed.yes && !parsed.plan && !parsed.rollback) {
      if (!bundled) await out("Little Harness is included. Workflow is optional. Use --littledb for a managed-model starter.\n");
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      try {
        if (!parsed.here && !parsed.dir) parsed.dir = (await readline.question("Project directory [little-app]: ")).trim() || "little-app";
        if (!parsed.options.template) {
          const templates = await discoverTemplates(io.templatesRoot);
          const names = [...FRAMEWORK_TEMPLATES, ...templates.map(template => template.metadata.name)];
          const choices = ["next", ...names.filter(name => name !== "next")];
          const answer = (await readline.question(`Template: new Next.js app, standalone Node agent, or add to an existing app${templates.length ? " or choose a use case" : ""} [${choices.join("/")}; next]: `)).trim() || "next";
          bundled = templates.find(template => template.metadata.name === answer);
          if (!bundled && !isFrameworkTemplate(answer)) throw new Error(`Unknown template ${JSON.stringify(answer)}. Valid templates: ${names.join(", ")}.`);
          parsed.options.template = answer;
          validateChoice();
        }
        if (!bundled) {
          parsed.options.workflow = parsed.options.workflow || (await readline.question("Add Little Workflow's durable keyless example? [y/N]: ")).toLowerCase() === "y";
          const provider = parsed.options.provider ?? SETUP_DEFAULTS.provider;
          parsed.options.provider = (await readline.question(`Live provider (any Harness catalog id) [${provider}]: `)).trim() || provider;
          parsed.options.model = (await readline.question(`Live model [${parsed.options.model ?? "catalog default"}]: `)).trim() || parsed.options.model;
        }
        if ((bundled || !parsed.options.template.startsWith("existing-")) && !parsed.options.packageManager) {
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
    } : undefined, bundled);
    const settings = bundled && plan.files.length > 0 && plan.options.packageManager === "pnpm" && pnpmStopsAtBuilds() && !await workspaceAbove(root);
    if (settings) plan.warnings.push(`${PNPM_SETTINGS} gets strictDepBuilds: false, so pnpm install does not fail over the build scripts it skips.`);
    const nativeBuild = bundled?.metadata.nativeBuild ?? (parsed.options.workflow ? [NATIVE_BUILD_PACKAGE] : []);
    const verifyCommand = bundled?.metadata.verify;
    // The full list is for tools and for --plan. A person answers a question right after it.
    await out(tty && !parsed.plan ? planSummary(plan) : `${JSON.stringify({ root: plan.root, options: plan.options, files: plan.files.map(f => ({ path: f.path, action: f.before === null ? "create" : "merge", ...(f.path === "package.json" ? { before: f.before && JSON.parse(f.before), after: JSON.parse(f.after) } : {}) })), warnings: plan.warnings, conflicts: plan.conflicts, ...(bundled && { verify: verifyCommand }) }, null, 2)}\n`);
    if (parsed.plan) return plan.conflicts.length ? 1 : 0;
    if (plan.conflicts.length) throw new Error("No files changed. Resolve the previewed conflicts, then rerun.");
    if (!parsed.yes) {
      if (!tty) throw new Error("No files changed. Noninteractive creation requires --yes to apply or --plan to preview.");
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      try {
        if ((await readline.question("Apply these changes? [y/N]: ")).toLowerCase() !== "y") { await out("Cancelled; no files changed.\n"); return 0; }
        if (interactiveInstall && !parsed.noInstall) parsed.install ||= (await readline.question("Install dependencies with lifecycle scripts disabled? [y/N]: ")).toLowerCase() === "y";
        if (parsed.install && nativeBuild.length && !parsed.native) parsed.native = (await readline.question(`Allow only ${nativeBuild.join(", ")}'s native build? [y/N]: `)).toLowerCase() === "y";
        if (parsed.install) parsed.verify ||= (await readline.question(verifyCommand ? `Run keyless verification (${verifyCommand})? [Y/n]: ` : "Run typecheck and keyless smoke? [Y/n]: ")).toLowerCase() !== "n";
      } finally { readline.close(); }
    }
    if (parsed.install && nativeBuild.length && !parsed.native) {
      const reason = bundled ? `Template ${bundled.metadata.name} install requires explicit --allow-native-build for ${nativeBuild.join(", ")}.` : "Workflow install requires explicit --allow-native-build.";
      throw new Error(`${reason} No files changed; use --no-install to generate only.`);
    }
    if (parsed.install) await checkInstallBoundary(root, plan.options.packageManager);
    await applySetupPlan(plan, { complete: async () => {
      if (parsed.install) {
        const manager = plan.options.packageManager;
        await run(manager, ["install", "--ignore-scripts", ...(manager === "pnpm" ? ["--no-frozen-lockfile"] : [])], root);
        if (nativeBuild.length) {
          // npm rebuild targets just these named packages, also with pnpm's node_modules layout.
          await run("npm", ["rebuild", ...nativeBuild, "--ignore-scripts=false"], root);
        }
      }
    }, ...parsed.verify && { verify: async () => {
      if (verifyCommand) {
        // This command comes from the shipped template, with no user input interpolated.
        await run(verifyCommand, [], root, { LITTLE_DEMO: "1" }, true);
      } else {
        await run(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "-p", "tsconfig.little.json"], root);
        await run(process.execPath, [join(root, "node_modules/tsx/dist/cli.mjs"), "scripts/little-smoke.mts"], root, { LITTLE_DEMO: "1" });
      }
    } } });
    if (settings) await allowSkippedBuilds(root);
    await out(`${plan.files.length ? `Little project ready, made with @little-stack/create ${ownVersion()}` : "Already configured (no file changes)"}. ${parsed.install ? "Dependencies installed. " : "Install dependencies before running. "}${parsed.verify ? (bundled ? "Keyless verification passed. " : "Typecheck and keyless smoke passed. ") : ""}See ${bundled ? "README.md" : "LITTLE.md"}.\n`);
    // Only a folder that is deployed to LittleDB has a policy.md that its reviewer reads.
    const agentFile = "littledb" in plan.options && plan.options.littledb ? plan.files.find(file => file.path.endsWith("/agent.ts"))?.path : undefined;
    const policy = agentFile?.replace(/agent\.ts$/, "policy.md");
    if (policy && !plan.files.some(file => file.path === policy)) {
      await out(`Written rules, such as a refund policy? Save them as ${policy}. After a deploy, LittleDB's reviewer follows them.\n`);
    }
    return 0;
  } catch (error) { await err(`${error instanceof Error ? error.message : String(error)}\n`); return 1; }
}

const PNPM_SETTINGS = "pnpm-workspace.yaml";

/** From version 11, pnpm ends every install with an error when it skips a build script. Earlier versions only say so. */
const pnpmStopsAtBuilds = () => Number(/^pnpm\/(\d+)/.exec(process.env.npm_config_user_agent ?? "")?.[1]) >= 11;

/** Written after the install, because pnpm adds settings of its own to this file. No script runs that did not run before. */
async function allowSkippedBuilds(root: string): Promise<void> {
  const settings = await readText(root, PNPM_SETTINGS) ?? "";
  if (!/^strictDepBuilds:/m.test(settings)) await writeFile(join(root, PNPM_SETTINGS), `strictDepBuilds: false\n${settings}`);
}

async function workspaceAbove(root: string): Promise<"npm" | "pnpm" | undefined> {
  for (let dir = root; ; dir = dirname(dir)) {
    const pkgText = await readText(dir, "package.json");
    if (pkgText && JSON.parse(pkgText).workspaces) return "npm";
    const settings = await readText(dir, PNPM_SETTINGS);
    // A project's own file can hold only settings.
    if (settings !== null && (dir !== root || /^packages:/m.test(settings))) return "pnpm";
    if (dirname(dir) === dir) return undefined;
  }
}

async function checkInstallBoundary(root: string, manager: string): Promise<void> {
  const workspace = await workspaceAbove(root);
  if (workspace === "npm") throw new Error("Automatic install inside a workspace is not supported in this alpha. Use --no-install and install at your workspace root after reviewing the plan.");
  if (workspace === "pnpm") throw new Error("Automatic install inside a pnpm workspace is not supported. Use --no-install, then install at the workspace root.");
  if (manager === "yarn") {
    if (await readText(root, ".yarnrc.yml") !== null) throw new Error("Yarn Berry/PnP is not supported by the filesystem CLI loader. Use --no-install or a Yarn Classic node_modules project.");
  }
}
async function run(command: string, args: string[], cwd: string, extraEnv: Record<string, string> = {}, shell = false): Promise<void> {
  await new Promise<void>((accept, reject) => {
    const child = spawn(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...extraEnv }, shell });
    const interrupt = () => child.kill("SIGTERM");
    process.on("SIGINT", interrupt); process.on("SIGTERM", interrupt);
    const cleanup = () => { process.off("SIGINT", interrupt); process.off("SIGTERM", interrupt); };
    child.once("error", error => { cleanup(); reject(error); });
    child.once("exit", (code, signal) => { cleanup(); code === 0 ? accept() : reject(new Error(`${command} ${args.join(" ")} failed (${signal ?? code}). Generated file changes will be rolled back; dependency artifacts are preserved.`)); });
  });
}
