import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  agentArguments, agentPrompt, detectAgents, executableLookup, gitPathState, projectAgentConfig,
  runLocalAgent, sameExecutable, withMigrationCheckLauncher, type RunAgent,
} from "./migrate-agents.js";
import { migrationCheckUsage } from "./migrate-check.js";
import {
  agents, detectStack, directory, gitRoot, installSkills, invocation, MigrationError, migrationReportUsage, packedSkill,
  readPackedSkill, type Agent,
} from "./migrate-files.js";
import { summarizeEvent, usageSummary, withMigrationLog } from "./migrate-log.js";

export const migrationUsage = [
  "migrate [folder] [--agent claude|codex|all] [--force] [--json]",
  "migrate [folder] --run --agent claude|codex --trust-project [--yes] [--continue [--say <text>]] [--force]",
  migrationReportUsage,
] as const;

const help = [...migrationUsage, migrationCheckUsage[0]].map(command => `littledb ${command}`).join("\n") +
  "\nSet up the bundled migration skill, or start your signed-in local agent. " +
  "--trust-project consents to project-controlled configuration, hooks and code. --yes only confirms launch.";

const installationLinks = {
  claude: "Claude Code: https://code.claude.com/docs/en/setup",
  codex: "Codex: https://developers.openai.com/codex/cli",
};

type Writer = (line: string) => void;
export type MigrationLauncherDependencies = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  skill: string;
  checkLauncher: { home: string; entry: string };
  confirm: (() => Promise<boolean>) | undefined;
  run: RunAgent;
};

async function confirmLaunch() {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  const cancel = new AbortController();
  prompt.once("SIGINT", () => cancel.abort());
  prompt.once("close", () => cancel.abort());
  try {
    return /^y(?:es)?$/i.test((await prompt.question("Start the coding agent? [y/N] ", { signal: cancel.signal })).trim());
  } catch {
    return false;
  } finally {
    prompt.close();
  }
}

function defaults(): MigrationLauncherDependencies {
  return {
    cwd: process.cwd(), env: process.env, skill: packedSkill, run: runLocalAgent,
    checkLauncher: { home: homedir(), entry: fileURLToPath(new URL("../cli.js", import.meta.url)) },
    confirm: process.stdin.isTTY && process.stderr.isTTY ? confirmLaunch : undefined,
  };
}

function argumentsFor(argv: string[]) {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      agent: { type: "string" }, force: { type: "boolean" }, json: { type: "boolean" },
      run: { type: "boolean" }, "trust-project": { type: "boolean" }, continue: { type: "boolean" },
      say: { type: "string" }, yes: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  const { values, positionals } = parsed;
  const agent = values.agent;
  if (positionals.length > 1 || (agent !== undefined && agent !== "all" && !isAgent(agent))
    || (values.run ? !isAgent(agent) || values.json || (values.say !== undefined && !values.continue)
      : values.continue || values.say !== undefined || values.yes || values["trust-project"])) {
    throw new Error();
  }
  return { ...values, folder: positionals[0] ?? ".", agent };
}

function isAgent(name: string | undefined): name is Agent {
  return name === "claude" || name === "codex";
}

const cleanTerminal = (str: string) => str.replace(/[\u0000-\u001f\u007f-\u009f\p{Cf}\u2028\u2029]/gu, " ");
const manual = (agent: Agent) => `Run littledb migrate --agent ${agent} to set up, then open the folder in ${agent === "claude" ? "Claude Code" : "Codex"} and enter ${invocation[agent]}.`;

export async function runMigration(
  argv: string[], write: Writer, warn: Writer, deps = defaults(),
): Promise<number> {
  let args;
  try {
    args = argumentsFor(argv);
  } catch {
    warn(help);
    return 2;
  }
  if (args.help) {
    write(help);
    return 0;
  }

  const selected = args.agent;
  try {
    if (args.run && isAgent(selected)) {
      if (!args["trust-project"]) {
        throw new MigrationError(`--run requires --trust-project. Consent includes project-controlled configuration, hooks and code and does not provide a sandbox. ${manual(selected)}`);
      }
      if (!args.yes && !deps.confirm) throw new MigrationError("--run needs a terminal for confirmation or explicit --yes.");
    }
    const folder = resolve(deps.cwd, args.folder);
    if (!await directory(folder)) throw new MigrationError("Choose an existing migration folder.");
    const source = await readPackedSkill(deps.skill);
    const root = await gitRoot(folder);
    if (!root) warn("Migration changes are easier to review in a Git work tree.");
    const cwd = await realpath(deps.cwd);
    const roots = [...new Set([root ?? folder, await gitRoot(cwd) ?? cwd])];
    const find = await executableLookup(deps.env.PATH, roots);
    const detected = await detectAgents(find);

    if (args.run && isAgent(selected)) {
      const target = detected.find(agent => agent.name === selected)!;
      const executable = target.executable;
      if (!executable) throw new MigrationError(`No vetted executable for ${selected} was found on PATH. ${manual(selected)}`);
      if (selected === "codex" && !root) throw new MigrationError(`Codex requires a Git work tree for --run. ${manual(selected)}`);

      warn(`Start ${selected} ${target.version ?? "(unknown version)"} in ${cleanTerminal(folder)}.`);
      warn("The agent can edit files and use your own sign-in at your cost. LittleDB calls no model.");
      warn("You trust this checkout, including any project-controlled configuration, hooks and code the agent can load. That consent does not provide a sandbox.");
      if (!args.yes && !await deps.confirm?.()) {
        warn("Migration run cancelled.");
        return 0;
      }
      await directory(folder);
      if (!await sameExecutable(executable)) throw new MigrationError(`The executable changed before launch. ${manual(selected)}`);
      if (await projectAgentConfig(selected, folder, root ?? folder)) {
        throw new MigrationError(`Project configuration can start ${selected} helpers outside the sandbox. ${manual(selected)}`);
      }
      const git = root ? await find("git") : undefined;
      return await withMigrationLog(folder, {
        agent: selected, agentVersion: target.version, skillVersion: source.version, continue: args.continue ?? false,
        gitState: root ? kind => gitPathState(git, folder, kind) : undefined,
      }, async ({ session, start, append }) => {
        await installSkills(folder, [selected], source, args.force ?? false);
        await start();
        let sessionId = session;
        let lastUsage: Parameters<typeof usageSummary>[0] | undefined;
        if (selected === "claude") {
          warn("Claude Code uses file and skill tools only. Run littledb migrate check manually and share the results. See https://code.claude.com/docs/en/sandboxing");
        }
        let code: number;
        try {
          code = await withMigrationCheckLauncher({ agent: selected, folder, roots, ...deps.checkLauncher }, async (launcher) => {
            // Inherit the developer environment directly. Override only executable discovery.
            const env: NodeJS.ProcessEnv = Object.create(deps.env);
            const path = launcher ? launcher + delimiter + executable.searchPath : executable.searchPath;
            Object.defineProperty(env, "PATH", { value: path, enumerable: true });
            return await deps.run(executable.path, agentArguments(selected, session), {
              cwd: folder, env, prompt: agentPrompt(selected, session, args.say),
              async onLine(line) {
                for (const event of summarizeEvent(selected, line)) {
                  if (event.type === "session") {
                    if (sessionId && sessionId !== event.sessionId) throw new MigrationError("The agent returned a different session ID.");
                    if (sessionId) continue;
                    sessionId = event.sessionId;
                  } else if (event.type === "progress") {
                    write({
                      file: "Agent is changing files.", tool: "Agent requested a tool.",
                      response: "Agent produced a response.", error: "Agent reported an error.",
                    }[event.activity]);
                    continue;
                  } else if (event.type === "command") {
                    write("Agent requested a shell command.");
                  } else {
                    lastUsage = event.usage;
                  }
                  await append(event);
                }
              },
            });
          });
        } catch (error) {
          if (error instanceof MigrationError) warn(error.message);
          code = 1;
        }
        await append({ type: "exit", code, endedAt: new Date().toISOString() });
        if (lastUsage) write(usageSummary(lastUsage));
        if (code !== 0) warn(`The agent stopped with exit code ${code}. Check its local sign-in and configuration. ${manual(selected)}`);
        if (sessionId) {
          write("Review littledb-migration/plan.md or littledb-migration/report.md before continuing.");
          write(`From the same folder, run littledb migrate --run --agent ${selected} --trust-project --continue --say "<your answer>".`);
        } else {
          warn(`The agent supplied no resumable session ID. ${manual(selected)}`);
        }
        return code;
      });
    }

    const found = detected.filter(agent => agent.executable).map(agent => agent.name);
    const targets = isAgent(selected) ? [selected] : selected === "all" || !found.length ? [...agents] : found;
    const stack = await detectStack(folder);
    const installed = await installSkills(folder, targets, source, args.force ?? false);
    const next = [
      ...(!found.length ? ["Neither Claude Code nor Codex was found on a vetted PATH."] : []),
      ...detected.filter(agent => targets.includes(agent.name) && !agent.executable).map(agent => installationLinks[agent.name]),
      ...targets.map(agent => `Open the folder in ${agent === "claude" ? "Claude Code" : "Codex"} and enter ${invocation[agent]}.`),
      ...targets.filter(agent => found.includes(agent)).map(agent => `From the same folder, run littledb migrate --run --agent ${agent} --trust-project.`),
      "You can commit the installed skill or keep it out of Git.",
    ];
    const report = { folder, agents: detected.map(({ name, executable, version }) => ({ name, found: !!executable, version })), stack, installed, next };
    if (args.json) write(JSON.stringify(report));
    else {
      if (stack.length) write(`Stack hints: ${stack.join(", ")}.`);
      for (const target of report.agents) write(`${target.name}: ${target.found ? target.version ?? "unknown version" : "not found"}.`);
      for (const skill of installed) write(`${skill.action}: ${cleanTerminal(skill.path)} (${skill.version}).`);
      for (const line of next) write(line);
    }
    return 0;
  } catch (error) {
    warn(error instanceof MigrationError ? error.message : "Could not set up or run the local migration. Check folder permissions and try the skill interactively.");
    return 1;
  }
}
