import { checkShapes, shapeCheckUsage } from "./check-shapes.js";
import { ApiError, configuredApi as requestAgentApi, configuredFetch } from "./service-api.js";
import { readAgentPull, readWorkflowPull } from "./pull.js";
import { commandHint, littledbPackageVersion, privateAgentOpening } from "./messages.js";
import { cliFetch as fetch, formatCliError } from "./network.js";
import { withEnvironmentProxy } from "./proxy.js";
import { approvalUsage, isApprovalCommand, runApprovalCommand } from "./approvals.js";
import { changesModelConnections, runModelConnections } from "./model-connections.js";
import { administrationUsage, isAdministrationCommand, runAdministration, runWorkflowGraph } from "./administration.js";
import { apiUsage, runApi } from "./api.js";
import { gatewayKeysUsage, runGatewayKeys } from "./gateway-keys.js";
import { listenUsage, runListen } from "./listen.js";
import { applyChecks, checkDataUsage, checksProjectKey, checksUsage, runChecks } from "./checks.js";
import { hasCheckFiles, readCheckFiles } from "./checks-files.js";
import { agentSettingsUsage, runAgentSettings } from "./agent-settings.js";
import { budgetsUsage, runBudgets } from "./budgets.js";
import { runSpend, spendUsage } from "./spend.js";
import { codeEditingUsage, runCodeEditing } from "./code-editing.js";
import { groupsUsage, runGroups } from "./groups.js";
import { memoryUsage, runMemory } from "./memory.js";
import { confirmMemoryRoles, connectionMemoryRoles, readRoleList } from "./memory-access.js";
import { organizationMemoryUsage, runOrganizationMemory } from "./organization-memory.js";
import {
  contextSettingsHelp,
  contextSetUsage,
  contextUsage,
  isModelId,
  modelLimitUsage,
  modelLimitsUsage,
  modelSetting,
  runContext,
  runModelLimits,
  type ModelSetting,
  type ModelSettingsView,
} from "./context-settings.js";
import { modelApprovalFlags, saveAgentModels, type SaveAgentModels } from "./agent-models.js";
import { modelFitUsage, runModelFit } from "./model-fit.js";
import { modelUpkeepHelp, modelUpkeepUsage, runModelUpkeep } from "./model-upkeep.js";
import { runScopedModels, scopedModelsUsage } from "./models-scoped.js";
import { outcomesHelp, outcomesUsage, runOutcomes } from "./outcomes.js";
import { dollars } from "./format.js";
import { showSubjectVersions } from "./subject-versions.js";
import { runWorkflows, workflowsHelp, workflowsUsage } from "./workflows.js";
import { runShapes, shapesUsage } from "./shapes.js";
import { runTraceCompare, traceCompareUsage } from "./trace-compare.js";
import { runTraceRerun, traceRerunUsage } from "./trace-rerun.js";
import { improvementCommand, improvementUsage, runImprovement } from "./improvement.js";
import { isReviewsCommand, reviewsUsage, runReviews } from "./reviews.js";
import { agentAccessFlags, agentAccessPatch, agentAccessUsage, agentAccessView, agentSettingsRequest, confirmAgentAccess } from "./agent-access-settings.js";
import { agentAttachmentFlags, agentAttachmentPatch, agentAttachmentUsage, confirmAgentAttachments, showAgentAttachments } from "./agent-attachment-settings.js";
import { agentNetworkUsage, showAgentNetwork } from "./agent-network.js";
import { codeChangeAfterDeploy } from "./agent-code-change.js";
import { fixUsage, runFix } from "./fix.js";
import { personalUsage, runPersonal } from "./personal.js";
import { reviewUsage, runReview } from "./review.js";
import { runSites, sitesUsage } from "./sites.js";
import { alertsUsage, runAlerts } from "./alerts.js";
import { gatesUsage, runGates } from "./gates.js";
import { policyUsage, runPolicy } from "./policy.js";
import { additionsUsage, groupAdminUsage, runAdditions, runGroupAdminRoles } from "./additions.js";
import { readSecret } from "./read-secret.js";
import { runSkills, skillUsage } from "./skills.js";
import { migrationCheckUsage, runMigrationCheck, type MigrationDependencies } from "./migrate-check.js";
import { localMigrationDependencies } from "./migrate-check-local.js";
import type { MigrationAgent, MigrationLiveDependencies } from "./migrate-check-live.js";
import { migrationUsage, runMigration, type MigrationLauncherDependencies } from "./migrate.js";
export { CliError } from "./auth.js";
/**
 * littledb: deploy Little Harness agent folders to LittleDB, branch them, promote a
 * version to production, roll back, and hand websites a connection URL.
 */
import { existsSync, realpathSync } from "node:fs";
import { open, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { git, GitProvenance } from "./git.js";
import { bundleAgent, type BundleResult } from "../agents/bundle/index.js";
import { bundleWorkflowFolder, workflowBranchGraphUrl, workflowFolderEntry } from "./workflow-folder-deploy.js";
import { bundleWorkspace, type WorkspaceBundleResult } from "../agents/bundle/workspace.js";
import { littleAgent, LittleAgentError, type AgentUploadFile } from "../agents/client/index.js";
import { chatCredential } from "./chat-credential.js";
import { readChatFile } from "./chat-files.js";
import { projectFileUsage, runProjectFiles } from "./project-files.js";
import { openEnvFile } from "./project-keys.js";
import { datasetFilesUsage, runAttachmentFiles, traceFilesUsage } from "./attachment-files.js";
import { MAX_SOURCE_FILE_BYTES, readSourceFiles } from "../agents/source.js";
import { captureAgentSource, fileHash, writeAgentFolder } from "./agent-folder.js";
import {
  NAME_PATTERN,
  parseAgentEmailSettings,
  parseAgentLimits,
  parseAgentRetention,
  parseWebhookCallbackHosts,
  type AgentEmailSettings,
  type AgentLimits,
  type AgentLimitsPatch,
  type AgentManifest,
  type AgentRetention,
  type EndUserDeletion,
  type EndUserExport,
  type EndUserPage,
  type ProjectSettings,
  type ScheduleSpec,
  type ScheduleStatus,
} from "../agents/protocol.js";

const pageFlags = ["limit", "cursor"] as const;
const subAgentCommands = {
  "agents sub-agents": {
    usage: "<agent> [--window 1|7|30] [--sort recent|count] [--limit <n>] [--cursor <cursor> | --all]",
    options: ["window", "sort", ...pageFlags, "all"],
  },
  "agents sub-agent-runs": {
    usage: "<agent> (<name> | --one-off <specHash>) [--limit <n>] [--cursor <cursor>]",
    options: ["one-off", ...pageFlags],
  },
  "traces sub-agents": {
    usage: "<traceId> [--limit <n>] [--cursor <cursor>]",
    options: [...pageFlags],
  },
  "traces sub-agent": {
    usage: "<traceId> <runId>",
    options: [],
  },
};
type SubAgentCommand = keyof typeof subAgentCommands;
const subAgentUsage = (command: SubAgentCommand) => `${command} ${subAgentCommands[command].usage} [--project <slug>] [--json]`;
const inspectionUsages = [...(Object.keys(subAgentCommands) as SubAgentCommand[]).map(subAgentUsage), traceFilesUsage, datasetFilesUsage, ...projectFileUsage];
const reviewerSchedules = ["off", "runs", "daily", "weekly"];
const reviewerScheduleUsage = `settings set reviewer-schedule ${reviewerSchedules.join("|")} [--project <slug>]`;
/** A rule or skill that a review writes for one person from their own runs: used at once, or after a yes. */
const personalAdditions = ["live", "ask"];
const personalAdditionsUsage = `settings set personal-additions ${personalAdditions.join("|")} [--project <slug>]`;
const connectionRolesUsage = "settings set <agent> --memory-roles <a,b> [--branch <b>]\n  settings set <agent> --clear-memory-roles [--branch <b>]";
const paramsRefreshUrlUsage = "settings set <agent> --params-refresh-url <url> [--branch <b>]\n  settings set <agent> --clear-params-refresh-url [--branch <b>]";
const turnCallbackUrlUsage = "settings set <agent> --turn-callback-url <url> [--branch <b>]\n  settings set <agent> --clear-turn-callback-url [--branch <b>]";
const testParamsUsage = "settings set <agent> --test-params <json>\n  settings set <agent> --clear-test-params";
const testUserUsage = `test-user <agent> [--branch <b>] [--groups <json>] [--roles <a,b>] [--name <name>] [--params <json>]`;
const chatUsage = "chat <agent|url> [--branch <b>] [--file <path> ...] [--params <json> (named agent only)]";

const help = () => `littledb: the command line for LittleDB

Start here
  login                  Sign in with your browser and choose a project
  migrate                Give your coding agent the steps to connect this project
  doctor                 Check that this project is connected
  deploy [folder]        Put your agent folder on LittleDB
  agents                 List your agents
  chat <agent>           Talk to an agent
  <command> --help       Show one command

Sign-in, organization and projects
  --version
  login [--url <LittleDB>] [--project <slug>] [--key <management-key>]
  login --guide pebble --project <slug> --name <project name> --app <address> --save-to <path>
  logout | whoami
  ${administrationUsage.join("\n  ")}

Connect a project
  ${[...migrationUsage, ...migrationCheckUsage].join("\n  ")}
  ${gatewayKeysUsage.join("\n  ")}
  ${listenUsage.join("\n  ")}
  ${sitesUsage.join("\n  ")}

Agents
  deploy [folder] [--all --branch <b>] [--dry-run] [--no-source] [--rotate-tracing-key] [--restricted] [--exact] [--checks]
  build [folder] [--out <file>]
  pull <agent> [dir] [--force]
  pull <workflow> [dir] --workflow [--types] [--force]
  agents | status <agent> | versions <agent> | history <agent>
  promote <agent> <branch|vN> | rollback <agent> | production <agent> <branch>
  branch delete <agent> <branch> | url <agent> [--branch <b>]
  ${chatUsage}
  ${testUserUsage}
  ${agentSettingsUsage.join("\n  ")}
  ${codeEditingUsage}
  ${agentNetworkUsage}
  secrets set|list|rm (values from stdin) | users | origins | models
  schedules <agent> | schedules run|pause|resume <agent> <id>
  triggers [--failing] [--cursor <cursor>] [--json]   List what starts runs in the project
  triggers <agent> [--scope <scope>] [--status <status>] [--owner <owner>] [--cursor <cursor>] [--json]
  triggers show|run|pause|resume|approve|decline|remove|logs <agent> <id> --owner <owner> [--scope <scope>] [--json]
  triggers show <agent> <id> --owner <owner> --source | triggers run <agent> <id> --owner <owner> --fire
  triggers approval <agent> auto|ask [--scope <scope>] [--json]
  credits | limits <agent> | retention <agent> | webhooks <agent>
  email <agent> | user-secret <agent>

Agent and project settings
  settings show <agent> [--branch <b>]  (JSON: connection and agent settings)
  settings set <agent> --memory-keys <json> [--branch <b>]
  ${agentAttachmentUsage}  (production only)
  ${connectionRolesUsage}
  ${groupAdminUsage}
  ${paramsRefreshUrlUsage}
  ${turnCallbackUrlUsage}
  ${testParamsUsage}
  ${agentAccessUsage}  (production only)
  ${reviewerScheduleUsage}
  ${personalAdditionsUsage}
  ${contextUsage}
  ${contextSetUsage}

Workflows
  ${workflowsUsage.join("\n  ")}
  ${shapesUsage}
  ${shapeCheckUsage}

Traces and datasets
  ${inspectionUsages.join("\n  ")}
  ${traceCompareUsage}
  ${traceRerunUsage.join("\n  ")}

Outcomes, checks and improvement
  ${outcomesUsage.join("\n  ")}
  ${checksUsage}
  ${checkDataUsage}
  ${policyUsage.join("\n  ")}
  ${gatesUsage.join("\n  ")}
  ${reviewUsage.join("\n  ")}
  ${reviewsUsage.join("\n  ")}
  ${improvementUsage.join("\n  ")}
  ${fixUsage.join("\n  ")}

Models and spending
  ${scopedModelsUsage.join("\n  ")}
  ${modelFitUsage.join("\n  ")}
  ${modelLimitsUsage}
  ${modelLimitUsage}
  ${modelUpkeepUsage.join("\n  ")}
  ${spendUsage.join("\n  ")}
  ${budgetsUsage.join("\n  ")}

Groups, memory and skills
  ${groupsUsage.join("\n  ")}
  ${memoryUsage.join("\n  ")}
  ${organizationMemoryUsage.join("\n  ")}
  ${additionsUsage.join("\n  ")}
  ${skillUsage.join("\n  ")}

Your inbox, views, alerts and Ask LittleDB
  ${personalUsage.join("\n  ")}
  ${alertsUsage.join("\n  ")}

Requests that a person approves in the browser
  ${approvalUsage.join("\n  ")}

Any other route
  ${apiUsage}

Use the scoped package name in full: ${commandHint("<command>")}.`;

/** The lines of the full help that belong to one command, with the indented lines that continue them. */
function commandHelp(command: string | undefined): string {
  if (command === undefined || command === "help") return help();
  const lines: string[] = [];
  let belongs = false;
  for (const line of help().split("\n\n").slice(2).join("\n").split("\n")) {
    if (/^ {4}/.test(line)) {
      if (belongs) lines.push(line);
      continue;
    }
    belongs = line.startsWith("  ") && line.split(" | ").some(part => part.trim().split(" ", 1)[0] === command);
    if (belongs) lines.push(line);
  }
  return lines.length === 0 ? help() : `Usage: littledb <command>\n${lines.join("\n")}\nRun littledb help for every command.`;
}

type Flags = Record<string, string>;

const BOOLEAN_FLAGS = new Set([
  "all",
  "clear-memory-roles",
  "clear-params-refresh-url",
  "clear-test-params",
  "clear-turn-callback-url",
  "fail-on-breaking",
  "dry-run",
  "checks",
  "no-source",
  "force",
  "types",
  "workflow",
  "all-agents",
  "yes",
  "off",
  "inherit",
  "json",
  "help",
  "rotate",
  "enable",
  "disable",
  "no-callbacks",
  "no-wait",
  "littledb",
  "credits",
  "own-key",
  "default",
  "now",
  "rotate-tracing-key",
  "restricted",
  "provisional",
  "verbose",
  "full",
  "whole-sessions",
  "real-ids",
]);

const TRIGGER_BOOLEAN_FLAGS = new Set(["fire", "source", "failing"]);

export function parseArgs(argv: string[], missingValues?: Set<string>, chatFiles?: string[]): {
  positional: string[];
  flags: Flags;
} {
  const positional: string[] = [];
  const flags: Flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-m") {
      flags.message = argv[++i] ?? "";
    } else if (arg.startsWith("--")) {
      const equals = arg.indexOf("=");
      const key = equals === -1 ? arg.slice(2) : arg.slice(2, equals);
      const value = equals === -1 ? undefined : arg.slice(equals + 1);
      missingValues?.delete(key);
      if (value !== undefined) flags[key] = value;
      else if (BOOLEAN_FLAGS.has(key) || (positional[0] === "triggers" && TRIGGER_BOOLEAN_FLAGS.has(key))) flags[key] = "true";
      else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith("--"))
        flags[key] = argv[++i]!;
      else {
        flags[key] = "true";
        missingValues?.add(key);
      }
      if (key === "file") chatFiles?.push(missingValues?.has(key) ? "" : flags[key]!);
    } else positional.push(arg);
  }
  return { positional, flags };
}

import {
  assertSavedDestination,
  CliError,
  boundControlKey,
  projectSessionConnection,
  savedLogin,
  config,
  savedApiConnection,
  login,
  logout,
  origin,
  whoami,
  safeMessage,
  type ServiceConfig as Config,
} from "./auth.js";
async function api<T = any>(
  flags: Flags,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<T> {
  return configuredApi<T>(
    await config(flags),
    method,
    path,
    body,
    extraHeaders,
  );
}

function configuredApi<T = any>(
  connection: Config,
  method: string,
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
): Promise<T> {
  return requestAgentApi<T>(connection, method, path, body, headers);
}

/**
 * LittleDB's own API, for what lives there (agent models). Its URL: --littledb-url,
 * LITTLEDB_URL, or the one the agents service names. Its key: a management key (the login's,
 * or LITTLEDB_MANAGEMENT_KEY, with the project) or LITTLEDB_API_KEY, the project's own key.
 */
async function littledbApi<T = any>(
  flags: Flags,
  method: string,
  path: string,
  body?: unknown,
  { errorDetails = false, scopedConnection, signal, onStatus }: {
    errorDetails?: boolean;
    scopedConnection?: Config;
    signal?: AbortSignal;
    onStatus?: (status: number) => void;
  } = {},
): Promise<T> {
  const { url, key, project } = scopedConnection ?? await littledbConnection(flags);
  const response = await configuredFetch(
    { url: url.replace(/\/+$/, ""), key, ...(project === undefined ? {} : { project }) },
    method,
    path,
    body === undefined ? undefined : JSON.stringify(body),
    {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      // For outcome routes the project header also asserts the scope of a project key.
      ...(scopedConnection && project !== undefined ? { "x-littledb-project": project } : {}),
    },
    scopedConnection ? "error" : undefined,
    signal,
  );
  const text = await response.text();
  let data: { error?: string | { code?: string; message?: string; details?: { path: string; message: string }[] } };
  try {
    data = text === "" ? {} : JSON.parse(text);
  } catch (error) {
    if (!scopedConnection) throw error;
    throw new ApiError(response.status, `LittleDB ${response.status}: Expected a JSON response.`);
  }
  if (!response.ok) {
    const { error } = data ?? {};
    const message = typeof error === "object" ? error?.message : error ?? text;
    const details = errorDetails && typeof error === "object" ? error?.details : undefined;
    const lines = Array.isArray(details) ? details.flatMap((detail) =>
      typeof detail?.message === "string" && (detail.message !== message || (scopedConnection && detail.path))
        ? [detail.path ? `  ${detail.path}: ${detail.message}` : `  ${detail.message}`]
        : [],
    ) : [];
    const detail = safeMessage([`LittleDB ${response.status}: ${message}`, ...lines].join("\n"), scopedConnection ? [key] : []);
    const code = typeof error === "object" ? error?.code : undefined;
    const hasServerMessage = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json" &&
      typeof error === "object" && typeof error?.message === "string" && !!error.message.trim() &&
      !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(error.message);
    throw new ApiError(response.status, detail, code, hasServerMessage);
  }
  onStatus?.(response.status);
  return data as T;
}

async function littledbConnection(flags: Flags, { discover = true } = {}): Promise<Config> {
  const saved = await savedLogin();
  let url =
    flags["littledb-url"] ||
    flags.url ||
    process.env.LITTLEDB_URL ||
    saved?.url;
  if (url === undefined && discover)
    url = await api<{ littledbUrl?: string }>(flags, "GET", "/me").then(
      (me) => me.littledbUrl,
      () => undefined,
    );
  if (url === undefined)
    throw new CliError(
      "Where is LittleDB? Set LITTLEDB_URL (or --littledb-url).",
    );
  const key = await boundControlKey(flags, url);
  if (key === undefined)
    throw new CliError(
      "This needs a LittleDB key: LITTLEDB_MANAGEMENT_KEY (with --project) or LITTLEDB_API_KEY.",
    );
  const project =
    flags.project ?? process.env.LITTLEDB_PROJECT ?? saved?.project?.slug;
  if (key.startsWith("ldbm_") && project === undefined)
    throw new CliError(
      "A LittleDB management key needs the project: --project <slug>, or LITTLEDB_PROJECT.",
    );
  return { url, key, project };
}

async function showAgentSubjectVersions(command: "status" | "versions", name: string, flags: Flags, agents: Config) {
  if (agents.key.startsWith("ldbak_")) {
    return out("  LittleDB versions: unavailable with an agents-only key");
  }
  const control = await littledbConnection(flags, { discover: false });
  const scopedConnection = { ...control, url: origin(control.url) };
  const read = (path: string) => littledbApi<unknown>(flags, "GET", path, undefined, { scopedConnection });
  return showSubjectVersions(command, name, read, [control.key, agents.key], (line) => {
    process.stdout.write(`${line}\n`);
  });
}

async function directProjectConnection(
  flags: Flags,
  { projectKeyAcceptsSelector = true, managementOnly = false, projectKeyOnly = false, needsProject = true } = {},
): Promise<Config> {
  const saved = await savedLogin();
  const target = flags["littledb-url"] ?? flags.url ?? process.env.LITTLEDB_URL ?? saved?.url;
  let origin: string;
  try {
    const url = new URL(target ?? "");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) throw new Error();
    origin = url.origin;
  } catch {
    throw new CliError("Set the LittleDB origin with --url or LITTLEDB_URL, or sign in.");
  }
  if (projectKeyOnly) {
    const key = flags.key ?? process.env.LITTLEDB_API_KEY;
    if (!key?.startsWith("ldb_") || flags.project !== undefined) {
      throw new CliError("Workflow decisions require a project API key with workflows:run permission.");
    }
    return { url: origin, key };
  }
  const managementKey = flags.key ?? process.env.LITTLEDB_MANAGEMENT_KEY;
  if (managementKey && !managementKey.startsWith("ldbm_")) {
    throw new CliError("Supply a LittleDB management key with --key or LITTLEDB_MANAGEMENT_KEY.");
  }
  const suppliedKey = managementKey || (managementOnly ? undefined : process.env.LITTLEDB_API_KEY);
  if (!suppliedKey && saved?.key) assertSavedDestination(saved.url, origin);
  const key = suppliedKey || saved?.key;
  if (managementOnly && !/^ldbm_\S+$/.test(key ?? "")) {
    throw new CliError("Live checks require a LittleDB terminal sign-in.");
  }
  if (!key || !/^(?:ldbm|ldb)_/.test(key)) {
    throw new CliError("Use a LittleDB management key or set LITTLEDB_API_KEY to a project key.");
  }
  if (!projectKeyAcceptsSelector && key.startsWith("ldb_")) {
    // These routes derive the project from the key and ignore the project header.
    if (flags.project !== undefined) throw new CliError("A project API key selects its own project. Use a management key with --project.");
    return { url: origin, key };
  }
  const project = flags.project ?? process.env.LITTLEDB_PROJECT ??
    (key.startsWith("ldbm_") && key === saved?.key ? saved.project?.slug : undefined);
  if (!needsProject) return { url: origin, key };
  if ((project === undefined && key.startsWith("ldbm_")) ||
      (project !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(project))) {
    throw new CliError("Choose a valid project slug with --project or LITTLEDB_PROJECT.");
  }
  return { url: origin, key, project };
}

function scopedLittleDbApi(resolveConnection = directProjectConnection) {
  // Resolve once, after argument validation. Use the same origin, key and project for a read/write pair.
  let connection: Promise<Config> | undefined;
  return async <T>(flags: Flags, method: string, path: string, body?: unknown, options: {
    errorDetails?: boolean;
    signal?: AbortSignal;
    onStatus?: (status: number) => void;
  } = {}) =>
    littledbApi<T>(flags, method, path, body, {
      ...options,
      scopedConnection: await (connection ??= resolveConnection(flags)),
    });
}

function migrationLiveDependencies(): MigrationLiveDependencies {
  let connection: Promise<Config> | undefined;
  return {
    readAgent: async (name) => {
      const login = await config({});
      if (!/^ldbm_\S+$/.test(login.key)) throw new CliError("Live checks require a LittleDB terminal sign-in.");
      try {
        return (await configuredApi<{ agent: MigrationAgent }>(login, "GET", `/agents/${encodeURIComponent(name)}`)).agent;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }
    },
    sendTurn: async (url, id, message) => {
      const agent = littleAgent(url, {
        user: "anon:migrate-check",
        // A redirect could resend the POST. The check sends to the branch URL once.
        fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
      });
      const info = await agent.info();
      const session = agent.chat({ id });
      await session.send(message);
      const reply = session.messages.at(-1);
      return {
        ...(typeof info.version?.number === "number" ? { version: info.version.number } : {}),
        users: info.users,
        ...(reply?.role === "assistant" ? { reply } : {}),
        ...(session.errorDetails ? { error: session.errorDetails } : {}),
      };
    },
    readTrace: async (id, signal) => {
      const scopedConnection = await (connection ??= directProjectConnection({}, { managementOnly: true }));
      try {
        const detail = await littledbApi<{
          trace?: { id?: string; harness?: string | null };
          spans?: unknown[];
          subject?: { slug?: string } | null;
          version?: { number?: number } | null;
        }>({}, "GET", `/traces/${encodeURIComponent(id)}`, undefined, { scopedConnection, signal });
        if (detail?.trace?.id !== id || !Array.isArray(detail.spans)) {
          throw new CliError("LittleDB did not return the requested trace and its spans.");
        }
        const agent = detail.subject?.slug ?? detail.trace.harness;
        return {
          ...(typeof agent === "string" ? { agent } : {}),
          ...(typeof detail.version?.number === "number" ? { version: detail.version.number } : {}),
          spans: detail.spans.length,
        };
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return undefined;
        throw error;
      }
    },
    sleep,
    headCommit: (folder) => git(folder, ["rev-parse", "HEAD"]),
  };
}

const SOURCE_UPLOADS_AT_ONCE = 8;
/** Stores the folder's files, and the packages of its build when the service can build with them. */
async function uploadAgentSource(connection: Config, { name: agent, folder, manifest, packages }: WorkspaceBundleResult): Promise<Pick<AgentManifest, "source" | "packages">> {
  if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
  const captured = await captureAgentSource(folder);
  if ("limit" in captured) {
    out(`warning: Source was not retained because the folder exceeds the ${captured.limit} limit.`);
    return {};
  }
  const { source } = captured;
  const path = `/agents/${encodeURIComponent(agent)}/deployments/source`;
  const latest = await configuredApi<{ source: unknown; packages?: { sha256: string; bytes: number } | null }>(connection, "GET", path).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) return { source: [], packages: undefined };
    throw error;
  });
  const stored = new Map(readSourceFiles(latest.source, "reuse").map(({ sha256, bytes }) => [sha256, bytes]));
  if (latest.packages) stored.set(latest.packages.sha256, latest.packages.bytes);
  const upload = async (file: { sha256: string; bytes: number }, data: Uint8Array<ArrayBuffer>) => {
    if (stored.get(file.sha256) === file.bytes) return;
    const response = await configuredFetch(connection, "POST", path, data, { "content-type": "application/octet-stream" }, "error");
    if (!response.ok) {
      await response.body?.cancel();
      const hint = response.status === 404 || response.status === 503 ? " Use --no-source to deploy only the bundle." : "";
      throw new CliError(`Source upload failed (${response.status}).${hint}`);
    }
    const result = await response.json() as { sha256?: string; bytes?: number };
    if (result.sha256 !== file.sha256 || result.bytes !== file.bytes) throw new CliError("Source upload did not match the local file.");
    stored.set(file.sha256, file.bytes);
  };
  // Each file is a request of its own, and a first deployment sends them all. Equal files go once.
  const waiting = [...new Map(source.map((entry) => [entry.file.sha256, entry])).values()];
  await Promise.all(Array.from({ length: SOURCE_UPLOADS_AT_ONCE }, async () => {
    for (let next = waiting.shift(); next; next = waiting.shift()) await upload(next.file, next.data);
  })).catch((error: unknown) => {
    waiting.length = 0;
    throw error;
  });
  const files = source.map(({ file }) => file);
  // A service that names the field builds a changed folder itself. Others have no use for the packages.
  if (latest.packages === undefined || manifest.managed !== true) return { source: files };
  const pack = await packages(Object.fromEntries(source.map(({ file, data }) => [file.path, new TextDecoder().decode(data)])));
  const data = pack && new TextEncoder().encode(JSON.stringify(pack));
  if (data === undefined || data.length > MAX_SOURCE_FILE_BYTES) {
    out("warning: LittleDB can't repeat this build, so its reviewer can't change this agent's code.");
    return { source: files };
  }
  const file = { sha256: fileHash(data), bytes: data.length };
  await upload(file, data);
  return { source: files, packages: file };
}

async function pullAgent(flags: Flags, agent: string, folder: string): Promise<void> {
  const connection = await config(flags);
  const { files, sourceRetained, changed, deleted } = await readAgentPull(connection, agent);
  if (changed.length) out(`LittleDB changed ${changed.join(", ")}. Its version is live, so you get that one.`);
  await writeAgentFolder(folder, files, flags.force === "true", out);
  if (deleted.length) out(`LittleDB also removed ${deleted.join(", ")}. Delete that from your folder too.`);
  if (!sourceRetained) out("The production deployment has no retained source.");
  if (process.stdout.isTTY && !existsSync(join(folder, "node_modules")) &&
      (await stat(join(folder, "package.json")).catch(() => undefined))?.isFile()) {
    process.stdout.write("Run npm install, then littledb deploy.\n");
  }
}

/** A git branch as a LittleDB branch name: `feature/Case-2` becomes `feature-case-2`. */
function branchName(raw: string): string {
  const name = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "")
    .slice(0, 63);
  return name === "" ? "main" : name;
}

const compatible = (line: string) =>
  line.replace(
    /\blittledb(?= (?:deploy|pull|workflows|shapes|build|agents|spend|budgets|traces|datasets|status|versions|history|promote|rollback|production|branch|url|secrets|settings|users|test-user|origins|models|context|outcomes|chat|schedules|triggers|credits|webhooks|email|retention|limits|user-secret|help|login))/g,
    () => commandHint("").trimEnd(),
  );
const out = (line = ""): void => {
  process.stdout.write(`${safeMessage(compatible(line))}\n`);
};

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function triggerReasonWords(reason: unknown): string | undefined {
  switch (reason) {
    case "turn_incomplete": return "The turn failed or was interrupted. It won't retry.";
    case "receiver_unavailable": return "The service couldn't deliver the trigger.";
    case "signing_generation_rotated": return "The signing key changed. It starts again on its user's next signed turn.";
    case "owner_unavailable": return "The trigger's user was unavailable.";
    case "admission_refused": return "The service declined to start a turn.";
    default: return undefined;
  }
}

type SubAgentResponse = Record<string, unknown>;
type SubAgentOverview = SubAgentResponse & { inline: unknown[]; nextCursor: string | null };

function subAgentSubject(agent: string): string {
  if (/^sub_[0-9a-hjkmnp-tv-z]{26}$/.test(agent) || agent.startsWith("harness:")) return agent;
  return `harness:${agent}`;
}

function traceOrRunPathId(id: string): string {
  if (id === "." || id === "..") throw new CliError("A trace or run ID cannot be a URL dot segment.");
  return encodeURIComponent(id);
}

async function inspectFiles(
  kind: "trace" | "dataset", args: string[], flags: Flags, missingValues: Set<string>,
): Promise<void> {
  const usage = `Usage: littledb ${kind === "dataset" ? datasetFilesUsage : traceFilesUsage}`;
  for (const [flag, value] of Object.entries(flags)) {
    if (!["out", "json", "project"].includes(flag)) throw new CliError(`Unknown flag --${flag}.\n${usage}`);
    if (missingValues.has(flag) || value === "") throw new CliError(`--${flag} needs a value.\n${usage}`);
  }
  if (flags.json !== undefined && flags.json !== "true") throw new CliError(`--json takes no value.\n${usage}`);
  const [id, itemId] = args;
  let path: string;
  if (kind === "dataset") {
    if (!id || !itemId || args.length !== 2) throw new CliError(usage);
    if (args.some(value => value === "." || value === "..")) {
      throw new CliError("A dataset or item ID cannot be a URL dot segment.");
    }
    path = `/datasets/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}`;
  } else {
    if (!id || args.length !== 1) throw new CliError(usage);
    path = `/traces/${traceOrRunPathId(id)}`;
  }
  const control = await directProjectConnection(flags);
  if (args.some(value => value.includes(control.key))) throw new CliError(usage);
  const read = <T>(path: string) => littledbApi<T>(flags, "GET", path, undefined, { scopedConnection: control });
  const agents = async () => {
    if (!control.key.startsWith("ldbm_")) {
      throw new CliError(kind === "dataset"
        ? "Saving test case files requires a management key with read access to the project."
        : "Saving trace files requires a management key with access to the project's chat history.");
    }
    const connection = await config(flags, { discover: false });
    if (connection.key !== control.key || connection.project !== control.project) {
      throw new CliError("The configured LittleDB and Agents connections must use the same management key and project.");
    }
    return connection;
  };
  await runAttachmentFiles({ kind, path }, flags.out, flags.json === "true", { read, agents, key: control.key });
}

async function readSubAgents<T extends SubAgentResponse = SubAgentResponse>(flags: Flags, path: string, query: URLSearchParams): Promise<T> {
  try {
    const suffix = query.size > 0 ? `?${query}` : "";
    return await littledbApi<T>(flags, "GET", `${path}${suffix}`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 409 && query.has("cursor")) {
      const hint = flags.all ? "by rerunning the command" : "by running the command again without --cursor";
      throw new ApiError(409, `${error.message}\nReopen the first page ${hint}.`);
    }
    throw error;
  }
}

async function runSubAgents(command: SubAgentCommand, args: string[], flags: Flags, missingValues: Set<string>): Promise<void> {
  const { options } = subAgentCommands[command];
  const allowed = ["url", "key", "project", "littledb-url", "json", ...options];
  for (const [flag, value] of Object.entries(flags)) {
    if (!allowed.includes(flag)) throw new CliError(`Unknown flag --${flag} for littledb ${command}.`);
    if (missingValues.has(flag) || value === "") throw new CliError(`--${flag} needs a value.`);
  }
  for (const flag of ["json", "all"]) {
    if (flags[flag] !== undefined && flags[flag] !== "true") throw new CliError(`--${flag} takes no value.`);
  }
  if (flags.all && flags.cursor !== undefined) throw new CliError("--all cannot be used with --cursor.");
  if (flags.window !== undefined && !["1", "7", "30"].includes(flags.window)) throw new CliError("--window must be 1, 7, or 30.");
  if (flags.sort !== undefined && !["recent", "count"].includes(flags.sort)) throw new CliError("--sort must be recent or count.");
  if (flags.limit !== undefined && (!/^\d+$/.test(flags.limit) || Number(flags.limit) < 1 || Number(flags.limit) > 200)) {
    throw new CliError("--limit must be an integer from 1 to 200.");
  }

  const usage = `Usage: littledb ${subAgentUsage(command)}`;
  const [id, name] = args;
  const hasName = command === "agents sub-agent-runs" && flags["one-off"] === undefined;
  const hasRunId = command === "traces sub-agent";
  if (!id || args.length !== (hasName || hasRunId ? 2 : 1) || ((hasName || hasRunId) && !name)) throw new CliError(usage);
  if (hasName && !/^[A-Za-z][A-Za-z0-9_-]{0,127}(?![\s\S])/.test(name!)) {
    throw new CliError("Invalid sub-agent name.");
  }

  const parent = command.startsWith("agents ")
    ? `/subjects/${encodeURIComponent(subAgentSubject(id))}`
    : `/traces/${traceOrRunPathId(id)}`;
  let path = `${parent}/sub-agents`;
  const query = new URLSearchParams();
  for (const flag of ["window", "sort", ...pageFlags]) {
    const value = flags[flag];
    if (value !== undefined) query.set(flag, value);
  }

  switch (command) {
    case "agents sub-agent-runs": {
      const hash = flags["one-off"];
      if (hash !== undefined && !/^sha256:[a-f0-9]{64}(?![\s\S])/.test(hash)) throw new CliError("--one-off needs a sha256 spec hash.");
      path += hash === undefined ? `/${encodeURIComponent(name!)}/runs` : `/inline/${encodeURIComponent(hash)}/runs`;
      break;
    }
    case "traces sub-agent":
      path += `/${traceOrRunPathId(name!)}`;
      break;
  }

  let result: SubAgentResponse;
  if (flags.all) {
    const overview = await readSubAgents<SubAgentOverview>(flags, path, query);
    const seen = new Set<string>();
    while (overview.nextCursor !== null) {
      const cursor = overview.nextCursor;
      if (seen.has(cursor)) throw new CliError("LittleDB returned a repeated cursor. Reopen the first page.");
      seen.add(cursor);
      query.set("cursor", cursor);
      const next = await readSubAgents<SubAgentOverview>(flags, path, query);
      // Only the first page includes overview metrics. Continue the one-off index.
      overview.inline.push(...next.inline);
      overview.nextCursor = next.nextCursor;
    }
    result = overview;
  } else {
    result = await readSubAgents(flags, path, query);
  }
  if (flags.json) return writeJson(result);

  // Keep structured values visible in the terminal, including captured payloads and nulls.
  for (const [key, value] of Object.entries(result)) {
    const label = key === "inline" ? "One-offs" : key
      .replace(/^[a-z]|[A-Z][a-z]*/g, (word, index) => index === 0
        ? word.toUpperCase() : ` ${word === "Usd" ? "USD" : word.toLowerCase()}`);
    out(`${label}: ${JSON.stringify(value, null, 2)}`);
  }
}

function connectionBranch(flags: Flags, command: string, options: string[]): string | undefined {
  const allowed = ["url", "key", "project", "branch", ...options];
  for (const flag of Object.keys(flags)) {
    if (!allowed.includes(flag)) throw new CliError(`Unknown ${command} flag --${flag}.`);
  }
  if (flags.branch !== undefined && !NAME_PATTERN.test(flags.branch)) throw new CliError("--branch must name a branch.");
  return flags.branch;
}

/** The addresses a connection can hold on the developer's own server. */
const connectionUrls = [
  { flag: "params-refresh-url", setting: "paramsRefreshUrl", name: "parameter refresh" },
  { flag: "turn-callback-url", setting: "turnCallbackUrl", name: "turn callback" },
] as const;

function checkedConnectionUrl(value: unknown, error: string): string {
  if (typeof value === "string" && /^https:\/\//i.test(value) && !/^https:\/\/[^/?#]*@/i.test(value) && !value.includes("#")) {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password) return url.href;
    } catch { /* Report the same error for all invalid addresses. */ }
  }
  throw new CliError(error);
}

function memoryKeyObject(value: unknown, error: string): Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.values(value).some((entry) => typeof entry !== "string"))
    throw new CliError(error);
  return value as Record<string, string>;
}

function readMemoryKeyFlag(value: string | undefined, flag: string): Record<string, string> {
  const error = `--${flag} needs a JSON object with string values.`;
  let parsed: unknown;
  try { parsed = JSON.parse(value ?? ""); }
  catch { throw new CliError(error); }
  return memoryKeyObject(parsed, error);
}

function testParamsObject(value: unknown, error: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new CliError(error);
  const pending = Object.values(value) as unknown[];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "number" && !Number.isFinite(item)) throw new CliError(error);
    if (item !== null && typeof item === "object") {
      for (const child of Object.values(item)) pending.push(child);
    }
  }
  return value as Record<string, unknown>;
}

function readTestParams(value: string | undefined, flag = "params"): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  const error = `--${flag} needs a JSON object with finite numbers.`;
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { throw new CliError(error); }
  return testParamsObject(parsed, error);
}

/** One choice about the project's reviews. The terminal route takes one at a time and preserves both reviewer limits. */
async function setReviewerChoice(field: "schedule" | "personalAdditions", value: string, project: string | undefined) {
  const connection = await savedApiConnection(project);
  const reply = await littledbApi<{ ok?: boolean; settings?: { reviewer?: Record<string, unknown> } }>(
    {}, "PATCH", "/settings", { reviewer: { [field]: value } }, { scopedConnection: connection },
  );
  const saved = reply.ok === true && reply.settings?.reviewer?.[field] === value;
  if (field === "schedule") {
    if (!saved) throw new CliError("LittleDB did not confirm the requested reviewer schedule. Check that the server supports run-based reviews.");
    return out(`Reviewer schedule is ${value} for ${connection.project}.`);
  }
  if (!saved) throw new CliError("LittleDB did not confirm the setting. Check that the server supports reviews of one group.");
  out(value === "live" ? `A rule or skill that a review writes for one person is used at once in ${connection.project}.`
    : `A rule or skill that a review writes for one person waits for a yes in ${connection.project}.`);
}

type CliDependencies = {
  git?: typeof git;
  migration?: MigrationDependencies;
  migrationLauncher?: MigrationLauncherDependencies;
  GitProvenance?: new () => Pick<
    GitProvenance,
    "dirty" | "inspectionFailed" | "hasRepository"
  >;
};
export async function main(
  argv: string[],
  dependencies?: CliDependencies,
): Promise<void> {
  try {
    await runMain(argv, dependencies);
  } catch (error) {
    if (error instanceof CliError) error.message = compatible(error.message);
    throw error;
  }
}

function undeclaredToolEffectsWarning(results: readonly Pick<BundleResult, "name" | "manifest">[]): string | undefined {
  const names = results.flatMap(({ name, manifest }) => manifest.tools
    .filter((tool) => tool.kind === "server" && tool.effect === undefined)
    .map((tool) => results.length > 1 ? `${name}/${tool.name}` : tool.name));
  return names.length === 0 ? undefined
    : `Server tools with no declared effect: ${names.sort().join(", ")}. Guarded experiments will not run them until marked with withEffect.`;
}

async function runMain(
  argv: string[],
  dependencies?: CliDependencies,
): Promise<void> {
  if (argv[0] === "--version") return out(littledbPackageVersion);
  if (isApprovalCommand(argv[0], argv[1])) {
    return runApprovalCommand(argv, out);
  }
  if (changesModelConnections(argv)) {
    return runModelConnections(argv.slice(1), ({ org, project }) => directProjectConnection({ ...(project ? { project } : {}) }, { needsProject: !org }),
      line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "models" && argv[1] === "fit") {
    return runModelFit(argv.slice(2), line => { process.stdout.write(`${line}\n`); });
  }
  if (isAdministrationCommand(argv[0])) {
    return runAdministration(argv[0], argv.slice(1), line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "gateway-keys") {
    // The command validates the create response before printing the one-time credential.
    return runGatewayKeys(argv.slice(1), line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "listen") {
    return runListen(argv.slice(1), line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "workflows" && argv[1] === "graph") {
    return runWorkflowGraph(argv.slice(2), line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "checks") {
    return runChecks(argv.slice(1), out, line => { process.stderr.write(`${line}\n`); });
  }
  if (argv[0] === "api") {
    return runApi(argv.slice(1), (line) => {
      process.stdout.write(`${line}\n`);
    });
  }
  if (argv[0] === "groups") {
    return runGroups(argv.slice(1), line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "memory") {
    return runMemory(argv.slice(1), (line) => { process.stdout.write(`${line}\n`); }, (line) => { process.stderr.write(`${line}\n`); });
  }
  if ((argv[0] === "org" || argv[0] === "me") && argv[1] === "memory") {
    return runOrganizationMemory(argv[0], argv.slice(2), (line) => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "fix") {
    const request = scopedLittleDbApi(flags => directProjectConnection(flags, { projectKeyAcceptsSelector: false }));
    return runFix(argv.slice(1), request, writeJson);
  }
  if (argv[0] === "inbox" || argv[0] === "views" || argv[0] === "ask") {
    return runPersonal(argv[0], argv.slice(1));
  }
  if (argv[0] === "additions") {
    return runAdditions(argv.slice(1), line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "settings" && argv[1] === "group-admin-roles") {
    return runGroupAdminRoles(argv.slice(2), line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "skills") {
    return runSkills(argv.slice(1), (line) => {
      process.stdout.write(`${line}\n`);
    });
  }
  if (argv[0] === "traces" && argv[1] === "compare") {
    const request = scopedLittleDbApi(flags => savedApiConnection(flags.project));
    return runTraceCompare(argv.slice(2), (path, project) => request(project ? { project } : {}, "GET", path), out);
  }
  if (argv[0] === "traces" && argv[1] === "rerun") {
    return runTraceRerun(argv.slice(2), scopedLittleDbApi(), out, line => { process.stderr.write(`${line}\n`); });
  }
  if (isReviewsCommand(argv[0], argv[1])) {
    return runReviews(argv.slice(1), scopedLittleDbApi(), line => process.stdout.write(`${line}\n`), line => process.stderr.write(`${line}\n`));
  }
  const improvement = improvementCommand(argv);
  if (improvement) {
    const request = scopedLittleDbApi(flags => savedApiConnection(flags.project));
    return runImprovement(improvement, argv, request,
      line => process.stdout.write(`${line}\n`), line => process.stderr.write(`${line}\n`));
  }
  if (argv[0] === "sites") {
    const secrets: string[] = [];
    const request = scopedLittleDbApi(async flags => {
      const connection = await directProjectConnection(flags);
      secrets.push(connection.key);
      return connection;
    });
    return runSites(argv.slice(1), request, line => process.stdout.write(`${safeMessage(line, secrets)}\n`));
  }
  if (argv[0] === "alerts") {
    const request = scopedLittleDbApi(flags => savedApiConnection(flags.project));
    // The signing secret of a new webhook is shown once, so nothing here is masked.
    return runAlerts(argv.slice(1), request, line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "spend") {
    // A bill needs its names and numbers as they are.
    return runSpend(argv, scopedLittleDbApi(), line => { process.stdout.write(`${line}\n`); });
  }
  if (argv[0] === "budgets") {
    return runBudgets(argv, scopedLittleDbApi(), out);
  }
  if (argv[0] === "review") {
    return runReview(argv.slice(1), scopedLittleDbApi(), out);
  }
  if (argv[0] === "policy" || argv[0] === "gates") {
    const secrets: string[] = [];
    const request = scopedLittleDbApi(async flags => {
      const connection = await savedApiConnection(flags.project);
      secrets.push(connection.key);
      return connection;
    });
    const run = argv[0] === "policy" ? runPolicy : runGates;
    return run(argv.slice(1), request, line => process.stdout.write(`${safeMessage(line, secrets)}\n`));
  }
  const migrationCommand = argv[0];
  if ((migrationCommand === "migrate" || migrationCommand === "doctor")) {
    const write = (line: string) => { process.stdout.write(`${line}\n`); };
    const warn = (line: string) => { process.stderr.write(`${line}\n`); };
    if (migrationCommand === "migrate" && argv[1] === "report") {
      const { runMigrationReport } = await import("./migrate-report.js");
      const code = await runMigrationReport(argv.slice(2), async (line) => {
        await new Promise<void>((resolve, reject) => {
          process.stdout.write(`${line}\n`, error => error ? reject(error) : resolve());
        });
      }, warn, {
        cwd: process.cwd(), env: process.env, savedLogin,
        input: process.stdin, terminal: process.stderr,
      });
      if (code !== 0) process.exitCode = code;
      return;
    }
    const code = migrationCommand === "migrate" && argv[1] !== "check"
      ? await runMigration(argv.slice(1), write, warn, dependencies?.migrationLauncher)
      : await runMigrationCheck(migrationCommand, argv.slice(1), write, warn, dependencies?.migration ?? {
        ...localMigrationDependencies(performance.now.bind(performance)),
        live: migrationLiveDependencies(),
      });
    if (code !== 0) process.exitCode = code;
    return;
  }
  const missingValues = new Set<string>();
  const chatFiles: string[] = [];
  const { positional, flags } = parseArgs(argv, missingValues, chatFiles);
  // Global diagnostic flag: individual commands need not accept it themselves.
  const verbose = flags.verbose !== undefined;
  delete flags.verbose;
  const [command, ...args] = positional;
  if (flags.help !== undefined) {
    if (command === "agents" && args[0] === "settings") return out(agentSettingsUsage.map(line => `Usage: littledb ${line}`).join("\n"));
    if (command === "agents" && args[0] === "code-editing") return out(`Usage: littledb ${codeEditingUsage}`);
    if (command === "check") return out(`Usage: littledb ${shapeCheckUsage}`);
    if (command === "outcomes") return out(outcomesHelp(args[0]));
    if (command === "workflows") return out(workflowsHelp(args[0]));
    if (command === "shapes") return out(`Usage: littledb ${shapesUsage}`);
    if (command === "datasets") return out([datasetFilesUsage, ...projectFileUsage.filter(line => line.startsWith("datasets "))].map(line => `Usage: littledb ${line}`).join("\n"));
    if (command === "traces") {
      const usages = args[0] === "files" ? [traceFilesUsage] : [...inspectionUsages, ...improvementUsage, traceCompareUsage, ...traceRerunUsage].filter(line => line.startsWith("traces "));
      return out(usages.map(line => `Usage: littledb ${line}`).join("\n"));
    }
    if (command === "context") {
      return out(contextSettingsHelp(args[0] === "set" ? contextSetUsage : contextUsage));
    }
    if (command === "models" && (args[0] === "limit" || args[0] === "limits")) {
      return out(contextSettingsHelp(args[0] === "limit" ? modelLimitUsage : modelLimitsUsage));
    }
    if (command === "models" && (args[0] === "upkeep" || args[0] === "events")) {
      return out(modelUpkeepHelp(args));
    }
    if (command === "models") {
      return out([
        "models list | add | rm | limits | limit | fit | upkeep | events",
        "models use <provider/model> --agent <a> [--now | --branch <b>]",
        ...scopedModelsUsage,
        ...modelFitUsage,
        "Scope the choice with --for or --person. Repeat --for to require all group values.",
        "Include any groups your project requires when using --person.",
        `See ${commandHint("models fit --help")} for fit settings and review commands.`,
      ].map(line => line.startsWith("models ") ? commandHint(line) : line).join("\n"));
    }
    return out(commandHelp(command));
  }
  const clearTestParams = flags["clear-test-params"] !== undefined;
  const testParamsInput = flags["test-params"];
  const setsTestParams = clearTestParams || testParamsInput !== undefined;
  if (setsTestParams) {
    if (command !== "settings" || args[0] !== "set") {
      throw new CliError(`Usage: littledb ${testParamsUsage}`);
    }
    if (flags.branch !== undefined) throw new CliError("Test parameters belong to the agent. Omit --branch.");
    const options = argv.filter(arg => arg.startsWith("--")).map(arg => arg.split("=", 1)[0]);
    if (missingValues.size || new Set(options).size !== options.length ||
        (clearTestParams && (testParamsInput !== undefined || argv.some(arg => arg.startsWith("--clear-test-params="))))) {
      throw new CliError("Choose --test-params with a JSON object or --clear-test-params without a value. Supply each option once.");
    }
  }
  const clearRoles = flags["clear-memory-roles"] !== undefined;
  const roleList = flags["memory-roles"];
  const setsConnectionRoles = clearRoles || roleList !== undefined;
  const connectionUrl = connectionUrls.find(({ flag }) => flags[flag] !== undefined || flags[`clear-${flag}`] !== undefined);
  const clearConnectionUrl = connectionUrl !== undefined && flags[`clear-${connectionUrl.flag}`] !== undefined;
  if (connectionUrl !== undefined) {
    const { flag } = connectionUrl;
    const options = argv.filter(arg => arg.startsWith("--")).map(arg => arg.split("=", 1)[0]);
    if (command !== "settings" || args[0] !== "set" || missingValues.size ||
        Object.values(flags).includes("") || new Set(options).size !== options.length ||
        (clearConnectionUrl && (flags[flag] !== undefined || argv.some(arg => arg.startsWith(`--clear-${flag}=`))))) {
      throw new CliError(`For settings set, choose --${flag} with an address or --clear-${flag} without a value. Supply each option once.`);
    }
  }
  if (flags.roles !== undefined || setsConnectionRoles) {
    if (clearRoles && (roleList !== undefined || argv.some(arg => arg.startsWith("--clear-memory-roles=")))) {
      throw new CliError("Use --clear-memory-roles without a value and separately from --memory-roles.");
    }
    // Bare string flags otherwise become "true", which is itself a valid role or branch name.
    const options = argv.filter(arg => arg.startsWith("--")).map(arg => arg.split("=", 1)[0]);
    if ((flags.roles !== undefined && command !== "test-user") ||
        (setsConnectionRoles && (command !== "settings" || args[0] !== "set")) ||
        missingValues.size || Object.values(flags).includes("") || new Set(options).size !== options.length) {
      throw new CliError("Use --roles with test-user. For settings set, choose --memory-roles or --clear-memory-roles. Supply each option once.");
    }
  }
  if (
    command &&
    ![
      "help",
      "login",
      "logout",
      "whoami",
      "deploy",
      "check",
      "pull",
      "workflows",
      "shapes",
      "build",
      "agents",
      "traces",
      "datasets",
      "status",
      "versions",
      "history",
      "promote",
      "rollback",
      "production",
      "branch",
      "url",
      "network",
      "secrets",
      "settings",
      "users",
      "test-user",
      "origins",
      "models",
      "context",
      "outcomes",
      "chat",
      "schedules",
      "triggers",
      "credits",
      "limits",
      "retention",
      "webhooks",
      "email",
      "user-secret",
    ].includes(command)
  )
    throw new CliError(
      `Unknown command ${command}. Run littledb help.`,
    );
  switch (command) {
    case undefined:
    case "help":
      return out(help());

    case "login":
      return login(flags, out, { openEnvFile });
    case "logout":
      return logout(out);
    case "whoami":
      return whoami(out, flags);

    case "build": {
      const result = await bundleAgent(args[0] ?? ".", { name: flags.name });
      for (const warning of result.warnings) out(`warning: ${warning}`);
      const toolEffectsWarning = undeclaredToolEffectsWarning([result]);
      if (toolEffectsWarning !== undefined) out(`warning: ${toolEffectsWarning}`);
      if (flags.out !== undefined) await writeFile(flags.out, result.bundle);
      out(`${result.name}: ${(result.bundle.length / 1024).toFixed(1)} KiB`);
      const tools = result.manifest.tools.map((tool) =>
        `${tool.name}${tool.kind === "client" ? " (client)" : ""}${tool.effect === undefined ? "" : ` (${tool.effect})`}`,
      );
      out(`tools: ${tools.join(", ") || "none"}`);
      out(`skills: ${result.manifest.skills.join(", ") || "none"}`);
      return;
    }

    case "check": {
      const allowed = new Set(["name", "url", "littledb-url", "key", "project", "fail-on-breaking"]);
      if (args.length > 1) throw new CliError(`Usage: littledb ${shapeCheckUsage}`);
      for (const [flag, value] of Object.entries(flags)) {
        if (!allowed.has(flag)) throw new CliError(`Unknown check flag --${flag}.`);
        if (missingValues.has(flag) || value === "") throw new CliError(`--${flag} needs a value.`);
      }
      if (flags["fail-on-breaking"] !== undefined && flags["fail-on-breaking"] !== "true") {
        throw new CliError("--fail-on-breaking takes no value.");
      }
      const bundle = await bundleAgent(args[0] ?? ".", { name: flags.name });
      for (const warning of bundle.warnings) out(`warning: ${warning}`);
      const breaking = await checkShapes(bundle, (body) => littledbApi<unknown>(flags, "POST", "/output-shapes/check", body), out);
      if (breaking && flags["fail-on-breaking"] === "true") process.exitCode = 1;
      return;
    }

    case "deploy": {
      const allowed = new Set([
        "url",
        "key",
        "project",
        "name",
        "branch",
        "message",
        "all",
        "dry-run",
        "no-source",
        "rotate-tracing-key",
      ]);
      for (const flag of ["checks", "restricted", "exact"]) allowed.add(flag);
      for (const flag of Object.keys(flags))
        if (!allowed.has(flag))
          throw new CliError(`Unknown deployment flag --${flag}.`);
      const all = flags.all === "true";
      const withChecks = flags.checks === "true";
      if (flags.checks !== undefined && (!withChecks || argv.filter(arg => arg === "--checks").length !== 1 ||
          argv.some(arg => arg.startsWith("--checks=")))) throw new CliError("--checks takes no value and can be used once.");
      const checksWarning = (line: string) => { process.stderr.write(`${line}\n`); };
      const showChecksHint = async (folder: string) => {
        if (!withChecks && await hasCheckFiles(folder).catch(() => false)) {
          out("Apply the checks in this folder with littledb checks apply <folder>.");
        }
      };
      if (flags.all !== undefined && !all)
        throw new CliError("--all takes no value.");
      if (flags["dry-run"] !== undefined && flags["dry-run"] !== "true")
        throw new CliError("--dry-run takes no value.");
      if (flags["no-source"] !== undefined && flags["no-source"] !== "true")
        throw new CliError("--no-source takes no value.");
      if (flags.restricted !== undefined && flags.restricted !== "true")
        throw new CliError("--restricted takes no value.");
      if (flags.exact !== undefined && flags.exact !== "true")
        throw new CliError("--exact takes no value.");
      if (all && (!flags.branch || flags.branch === "true"))
        throw new CliError(
          "Workspace deployment requires --branch <branch>, for example --branch dev. Choose its target explicitly.",
        );
      if (all && flags.name !== undefined)
        throw new CliError(
          "--name cannot be used with --all; folder names identify agents.",
        );
      if (args.length > 1)
        throw new CliError(
          "Usage: littledb deploy [folder] [--all --branch <branch>] [--dry-run]",
        );
      const folder = resolve(args[0] ?? (all ? "agents" : "."));
      const activeGit = dependencies?.git ?? git;
      const gitBranch = activeGit(folder, [
        "rev-parse",
        "--abbrev-ref",
        "HEAD",
      ]);
      const branch = branchName(
        flags.branch ??
          (gitBranch !== undefined && gitBranch !== "HEAD"
            ? gitBranch
            : "main"),
      );
      const workflowEntry = !all ? workflowFolderEntry(folder) : undefined;
      if (workflowEntry) {
        const name = flags.name ?? basename(folder);
        if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name)) throw new CliError("Choose a valid workflow slug with --name.");
        for (const flag of ["message", "no-source", "rotate-tracing-key", "restricted"]) {
          if (flags[flag] !== undefined) throw new CliError(`--${flag} is unavailable for workflow folders.`);
        }
        const files = withChecks ? await readCheckFiles(folder) : [];
        if (files.length && flags["dry-run"] !== "true") checksProjectKey();
        const bundle = await bundleWorkflowFolder(folder, workflowEntry);
        await showChecksHint(folder);
        out(`Deployment preview: workflow ${name} to branch ${branch} (${(Buffer.byteLength(bundle) / 1024).toFixed(1)} KiB).`);
        if (flags["dry-run"] === "true") return;
        const connection = await directProjectConnection(flags);
        const deployed = await littledbApi<{ versionId: string; planningRunId?: string; graphPath?: string }>(
          flags, "PUT", `/workflows/${encodeURIComponent(name)}/branches/${encodeURIComponent(branch)}`, { name, bundle },
          { scopedConnection: connection },
        );
        out(deployed.planningRunId
          ? `Planning ${name} on ${branch} (${deployed.versionId}).`
          : `Plan available for ${name} on ${branch} (${deployed.versionId}).`);
        const graphUrl = workflowBranchGraphUrl(connection.url, deployed.graphPath, name, branch, deployed.versionId);
        if (graphUrl) out(`Open the branch graph at ${graphUrl}`);
        if (withChecks) await applyChecks(folder, `workflow:${name}`, files, {
          project: connection.project,
        }, out, checksWarning, connection);
        return;
      }
      const normalLogin = flags["dry-run"] !== "true" && !withChecks ? await config(flags) : undefined;
      const results = all
        ? await bundleWorkspace(folder)
        : [{ ...(await bundleAgent(folder, { name: flags.name })), folder }];
      const checks = new Map<string, Awaited<ReturnType<typeof readCheckFiles>>>();
      if (withChecks) {
        for (const result of results) checks.set(result.folder, await readCheckFiles(result.folder));
        if (flags["dry-run"] !== "true" && [...checks.values()].some(files => files.length)) checksProjectKey();
      }
      const login = flags["dry-run"] === "true" ? undefined : normalLogin ?? await config(flags);
      out(
        `Deployment preview: ${results.length} agent(s) to branch ${branch}.`,
      );
      const toolEffectsWarning = undeclaredToolEffectsWarning(results);
      if (toolEffectsWarning !== undefined) out(`warning: ${toolEffectsWarning}`);
      for (const result of results) {
        await showChecksHint(result.folder);
        out(
          `  ${result.name}: ${(Buffer.byteLength(result.bundle) / 1024).toFixed(1)} KiB`,
        );
        for (const warning of result.warnings)
          out(`warning: ${result.name}: ${warning}`);
        const source = await readFile(
          join(result.folder, "agent.ts"),
          "utf8",
        ).catch(() => "");
        if (/\bdemoModel\b/.test(source) && /demo-model/.test(source))
          out(
            `warning: ${result.name}: replies are canned by the keyless demo model. Use setup --littledb for a model-free managed starter, or remove the explicit demo model to use the project model.`,
          );
      }
      if (login === undefined) return;
      const failures: string[] = [];
      const provenance = new (dependencies?.GitProvenance ?? GitProvenance)();
      let rotateTracingKey = flags["rotate-tracing-key"] === "true";
      let needsTracingRepair = false;
      for (const result of results) {
        const commit = activeGit(result.folder, ["rev-parse", "HEAD"]);
        const sourceBranch = activeGit(result.folder, [
          "rev-parse",
          "--abbrev-ref",
          "HEAD",
        ]);
        const dirty = provenance.dirty(
          result.folder,
          result.inputs,
          result.traversals,
          result.searchPaths,
        );
        if (
          dirty === undefined &&
          (!result.provenanceInspected || provenance.inspectionFailed) &&
          (commit !== undefined ||
            sourceBranch !== undefined ||
            provenance.hasRepository(result.folder))
        ) {
          out(
            `warning: ${result.name}: Git provenance is incomplete; git.dirty is omitted.`,
          );
        }
        try {
          const source = flags["no-source"] === "true" ? {} : await uploadAgentSource(login, result);
          const rotateThisDeployment = rotateTracingKey;
          rotateTracingKey = false;
          const deployed = await configuredApi(
            login,
            "POST",
            `/agents/${encodeURIComponent(result.name)}/deployments`,
            {
              branch,
              ...(rotateThisDeployment ? { rotateTracingKey: true } : {}),
              ...(flags.restricted === "true" ? { restricted: true } : {}),
              bundle: result.bundle,
              manifest: { ...result.manifest, ...source },
              ...(flags.message === undefined
                ? {}
                : { message: flags.message }),
              git: {
                ...(commit === undefined ? {} : { commit }),
                ...(sourceBranch === undefined ? {} : { branch: sourceBranch }),
                ...(dirty === undefined ? {} : { dirty }),
              },
            },
          );
          const d = deployed.deployment;
          out(
            deployed.reused
              ? `${result.name} v${d.number} is already the latest on ${branch}; nothing changed.`
              : `Deployed ${result.name} v${d.number} to ${branch}.`,
          );
          out(`  ${branch} URL:      ${deployed.branch.url}`);
          out(
            `  production URL: ${deployed.productionUrl}${deployed.branch.production ? `  (${branch} is production)` : `  (serves ${deployed.agent.productionBranch}${deployed.agent.production ? ` v${deployed.agent.production.number}` : ", empty so far"})`}`,
          );
          if (deployed.reporting?.ok)
            out(
              `Runs report to ${login.organizationName ?? "your organization"} / ${login.projectName ?? login.project ?? "your project"}.`,
            );
          else if (deployed.reporting) {
            out(safeMessage(deployed.reporting.reason));
            if (
              ["key_exists", "partial_secrets"].includes(
                deployed.reporting.code,
              )
            ) {
              needsTracingRepair = true;
            }
          }
          if (deployed.branch.production && source.source?.some(file => file.path === "policy.md")) out("  LittleDB's reviewer reads this agent's policy.md.");
          if (flags.restricted === "true") {
            // A service from before this option takes the deployment and ignores the word.
            if (d.restricted !== true) throw new CliError(`This LittleDB service can't restrict an agent's code yet, so ${result.name} v${d.number} runs with its keys.`);
            out(`  Its code runs without its keys and reaches only the hosts in agent.ts. After some chats, see what it missed with littledb network ${result.name} --branch ${branch}`);
          }
          if (deployed.changedCode === true) {
            const control = await littledbConnection({ ...flags, key: login.key });
            const exact = flags.exact === "true";
            await codeChangeAfterDeploy((method, path, body) => littledbApi(flags, method, path, body, { scopedConnection: control }),
              { agent: result.name, deployment: d.id, exact }, out).catch((error: unknown) => {
              if (exact) throw error;
              out(`warning: Your code is deployed. LittleDB couldn't say what became of its own change to it: ${formatCliError(error, { verbose })}`);
            });
          } else if (flags.exact === "true") {
            out(deployed.branch.production ? "  LittleDB has no change to this agent's code, so there was nothing to drop." : `  LittleDB changes only the code in production. --exact did nothing on ${branch}.`);
          }
          out(`Next: littledb chat ${result.name} --branch ${branch}`);
          if (!deployed.reused && d.number === 1 && deployed.agent.users === "signed" && deployed.agent.allowedOrigins?.length === 0) {
            out("  This agent is private. With project write access, use this command with your site's exact origin to allow anonymous visitors.");
            out(`  ${privateAgentOpening(result.name)}`);
          }
          if (!deployed.branch.production)
            out(`  To ship it: littledb promote ${result.name} ${branch}`);
          if (withChecks) {
            const files = checks.get(result.folder)!;
            const control = files.length ? await littledbConnection({ ...flags, key: login.key }) : undefined;
            await applyChecks(result.folder, `harness:${result.name}`, files, {
              project: control?.project,
            }, out, checksWarning, control);
          }
        } catch (error) {
          if (!all) throw error;
          failures.push(result.name);
          out(
            `Failed ${result.name}: ${formatCliError(error, { verbose })}`,
          );
        }
      }
      if (needsTracingRepair) {
        out("Repair (the old tracing key stops working):");
        out(
          `littledb deploy ${args[0] ?? (all ? "agents" : ".")} ${all ? "--all " : ""}--branch ${branch} ${flags["no-source"] === "true" ? "--no-source " : ""}--rotate-tracing-key`,
        );
      }
      if (failures.length)
        throw new CliError(
          `Workspace deployment incomplete: ${failures.join(", ")}. Successful uploads remain deployed; retry the command to reuse unchanged versions.`,
        );
      return;
    }

    case "pull": {
      const workflow = flags.workflow !== undefined || flags.types !== undefined;
      const pullFlags = ["url", "key", "project", "littledb-url", "force", "workflow", "types"];
      if (args.length < 1 || args.length > 2 || Object.keys(flags).some((flag) => !pullFlags.includes(flag))) {
        throw new CliError("Usage: littledb pull <agent> [dir] [--force]");
      }
      if (flags.force !== undefined && flags.force !== "true") throw new CliError("--force takes no value.");
      const name = args[0]!;
      if (!NAME_PATTERN.test(name)) throw new CliError(workflow ? "Invalid workflow name." : "Invalid agent name.");
      const folder = args[1] ?? name;
      if (workflow) {
        if (flags.workflow !== undefined && flags.workflow !== "true") throw new CliError("--workflow takes no value.");
        if (flags.types !== undefined && flags.types !== "true") throw new CliError("--types takes no value.");
        const files = await readWorkflowPull(await littledbConnection(flags), name, flags.types === "true");
        return writeAgentFolder(folder, files, flags.force === "true", out);
      }
      return pullAgent(flags, name, folder);
    }

    case "datasets": {
      if (args[0] === "import" || args[0] === "export") {
        const request = scopedLittleDbApi();
        return runProjectFiles(args[0] === "import" ? "import" : "dataset-export", args.slice(1), flags, missingValues,
          (method, path, body, signal) => request(flags, method, path, body, signal ? { signal } : undefined), line => { process.stderr.write(`${line}\n`); }, process.stdout);
      }
      if (args[0] !== "files") throw new CliError(`Usage: littledb ${datasetFilesUsage}\nRun littledb datasets --help for import and export.`);
      return inspectFiles("dataset", args.slice(1), flags, missingValues);
    }

    case "traces":
    case "agents": {
      const subCommand = `${command} ${args[0]}`;
      if (subCommand === "traces export") {
        const request = scopedLittleDbApi();
        return runProjectFiles("trace-export", args.slice(1), flags, missingValues,
          (method, path, body, signal) => request(flags, method, path, body, signal ? { signal } : undefined), line => { process.stderr.write(`${line}\n`); }, process.stdout);
      }
      if (subCommand === "traces files") return inspectFiles("trace", args.slice(1), flags, missingValues);
      if (Object.hasOwn(subAgentCommands, subCommand)) {
        return runSubAgents(subCommand as SubAgentCommand, args.slice(1), flags, missingValues);
      }
      if (command === "traces") throw new CliError(`Usage: littledb traces sub-agents|sub-agent|files|flag|compare|rerun|export. Run littledb help.`);
      if (args[0] === "settings") return runAgentSettings(argv, scopedLittleDbApi(), out);
      if (args[0] === "code-editing") {
        const request = flags.mode === undefined ? littledbApi : scopedLittleDbApi();
        return runCodeEditing(argv, request, out);
      }
      const { agents } = await api<{ agents: any[] }>(flags, "GET", "/agents");
      if (agents.length === 0)
        return out("No agents yet. Deploy one: littledb deploy <folder>");
      for (const agent of agents)
        out(
          `${agent.name}  production: ${agent.productionBranch}${agent.production ? ` v${agent.production.number}` : " (empty)"}  ${agent.productionUrl}`,
        );
      return;
    }

    case "status": {
      const name = need(args[0], "status <agent>");
      const connection = await config(flags);
      const agent = (
        await configuredApi(connection, "GET", `/agents/${name}`)
      ).agent;
      out(`${agent.name}`);
      out(
        `  production: ${agent.productionBranch}${agent.production ? ` v${agent.production.number}` : " (empty)"}  ${agent.productionUrl}`,
      );
      const promptFailure = await showAgentSubjectVersions("status", name, flags, connection)
        .catch((error: unknown) => ({ error }));
      out(
        `  users: ${agent.users}   origins: ${agent.allowedOrigins.join(", ")}`,
      );
      const productionDeployment = agent.deployments.find(
        (deployment: { id: string }) => deployment.id === agent.production?.id,
      );
      // The deployment list is capped at 100; a long-lived production version may be older.
      const schedules: readonly (ScheduleSpec | ScheduleStatus)[] =
        productionDeployment !== undefined
          ? productionDeployment.manifest.schedules
          : agent.production === null
            ? []
            : (
                await api<{ schedules: ScheduleStatus[] }>(
                  flags,
                  "GET",
                  `/agents/${encodeURIComponent(agent.name)}/schedules`,
                )
              ).schedules;
      out(`  schedules:${schedules.length === 0 ? " none on production" : ""}`);
      for (const schedule of schedules) {
        if ("runnable" in schedule && !schedule.runnable)
          out(
            `    ${schedule.id}: not runnable. ${schedule.reason}`,
          );
        else
          out(
            `    ${schedule.id}: ${schedule.cron} (${schedule.timezone}), session ${schedule.session}, catch-up ${schedule.catchUp ? "on" : "off"}`,
          );
      }
      out(`  branches:`);
      for (const b of agent.branches)
        out(
          `    ${b.production ? "*" : " "} ${b.name.padEnd(20)} v${String(b.deployment.number).padEnd(4)} ${b.url}`,
        );
      out(`  versions:`);
      for (const d of agent.deployments.slice(0, 10))
        out(
          `      v${String(d.number).padEnd(4)} ${d.branch.padEnd(20)} ${d.createdAt.slice(0, 16).replace("T", " ")}  ${d.message ?? ""}`,
        );
      if (promptFailure) throw promptFailure.error;
      return;
    }

    case "versions": {
      const name = need(args[0], "versions <agent>");
      const connection = await config(flags);
      const agent = (
        await configuredApi(connection, "GET", `/agents/${name}`)
      ).agent;
      out("Code deployments");
      for (const d of agent.deployments.filter(
        (d: any) => flags.branch === undefined || d.branch === flags.branch,
      )) {
        const serving = agent.branches
          .filter((b: any) => b.deployment.id === d.id)
          .map((b: any) => (b.production ? `${b.name}*` : b.name));
        out(
          `v${String(d.number).padEnd(4)} ${d.branch.padEnd(20)} ${d.createdAt.slice(0, 16).replace("T", " ")}  ${d.git?.commit?.slice(0, 7) ?? "       "}${d.git?.dirty ? "+" : " "} ${d.message ?? ""}${serving.length ? `  [serving: ${serving.join(", ")}]` : ""}`,
        );
      }
      return showAgentSubjectVersions("versions", name, flags, connection);
    }

    case "history": {
      const { history } = await api<{ history: any[] }>(
        flags,
        "GET",
        `/agents/${need(args[0], "history <agent>")}/history`,
      );
      for (const h of history) {
        out(
          `${h.at.slice(0, 16).replace("T", " ")}  ${h.action.padEnd(10)} ${h.branch.padEnd(20)} ${h.previous ? `v${h.previous.number} -> ` : ""}${h.deployment ? `v${h.deployment.number}` : ""} ${h.detail ?? ""}`,
        );
      }
      return;
    }

    case "promote": {
      const usage = "promote <agent> <branch|vN> [--to <branch>] [--project <slug>]";
      const agent = need(args[0], usage);
      const from = need(args[1], usage);
      if (args.length !== 2 || missingValues.size) throw new CliError(`Usage: littledb ${usage}`);
      if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");

      const saved = !flags.key && !process.env.LITTLEDB_MANAGEMENT_KEY;
      const connection = saved ? await savedApiConnection(flags.project) : await config(flags);
      const explicitUrl = flags["littledb-url"] ?? flags.url;
      if (saved && explicitUrl) assertSavedDestination(connection.url, explicitUrl);
      const send = <T>(method: string, path: string, body?: unknown) => saved
        ? littledbApi<T>(flags, method, path, body, { scopedConnection: connection })
        : configuredApi<T>(connection, method, path, body);
      const path = `/agents/${encodeURIComponent(agent)}`;
      const current = await send<{
        agent?: { productionBranch: string; production: { id: string } | null; productionUrl: string };
        message?: string;
      }>("GET", path);
      const detail = current.agent;
      if (!detail) throw new CliError(current.message ?? "LittleDB did not return the agent's production deployment.");
      if (typeof detail.productionBranch !== "string" || !NAME_PATTERN.test(detail.productionBranch) ||
          (detail.production !== null && (typeof detail.production?.id !== "string" || !detail.production.id || detail.production.id.length > 200))) {
        throw new CliError("LittleDB did not return a valid production pointer.");
      }
      const expected = { productionBranch: detail.productionBranch, productionDeploymentId: detail.production?.id ?? null };
      const result = await send<{
        branch?: { name: string; deployment: { number: number }; production: boolean; url: string };
        productionUrl?: string;
        message?: string;
      }>("POST", `${path}/promote`, { from, ...(flags.to === undefined ? {} : { to: flags.to }), expected });
      const { branch } = result;
      if (!branch) throw new CliError(result.message ?? "LittleDB did not confirm the promotion.");
      return out(
        `${branch.name} now serves v${branch.deployment.number}.\n` +
          (branch.production
            ? `  production URL: ${result.productionUrl ?? detail.productionUrl}`
            : `  ${branch.name} URL: ${branch.url}`),
      );
    }

    case "rollback": {
      const agent = need(args[0], "rollback <agent> [--branch <b>] [--to vN]");
      const { branch, productionUrl } = await api(
        flags,
        "POST",
        `/agents/${agent}/rollback`,
        {
          ...(flags.branch === undefined ? {} : { branch: flags.branch }),
          ...(flags.to === undefined ? {} : { to: flags.to }),
        },
      );
      return out(
        `${branch.name} is back on v${branch.deployment.number}${branch.production ? `, and the production URL serves it: ${productionUrl}` : "."}`,
      );
    }

    case "production": {
      const agent = need(args[0], "production <agent> <branch>");
      const result = await api(flags, "POST", `/agents/${agent}/production`, {
        branch: need(args[1], "production <agent> <branch>"),
      });
      return out(
        `${result.agent.productionBranch} is production now (v${result.agent.production?.number}). The production URL follows it.`,
      );
    }

    case "branch": {
      if (args[0] !== "delete")
        throw new CliError("Usage: littledb branch delete <agent> <branch>");
      await api(
        flags,
        "DELETE",
        `/agents/${need(args[1], "branch delete <agent> <branch>")}/branches/${need(args[2], "branch delete <agent> <branch>")}`,
      );
      return out(
        `Deleted ${args[2]}. Its URL stops working; its versions stay.`,
      );
    }

    case "url": {
      const agent = (
        await api(
          flags,
          "GET",
          `/agents/${need(args[0], "url <agent> [--branch <b>]")}`,
        )
      ).agent;
      if (flags.branch === undefined) return out(agent.productionUrl);
      const branch = agent.branches.find((b: any) => b.name === flags.branch);
      if (branch === undefined)
        throw new CliError(`${agent.name} has no branch ${flags.branch}.`);
      return out(branch.url);
    }

    case "network": {
      if (args.length > 1) throw new CliError(`Usage: littledb ${agentNetworkUsage}`);
      const connection = await config(flags);
      return showAgentNetwork(args[0], flags, path => configuredApi(connection, "GET", path), out);
    }

    case "secrets": {
      if (flags["all-agents"] === "true")
        return projectSecrets(args[0], args[1], flags);
      const [action, agent, name] = args;
      if (action === "list") {
        const { secrets } = await api<{
          secrets: (SecretListRow & { branch?: string | null })[];
        }>(
          flags,
          "GET",
          `/agents/${need(agent, "secrets list <agent>")}/secrets`,
        );
        for (const s of secrets)
          out(formatSecretRow(s, s.branch ?? "all branches"));
        return;
      }
      const query =
        flags.branch === undefined
          ? ""
          : `?branch=${encodeURIComponent(flags.branch)}`;
      if (action === "set") {
        need(agent, "secrets set <agent> <NAME>");
        need(name, "secrets set <agent> <NAME>");
        const value = await readSecret(name!);
        await api(flags, "PUT", `/agents/${agent}/secrets/${name}${query}`, {
          value,
        });
        return out(
          `Set ${name} for ${agent}${flags.branch === undefined ? "" : ` on ${flags.branch}`}. The next message loads it.`,
        );
      }
      if (action === "rm") {
        const { deleted } = await api(
          flags,
          "DELETE",
          `/agents/${need(agent, "secrets rm <agent> <NAME>")}/secrets/${need(name, "secrets rm <agent> <NAME>")}${query}`,
        );
        return out(deleted ? `Removed ${name}.` : `${name} was not set.`);
      }
      throw new CliError("Usage: littledb secrets set|list|rm <agent> [NAME]");
    }

    case "triggers": {
      const [first, name, id] = args;
      const projectList = args.length === 0;
      // With a single positional argument, even an agent named "run" is a list target.
      const action = args.length === 1 ? undefined : first;
      const itemActions = ["show", "run", "pause", "resume", "approve", "decline", "remove", "logs"];
      const connectionFlags = ["url", "littledb-url", "key", "project", "json"];
      const allowed = projectList ? [...connectionFlags, "failing", "cursor"] : [...connectionFlags, "scope",
        ...(action === "approval" ? [] : ["owner"]),
        ...(action === undefined ? ["status", "cursor"] : []),
        ...(action === "logs" ? ["cursor"] : []),
        ...(action === "show" ? ["source"] : []),
        ...(action === "run" ? ["fire"] : []),
      ];
      for (const flag of Object.keys(flags)) {
        if (!allowed.includes(flag)) throw new CliError(`Unknown triggers flag --${flag}.`);
        if (missingValues.has(flag)) throw new CliError(`Supply a value for --${flag}.`);
      }
      for (const flag of ["fire", "source", "json", "failing"]) {
        if (flags[flag] !== undefined && flags[flag] !== "true") throw new CliError(`Use --${flag} without a value.`);
      }
      if (action !== undefined && args.length !== 3) {
        throw new CliError("Usage: littledb triggers <agent> or littledb triggers <action> <agent> <id> --owner <owner>.");
      }
      const send = scopedLittleDbApi(async options => {
        if (process.env.LITTLEDB_SESSION_TOKEN && options.key === undefined) {
          const connection = projectSessionConnection(options.project ?? process.env.LITTLEDB_PROJECT);
          const selected = options["littledb-url"] ?? options.url;
          if (selected !== undefined) assertSavedDestination(connection.url, selected);
          return connection;
        }
        return directProjectConnection(options);
      });
      const query = new URLSearchParams();
      if (flags.cursor !== undefined) query.set("cursor", flags.cursor);
      if (projectList) {
        if (flags.failing) query.set("filter", "failing");
        const result = await send<{ items: { agent: string; kind: string; id: string; status: string; nextAt: string | null }[];
          nextCursor: string | null; available?: boolean }>(flags, "GET", `/triggers${query.size ? `?${query}` : ""}`);
        if (flags.json) return writeJson(result);
        for (const item of result.items) {
          out(`${item.agent}  ${item.kind} ${item.id}  ${item.status}${item.nextAt ? `  next ${item.nextAt}` : ""}`);
        }
        if (result.items.length === 0) out(result.available === false ? "Project starts are unavailable." :
          flags.failing ? "No failing starts." : "No scheduled or triggered starts.");
        if (result.nextCursor !== null) out(`Next cursor ${result.nextCursor}`);
        return;
      }
      const agent = (action === undefined ? first : name)!;
      if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
      const base = `/agents/${encodeURIComponent(agent)}/triggers`;
      if (argv.filter(arg => arg === "--scope" || arg.startsWith("--scope=")).length > 1) {
        throw new CliError("Choose one trigger scope.");
      }
      if (flags.scope !== undefined) {
        if (!/^(?:production|branch:[a-z0-9][a-z0-9._-]{0,62})$/.test(flags.scope)) throw new CliError("Invalid trigger scope.");
        query.set("scope", flags.scope);
      }
      if (action === undefined) {
        if (flags.status !== undefined) query.set("status", flags.status);
        if (flags.owner !== undefined) query.set("owner", flags.owner);
        const result = await send<{ approval: string; items: {
          kind: string; scope: string; owner: string | null; id: string; status: string;
          reason?: unknown;
          capBlock?: { reason: "project_cap" | "user_cap"; resetsAt: number };
        }[]; nextCursor: string | null }>(
          flags, "GET", `${base}${query.size ? `?${query}` : ""}`);
        if (flags.json) return writeJson(result);
        out(`Approval ${result.approval}`);
        for (const item of result.items) {
          const scope = item.kind === "trigger" ? `  owner ${JSON.stringify(item.owner)}  scope ${item.scope}` : "";
          const cap = item.capBlock ? `  ${item.capBlock.reason.replace("_", " ")} resets at ${new Date(item.capBlock.resetsAt).toISOString()}` : "";
          const reason = triggerReasonWords(item.reason);
          out(`${item.kind} ${item.id}  ${item.status}${scope}${cap}${reason ? `  ${reason}` : ""}`);
        }
        if (result.nextCursor !== null) out(`Next cursor ${result.nextCursor}`);
        return;
      }
      if (action === "approval") {
        if (id !== "auto" && id !== "ask") throw new CliError("Usage: littledb triggers approval <agent> auto|ask.");
        const result = await send(flags, "PUT", `${base}/approval${query.size ? `?${query}` : ""}`, { mode: id });
        return flags.json ? writeJson(result) : out(`Approval ${id}.`);
      }
      if (!itemActions.includes(action)) throw new CliError(`Unknown triggers action ${action}.`);
      const owner = need(flags.owner, `triggers ${action} <agent> <id> --owner <owner>`);
      if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id!) || owner === "." || owner === ".." || owner.includes("\0")) {
        throw new CliError("Invalid trigger owner or ID.");
      }
      const target = `${base}/${encodeURIComponent(owner)}/${encodeURIComponent(id!)}`;
      const suffix = action === "show" ? (flags.source ? "/snapshot" : "") : action === "remove" ? "" : `/${action}`;
      const path = `${target}${suffix}${query.size ? `?${query}` : ""}`;
      if (action === "logs") {
        const result = await send<{ items: {
          at: string; wakeId?: string; traceId?: string; status: string; reason?: unknown;
        }[]; nextCursor: string | null }>(flags, "GET", path);
        if (flags.json) return writeJson(result);
        for (const item of result.items) {
          const { at, status, wakeId, traceId } = item;
          if (status === "turn_incomplete") {
            out(JSON.stringify({ at, status: "Turn failed or interrupted", wakeId, traceId }));
          } else if (status === "refused") {
            out(JSON.stringify({ at, status, wakeId, traceId, reason: triggerReasonWords(item.reason) }));
          } else {
            out(JSON.stringify(item));
          }
        }
        if (result.nextCursor !== null) out(`Next cursor ${result.nextCursor}`);
        return;
      }
      if (action === "show" && !flags.source && !flags.json) {
        const result = await send<{ reason?: unknown }>(flags, "GET", path);
        return writeJson({ ...result, reason: triggerReasonWords(result.reason), message: undefined });
      }
      const result = await send(flags, action === "show" ? "GET" : action === "remove" ? "DELETE" : "POST", path,
        action === "run" && flags.fire ? { fire: true } : undefined);
      return writeJson(result);
    }

    case "schedules": {
      for (const flag of Object.keys(flags)) {
        if (flag === "branch")
          throw new CliError(
            "Schedules run on production only; --branch is not supported.",
          );
        if (!["url", "key", "project"].includes(flag))
          throw new CliError(`Unknown schedules flag --${flag}.`);
      }
      const [first, name, id] = args;
      if (first === "run" || first === "pause" || first === "resume") {
        const usage = `schedules ${first} <agent> <id>`;
        need(name, usage);
        need(id, usage);
        if (args.length !== 3) throw new CliError(`Usage: littledb ${usage}`);
        const path = `/agents/${encodeURIComponent(name!)}/schedules/${encodeURIComponent(id!)}/${first}`;
        if (first === "run") {
          const result = await api<{
            queued: boolean;
            chatId: string;
            reason?: string;
          }>(flags, "POST", path);
          return out(
            result.queued
              ? `Queued ${id} in chat ${result.chatId}.`
              : `${id} was not queued${result.reason === undefined ? "." : `: ${result.reason}`}`,
          );
        }
        const { schedule } = await api<{ schedule: ScheduleStatus }>(
          flags,
          "POST",
          path,
        );
        return out(
          first === "pause"
            ? `Paused ${id}.`
            : `Resumed ${id}; next run ${schedule.nextAt ?? "not scheduled"}.`,
        );
      }
      const agent = need(first, "schedules <agent>");
      if (args.length !== 1)
        throw new CliError(
          "Usage: littledb schedules <agent>, or schedules run|pause|resume <agent> <id>",
        );
      const { schedules } = await api<{ schedules: ScheduleStatus[] }>(
        flags,
        "GET",
        `/agents/${encodeURIComponent(agent)}/schedules`,
      );
      if (schedules.length === 0) return out("No schedules on production.");
      for (const schedule of schedules) {
        out(
          `${schedule.id}  ${schedule.runnable ? (schedule.paused ? "paused" : "active") : "not runnable"}`,
        );
        if (!schedule.runnable)
          out(`  ${schedule.reason}`);
        else
          out(
            `  ${schedule.cron} (${schedule.timezone}); session ${schedule.session}; catch-up ${schedule.catchUp ? "on" : "off"}`,
          );
        if (schedule.description !== undefined)
          out(`  ${schedule.description}`);
        out(
          `  next: ${schedule.nextAt ?? "-"}  last: ${schedule.lastRunAt ?? "-"}  result: ${schedule.lastResult ?? "-"}`,
        );
      }
      return;
    }

    case "settings": {
      type AgentDetails = { attachments?: unknown };
      type AttachmentReply = { agent?: AgentDetails; settings?: AgentDetails };
      const [action, agent, value] = args;
      if (agentAttachmentFlags.some(flag => flags[flag] !== undefined)) {
        const allowed = ["url", "key", "project", ...agentAttachmentFlags];
        const options = argv.filter(arg => arg.startsWith("--")).map(arg => arg.split("=", 1)[0]);
        if (action !== "set" || args.length !== 2 || !agent || !NAME_PATTERN.test(agent) || missingValues.size ||
            Object.keys(flags).some(flag => !allowed.includes(flag)) || new Set(options).size !== options.length ||
            Object.values(flags).some(value => !value.trim())) {
          throw new CliError(`Usage: littledb ${agentAttachmentUsage}`);
        }
        const attachments = agentAttachmentPatch(flags);
        const path = `/agents/${encodeURIComponent(agent)}/settings`;
        const request = scopedLittleDbApi(flags => directProjectConnection(flags, { projectKeyAcceptsSelector: false }));
        const reply = await agentSettingsRequest(() => request<AttachmentReply>(flags, "PATCH", path, { attachments }), true);
        return writeJson(confirmAgentAttachments((reply?.settings ?? reply?.agent)?.attachments, attachments));
      }
      if (setsTestParams) {
        const allowed = ["url", "key", "project", "test-params", "clear-test-params"];
        if (args.length !== 2 || !agent || !NAME_PATTERN.test(agent) ||
            Object.keys(flags).some(flag => !allowed.includes(flag)) || Object.values(flags).includes("")) {
          throw new CliError(`Usage: littledb ${testParamsUsage}`);
        }
        const testParams = readTestParams(testParamsInput, "test-params") ?? null;
        const request = scopedLittleDbApi(flags => directProjectConnection(flags, { projectKeyAcceptsSelector: false }));
        const reply = await agentSettingsRequest(() => request<{ settings?: { testParams?: unknown } }>(
          flags, "PATCH", `/agents/${encodeURIComponent(agent)}/settings`, { testParams }), true);
        // Compare the serialized JSON values so numeric zero and object key order round-trip.
        const expected = testParams === null ? undefined : JSON.parse(JSON.stringify(testParams));
        if (reply?.settings == null || typeof reply.settings !== "object" || Array.isArray(reply.settings) ||
            !isDeepStrictEqual(reply.settings.testParams, expected)) {
          throw new CliError("LittleDB did not confirm the agent test parameters. Check the current settings before retrying.");
        }
        return out(testParams === null ? "Agent test parameters cleared." : "Agent test parameters saved.");
      }
      if (agentAccessFlags.some(flag => flags[flag] !== undefined)) {
        if (flags.branch !== undefined) throw new CliError("Agent access settings apply to production only. Omit --branch.");
        const allowed = ["url", "key", "project", ...agentAccessFlags];
        const options = argv.filter(arg => arg.startsWith("--")).map(arg => arg.split("=", 1)[0]);
        if (action !== "set" || args.length !== 2 || !agent || !NAME_PATTERN.test(agent) || missingValues.size ||
            Object.keys(flags).some(flag => !allowed.includes(flag)) || new Set(options).size !== options.length ||
            Object.values(flags).some(value => !value.trim())) {
          throw new CliError(`Usage: littledb ${agentAccessUsage}`);
        }
        const patch = agentAccessPatch(flags);
        // Go through LittleDB's project REST write check and audited settings action.
        const request = scopedLittleDbApi(flags => directProjectConnection(flags, { projectKeyAcceptsSelector: false }));
        const reply = await agentSettingsRequest(() => request(flags, "PATCH", `/agents/${encodeURIComponent(agent)}/settings`, patch), true);
        confirmAgentAccess(reply, patch);
        return out("Production agent settings saved.");
      }
      if (action === "set" && (agent === "reviewer-schedule" || agent === "personal-additions") &&
        (args.length !== 2 || (flags["memory-keys"] === undefined && !setsConnectionRoles && connectionUrl === undefined))) {
        const projectFlags = argv.filter((arg) => arg === "--project" || arg.startsWith("--project="));
        const schedule = agent === "reviewer-schedule";
        if (args.length !== 3 || !value || !(schedule ? reviewerSchedules : personalAdditions).includes(value) || projectFlags.length > 1 || missingValues.has("project") ||
          Object.keys(flags).some((flag) => flag !== "project")) {
          throw new CliError(`Usage: littledb ${schedule ? reviewerScheduleUsage : personalAdditionsUsage}`);
        }
        return setReviewerChoice(schedule ? "schedule" : "personalAdditions", value, flags.project);
      }
      if (args.length !== 2 || !agent || (action !== "show" && action !== "set"))
        throw new CliError(`Usage: littledb settings show <agent> [--branch <b>] | settings set <agent> --memory-keys <json> [--branch <b>] | ${connectionRolesUsage} | ${paramsRefreshUrlUsage} | ${turnCallbackUrlUsage} | ${testParamsUsage}`);
      const setting = connectionUrl !== undefined ? `${clearConnectionUrl ? "clear-" : ""}${connectionUrl.flag}`
        : setsConnectionRoles ? (clearRoles ? "clear-memory-roles" : "memory-roles") : "memory-keys";
      const branch = connectionBranch(flags, "settings", action === "set" ? [setting] : []);
      const path = `/agents/${encodeURIComponent(agent)}/settings${branch === undefined ? "" : `?${new URLSearchParams({ branch })}`}`;
      if (action === "show") {
        if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
        if (missingValues.has("branch") || argv.filter(arg => arg === "--branch" || arg.startsWith("--branch=")).length > 1) {
          throw new CliError("Supply --branch once with a branch name.");
        }
        type ConnectionSettings = { memoryKeys?: unknown; memoryRoles?: unknown; paramsRefreshUrl?: unknown; turnCallbackUrl?: unknown; testParams?: unknown };
        const read = () => api<ConnectionSettings & { agent?: AgentDetails; settings?: ConnectionSettings & AgentDetails }>(flags, "GET", path);
        const reply = await agentSettingsRequest(read);
        const connection = reply?.settings ?? reply;
        const details = reply?.settings ?? reply?.agent;
        const savedKeys = reply?.settings && reply.settings.memoryKeys === undefined ? {} : connection?.memoryKeys;
        const memoryKeys = memoryKeyObject(savedKeys, "The service returned invalid connection memory keys.");
        const attachments = showAgentAttachments(details?.attachments);
        const [paramsRefreshUrl, turnCallbackUrl] = connectionUrls.map(({ setting, name }) => {
          const address = connection[setting];
          return address == null ? address : checkedConnectionUrl(address, `The service returned an invalid connection ${name} URL.`);
        });
        const testParams = branch !== undefined || connection.testParams === undefined ? undefined
          : testParamsObject(connection.testParams, "The service returned invalid agent test parameters.");
        const access = agentAccessView(details, reply.settings === undefined ? agent : undefined);
        return writeJson({ memoryKeys, memoryRoles: connectionMemoryRoles(connection.memoryRoles), paramsRefreshUrl, turnCallbackUrl, ...access, ...attachments, testParams });
      }
      if (connectionUrl !== undefined) {
        if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
        const { flag, setting: field, name } = connectionUrl;
        const url = clearConnectionUrl ? null : checkedConnectionUrl(flags[flag], `--${flag} needs an HTTPS address without userinfo or a fragment.`);
        const reply = await agentSettingsRequest(() =>
          api<{ agent?: { name?: string }; paramsRefreshUrl?: unknown; turnCallbackUrl?: unknown }>(flags, "PATCH", path, { [field]: url }));
        const confirmed = reply?.[field] === url || (url === null && reply?.agent?.name === agent && reply[field] === undefined);
        if (!confirmed) throw new CliError(`The service did not confirm the connection ${name} URL.`);
        return out(`Connection ${name} URL ${url === null ? "cleared" : "saved"}.`);
      }
      if (setsConnectionRoles) {
        if (!NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
        const memoryRoles = clearRoles ? null : readRoleList(roleList!);
        const reply = await api<{ agent?: { name?: string }; memoryRoles?: unknown }>(flags, "PATCH", path, { memoryRoles });
        if (memoryRoles === null) {
          // An absent field on the selected agent means no override. An empty list still fixes roles.
          const cleared = reply?.agent === undefined
            ? reply?.memoryRoles === null
            : reply.agent?.name === agent && (reply.memoryRoles === undefined || reply.memoryRoles === null);
          if (!cleared) throw new CliError("The service did not confirm clearing the connection memory roles.");
          return out("Fixed connection memory roles cleared.");
        }
        confirmMemoryRoles(reply?.memoryRoles, memoryRoles);
        return out("Connection memory roles saved.");
      }
      const memoryKeys = readMemoryKeyFlag(flags["memory-keys"], "memory-keys");
      const reply = await api<{ memoryKeys?: unknown }>(flags, "PATCH", path, { memoryKeys });
      memoryKeyObject(reply.memoryKeys, "The service did not confirm the connection memory keys.");
      return out("Connection memory keys saved.");
    }

    case "test-user": {
      const usage = testUserUsage;
      const agent = need(args[0], usage);
      if (args.length !== 1) throw new CliError(`Usage: littledb ${usage}`);
      const branch = connectionBranch(flags, "test-user", ["groups", "name", "roles", "params"]);
      const params = readTestParams(flags.params);
      if ((flags.roles !== undefined || params !== undefined) && !NAME_PATTERN.test(agent)) throw new CliError("Invalid agent name.");
      const roles = flags.roles === undefined ? undefined : readRoleList(flags.roles);
      const keys = flags.groups === undefined ? undefined : readMemoryKeyFlag(flags.groups, "groups");
      if (argv.some((arg, index) => arg === "--name" && (argv[index + 1] ?? "--").startsWith("--")))
        throw new CliError("--name needs a display name.");
      const path = `/agents/${encodeURIComponent(agent)}`;
      let connection: string | undefined;
      if (branch !== undefined) {
        const { agent: detail } = await api<{ agent: { branches: { name: string; connection: string }[] } }>(flags, "GET", path);
        connection = detail.branches.find(({ name }) => name === branch)?.connection;
        if (!connection) throw new CliError("No matching branch.");
      }
      const reply = await api<{ token?: unknown; connection?: unknown }>(flags, "POST", `${path}/test-user`, {
        ...(connection === undefined ? {} : { connection }),
        ...(keys === undefined ? {} : { keys }),
        ...(roles === undefined ? {} : { roles }),
        ...(flags.name === undefined ? {} : { name: flags.name }),
        ...(params === undefined ? {} : { params }),
      });
      if ((roles || params) && (typeof reply?.token !== "string" || !reply.token || (connection && reply.connection !== connection))) {
        throw new CliError("The service did not return a tester token for the selected connection.");
      }
      return writeJson(reply);
    }

    case "users": {
      const action = args[0];
      const setsMode =
        args.length === 2 && (args[1] === "anonymous" || args[1] === "signed");
      if (
        !setsMode &&
        (action === "list" || action === "export" || action === "delete")
      ) {
        const usage = `users ${action} <agent>${action === "list" ? "" : " <user>"} [--branch <b>]${action === "delete" ? " --yes" : ""}`;
        const agent = need(args[1], usage);
        const user = action === "list" ? undefined : need(args[2], usage);
        if (args.length !== (action === "list" ? 2 : 3))
          throw new CliError(`Usage: littledb ${usage}`);
        const allowed = [
          "url",
          "key",
          "project",
          "branch",
          ...(action === "export"
            ? ["out", "files"]
            : action === "delete"
              ? ["yes"]
              : []),
        ];
        for (const flag of Object.keys(flags))
          if (!allowed.includes(flag))
            throw new CliError(`Unknown users ${action} flag --${flag}.`);
        if (
          flags.branch !== undefined &&
          !/^[a-z0-9][a-z0-9._-]{0,62}$/.test(flags.branch)
        )
          throw new CliError("--branch must name a branch.");
        const scope =
          flags.branch === undefined ? "production" : `branch:${flags.branch}`;
        const query = new URLSearchParams({ scope });
        const path = `/agents/${encodeURIComponent(agent)}/users`;
        if (action === "list") {
          let cursor: string | null = null;
          let count = 0;
          const seen = new Set<string>();
          do {
            if (cursor !== null) query.set("cursor", cursor);
            const page = await api<EndUserPage>(
              flags,
              "GET",
              `${path}?${query}`,
            );
            for (const row of page.users) {
              out(
                `${row.user.padEnd(30)} ${row.lastSeen}  ${row.turns} turns  first ${row.firstSeen}`,
              );
              if (row.compute !== undefined)
                out(
                  `  compute, last 30 days: ${row.compute.vcpuSeconds.toFixed(3)} active vCPU-seconds, ${row.compute.browserSeconds.toFixed(3)} browser seconds, ${dollars(row.compute.costUsd)} list-price estimate (not charged)`,
                );
              count++;
            }
            cursor = page.cursor ?? null;
            if (cursor !== null && seen.has(cursor))
              throw new CliError(
                "The service returned a repeated users cursor.",
              );
            if (cursor !== null) seen.add(cursor);
          } while (cursor !== null);
          if (count === 0) out("No end users yet.");
          return;
        }
        if (action === "export") {
          if (flags.files !== undefined) {
            if (flags.files !== "0" && flags.files !== "1")
              throw new CliError("--files is 0 (chats only) or 1.");
            query.set("files", flags.files);
          }
          const data = await api<EndUserExport>(
            flags,
            "GET",
            `${path}/${encodeURIComponent(user!)}/export?${query}`,
          );
          const document = `${JSON.stringify(data, null, 2)}\n`;
          if (flags.out === undefined)
            return void process.stdout.write(document);
          const file = await open(flags.out, "w", 0o600);
          try {
            await file.chmod(0o600);
            await file.writeFile(document);
          } finally {
            await file.close();
          }
          return out(`Exported to ${flags.out}.`);
        }
        if (flags.yes !== "true")
          throw new CliError(
            "Deleting an end user requires --yes. Export their data first if you need a copy.",
          );
        const result = await api<EndUserDeletion>(
          flags,
          "DELETE",
          `${path}/${encodeURIComponent(user!)}?${query}`,
        );
        out(JSON.stringify(result, null, 2));
        if (!result.complete)
          throw new CliError(
            "Deletion is incomplete. The response names any retained data; retry this command to continue.",
          );
        return;
      }
      const mode = args[1];
      if (mode !== "anonymous" && mode !== "signed")
        throw new CliError("Usage: littledb users <agent> anonymous|signed");
      await api(
        flags,
        "PATCH",
        `/agents/${need(args[0], "users <agent> anonymous|signed")}/settings`,
        { users: mode },
      );
      return out(
        mode === "signed"
          ? "Only signed user tokens from your backend may connect now."
          : "Anonymous visitors may connect now.",
      );
    }

    case "webhooks": {
      const name = need(
        args[0],
        "webhooks <agent> [--callback-hosts <host,...>|--no-callbacks]",
      );
      if (args.length !== 1)
        throw new CliError(
          "Usage: littledb webhooks <agent> [--callback-hosts <host,...>|--no-callbacks]",
        );
      for (const flag of Object.keys(flags))
        if (
          !["url", "key", "project", "callback-hosts", "no-callbacks"].includes(
            flag,
          )
        )
          throw new CliError(`Unknown webhooks flag --${flag}.`);
      if (
        flags["callback-hosts"] !== undefined &&
        flags["no-callbacks"] !== undefined
      )
        throw new CliError("Choose --callback-hosts or --no-callbacks.");
      if (
        flags["no-callbacks"] !== undefined &&
        flags["no-callbacks"] !== "true"
      )
        throw new CliError(
          "Use --no-callbacks to remove every allowed callback host.",
        );
      const path = `/agents/${encodeURIComponent(name)}`;
      if (
        flags["callback-hosts"] !== undefined ||
        flags["no-callbacks"] === "true"
      ) {
        let hosts: readonly string[];
        try {
          hosts = parseWebhookCallbackHosts(
            flags["no-callbacks"] === "true"
              ? []
              : flags["callback-hosts"]!.split(","),
          );
        } catch (error) {
          throw new CliError(
            error instanceof Error ? error.message : String(error),
          );
        }
        await api(flags, "PATCH", `${path}/settings`, {
          webhookCallbackHosts: hosts,
        });
      }
      const [{ agent }, own, inherited] = await Promise.all([
        api<{
          agent: {
            productionUrl: string;
            productionBranch: string;
            webhookCallbackHosts: readonly string[];
          };
        }>(flags, "GET", path),
        api<{ secrets: { name: string; branch: string | null }[] }>(
          flags,
          "GET",
          `${path}/secrets`,
        ),
        api<{ secrets: { name: string }[] }>(flags, "GET", "/secrets"),
      ]);
      const configured =
        own.secrets.some(
          (secret) =>
            secret.name === "WEBHOOK_SECRET" &&
            (secret.branch === null ||
              secret.branch === agent.productionBranch),
        ) ||
        inherited.secrets.some((secret) => secret.name === "WEBHOOK_SECRET");
      out(
        `HTTP webhook: ${agent.productionUrl.replace(/\/+$/, "")}/webhooks/http`,
      );
      out(`WEBHOOK_SECRET: ${configured ? "set" : "not set"}`);
      return out(
        `Callback hosts: ${agent.webhookCallbackHosts.join(", ") || "none"}`,
      );
    }

    case "email": {
      const name = need(
        args[0],
        "email <agent> [--enable|--disable] [--allow <domain-or-address,...>]",
      );
      if (args.length !== 1)
        throw new CliError(
          "Usage: littledb email <agent> [--enable|--disable] [--allow <domain-or-address,...>]",
        );
      for (const flag of Object.keys(flags))
        if (
          !["url", "key", "project", "enable", "disable", "allow"].includes(
            flag,
          )
        )
          throw new CliError(`Unknown email flag --${flag}.`);
      if (flags.enable !== undefined && flags.disable !== undefined)
        throw new CliError("Choose --enable or --disable.");
      for (const flag of ["enable", "disable"])
        if (flags[flag] !== undefined && flags[flag] !== "true")
          throw new CliError(`Use --${flag} without a value.`);
      let email: Partial<AgentEmailSettings>;
      try {
        email = parseAgentEmailSettings({
          ...(flags.enable === "true"
            ? { enabled: true }
            : flags.disable === "true"
              ? { enabled: false }
              : {}),
          ...(flags.allow === undefined
            ? {}
            : {
                allowFrom:
                  flags.allow.trim() === "" ? [] : flags.allow.split(","),
              }),
        });
      } catch (error) {
        throw new CliError(
          error instanceof Error ? error.message : String(error),
        );
      }
      const path = `/agents/${encodeURIComponent(name)}`;
      const { agent } =
        Object.keys(email).length === 0
          ? await api<{ agent: { email: AgentEmailSettings } }>(
              flags,
              "GET",
              path,
            )
          : await api<{ agent: { email: AgentEmailSettings } }>(
              flags,
              "PATCH",
              `${path}/settings`,
              { email },
            );
      out(`Email: ${agent.email.enabled ? "enabled" : "disabled"}`);
      return out(
        `Allowed senders: ${agent.email.allowFrom.join(", ") || "nobody"}`,
      );
    }

    case "retention": {
      const name = need(args[0], "retention <agent> [--idle-days <n>|--off]");
      if (args.length !== 1)
        throw new CliError(
          "Usage: littledb retention <agent> [--idle-days <n>|--off]",
        );
      for (const flag of Object.keys(flags))
        if (!["url", "key", "project", "idle-days", "off"].includes(flag))
          throw new CliError(`Unknown retention flag --${flag}.`);
      if (flags.off !== undefined && flags["idle-days"] !== undefined)
        throw new CliError("Choose --idle-days or --off.");
      if (flags.off !== undefined && flags.off !== "true")
        throw new CliError("Use --off to disable retention.");
      let retention: Partial<AgentRetention> | undefined;
      try {
        if (flags.off === "true")
          retention = parseAgentRetention({ idleDays: null });
        else if (flags["idle-days"] !== undefined)
          retention = parseAgentRetention({
            idleDays: Number(flags["idle-days"]),
          });
      } catch (error) {
        throw new CliError(
          error instanceof Error ? error.message : String(error),
        );
      }
      const path = `/agents/${encodeURIComponent(name)}`;
      const { agent } =
        retention === undefined
          ? await api<{ agent: { retention: AgentRetention } }>(
              flags,
              "GET",
              path,
            )
          : await api<{ agent: { retention: AgentRetention } }>(
              flags,
              "PATCH",
              `${path}/settings`,
              { retention },
            );
      return out(
        agent.retention.idleDays === null
          ? "Retention is off."
          : `Delete end users idle for more than ${agent.retention.idleDays} days.`,
      );
    }

    case "origins": {
      const list = need(args[1], "origins <agent> <origin,...|*>")
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean);
      await api(
        flags,
        "PATCH",
        `/agents/${need(args[0], "origins <agent> <origins>")}/settings`,
        { allowedOrigins: list },
      );
      return out(`Browsers may connect from: ${list.join(", ")}`);
    }

    case "limits": {
      const name = need(
        args[0],
        "limits <agent> [--turns-per-user-per-minute <n>] ...",
      );
      if (args.length !== 1)
        throw new CliError(
          "Usage: littledb limits <agent> [--turns-per-user-per-minute <n>] ...",
        );
      const fields: Record<string, keyof AgentLimits> = {
        "turns-per-user-per-minute": "turnsPerUserPerMinute",
        "turns-per-user-per-day": "turnsPerUserPerDay",
        "new-users-per-address-per-hour": "newUsersPerAddressPerHour",
        "turns-per-connection-per-minute": "turnsPerConnectionPerMinute",
        "max-turn-seconds": "maxTurnSeconds",
        "compute-seconds-per-user-per-day": "computeSecondsPerUserPerDay",
      };
      const values: Record<string, number | null> = {};
      for (const [flag, value] of Object.entries(flags)) {
        if (["url", "key", "project"].includes(flag)) continue;
        if (flag === "max-steps") throw new CliError(`Set the steps with littledb agents settings ${name} --max-steps ${value}.`);
        const field = fields[flag];
        if (field === undefined)
          throw new CliError(
            `Unknown limits flag --${flag}. See littledb help.`,
          );
        values[field] = Number(value);
      }
      let patch: AgentLimitsPatch;
      try {
        patch = parseAgentLimits(values);
      } catch (error) {
        throw new CliError(
          error instanceof Error ? error.message : String(error),
        );
      }
      const path = `/agents/${encodeURIComponent(name)}`;
      const { agent } =
        Object.keys(patch).length === 0
          ? await api<{ agent: { limits: AgentLimits } }>(flags, "GET", path)
          : await api<{ agent: { limits: AgentLimits } }>(
              flags,
              "PATCH",
              `${path}/settings`,
              { limits: patch },
            );
      for (const [field, value] of Object.entries(agent.limits))
        out(`${field.padEnd(30)} ${value}`);
      return;
    }

    case "user-secret": {
      const { secret } = await api(
        flags,
        flags.rotate === "true" ? "POST" : "GET",
        `/agents/${need(args[0], "user-secret <agent>")}/user-secret`,
      );
      return out(secret);
    }

    case "models":
      if (args[0] === "upkeep" || args[0] === "events") {
        return runModelUpkeep(args, flags, missingValues, littledbApi, out, writeJson);
      }
      if (missingValues.has("reason")) throw new CliError("--reason needs a value.");
      return models(args, flags, argv.slice(1));

    case "context":
      return runContext(args, flags, missingValues, littledbApi, out);

    case "outcomes":
      return runOutcomes(args, flags, missingValues, scopedLittleDbApi(), out, writeJson);

    case "shapes": {
      const request = scopedLittleDbApi((flags) => directProjectConnection(flags, { projectKeyAcceptsSelector: false }));
      return runShapes(args, flags, missingValues, (path) => request(flags, "GET", path), out, writeJson);
    }

    case "workflows": {
      const decision = args[0] === "approve" || args[0] === "reject";
      const request = scopedLittleDbApi((flags) => directProjectConnection(flags, {
        projectKeyAcceptsSelector: false, projectKeyOnly: decision && flags.version === undefined,
      }));
      return runWorkflows(
        args, flags, missingValues,
        (method, path, body, onStatus) => request(flags, method, path, body, {
          errorDetails: true,
          ...(onStatus === undefined ? {} : { onStatus }),
        }),
        out, writeJson,
        (line) => { process.stderr.write(`${safeMessage(line)}\n`); },
      );
    }

    case "credits":
      return credits(args, flags);

    case "chat":
      return chat(args[0], flags, chatFiles);

    default:
      throw new CliError(`Unknown command ${command}. Run littledb help.`);
  }
}

async function chat(target: string | undefined, flags: Flags, paths: readonly string[]): Promise<void> {
  const name = need(target, chatUsage);
  const rawUrl = /^https?:\/\//.test(name);
  if (rawUrl && flags.params !== undefined) throw new CliError("Name the agent with littledb chat <agent> to use --params.");
  const params = readTestParams(flags.params);
  const files: AgentUploadFile[] = [];
  for (const path of paths) files.push(await readChatFile(path));
  let url = name;
  let credential: ReturnType<typeof chatCredential> | undefined;
  if (!rawUrl) {
    if (!NAME_PATTERN.test(name)) throw new CliError("Invalid agent name.");
    const service = await config(flags);
    const path = `/agents/${name}`;
    const { agent } = await configuredApi<{ agent: {
      productionUrl: string; productionConnection: string;
      branches: { name: string; url: string; connection: string }[];
    } }>(service, "GET", path);
    const selected = flags.branch === undefined ? { url: agent.productionUrl, connection: agent.productionConnection }
      : agent.branches.find((branch) => branch.name === flags.branch);
    if (!selected) throw new CliError(`${name} has no branch ${flags.branch}.`);
    if (typeof selected.connection !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(selected.connection) ||
        selected.url !== new URL(`/c/${selected.connection}`, service.url).href) {
      throw new CliError("The service did not return a valid chat URL for the selected connection.");
    }
    url = selected.url;
    credential = chatCredential(service, path, selected.connection, params);
  }
  const agent = littleAgent(url, {
    user: credential?.get ?? `anon:terminal-${process.env.USER ?? "user"}-cli`,
    fetch: rawUrl ? fetch : (input, init) => fetch(input, { ...init, redirect: "error" }),
    resizeImages: false,
  });
  try {
    await runTerminalChat(agent, flags, files, rawUrl);
  } finally {
    credential?.close();
  }
}

async function runTerminalChat(agent: ReturnType<typeof littleAgent>, flags: Flags, files: AgentUploadFile[], rawUrl: boolean): Promise<void> {
  const info = await agent.info();
  out(
    `${info.agent} on ${info.branch}${info.version ? ` v${info.version.number}` : ""}. Empty line sends queued files or quits.`,
  );
  const session = agent.chat({
    id: flags.chat ?? `cli-${Date.now()}`,
    ...(flags.context === undefined
      ? {}
      : { context: JSON.parse(flags.context) as Record<string, unknown> }),
  });
  const send = async (line: string): Promise<void> => {
    if (files.length) await session.send({ text: line, files: files.splice(0) });
    else await session.send(line);
    const last = session.messages[session.messages.length - 1];
    for (const part of (last?.role === "assistant" ? last.parts : []) as {
      type: string;
      text?: string;
      toolCallId?: string;
      state?: string;
    }[]) {
      if (part.type === "text") out(part.text);
      else if (part.type.startsWith("tool-"))
        out(`  [${part.type.slice(5)}: ${part.state}]`);
    }
    if (session.error !== undefined) {
      const details = session.errorDetails;
      const error = rawUrl && info.users === "signed" && details instanceof LittleAgentError && details.status === 401
        ? new CliError("This agent requires sign-in. If you have project access, use littledb chat <agent>.")
        : details ?? new CliError(session.error);
      if (!process.stdin.isTTY) throw error;
      out(formatCliError(error, { verbose: process.argv.includes("--verbose") }));
      process.exitCode = 1;
    }
  };
  const handleLine = async (line: string): Promise<void> => {
    if (/^\/file(?:\s|$)/.test(line)) {
      try {
        files.push(await readChatFile(line.slice("/file".length).trim()));
      } catch (error) {
        if (!process.stdin.isTTY) throw error;
        out(formatCliError(error));
      }
    } else if (line !== "" || files.length) {
      await send(line);
    }
  };
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (!process.stdin.isTTY) {
      for await (const line of rl) await handleLine(line.trim());
      if (files.length) await send("");
    } else {
      for (;;) {
        const line = (await rl.question("> ").catch(() => undefined))?.trim();
        if (line === undefined || (line === "" && files.length === 0)) break;
        await handleLine(line);
      }
    }
  } finally {
    rl.close();
  }
}

type ModelChoice = ModelSetting & {
  label: string;
  keyName: string;
  credits: boolean;
  price: { input: number; output: number } | null;
  default: boolean;
};

const saveModels: SaveAgentModels = (flags, agentModels) => saveAgentModels(
  flags, agentModels, () => littledbApi(flags, "PATCH", "/settings", { agentModels }), () => littledbConnection(flags), out,
);

/** `models`: the list lives in LittleDB's settings; a production switch is a LittleDB version, a branch's is its secret. */
async function models(args: string[], flags: Flags, rawArgs: string[]): Promise<void> {
  const [action, id] = args;
  if (action === "who" || rawArgs.some(arg => /^--(?:for|person|reasoning)(?:=|$)/.test(arg))) {
    return runScopedModels(rawArgs, line => { process.stdout.write(`${line}\n`); });
  }
  if (action === "limit" || action === "limits") {
    return runModelLimits(args, flags, littledbApi, saveModels, out);
  }
  if (action === undefined || action === "list") {
    const list = await littledbApi<{
      default: string;
      models: ModelChoice[];
      agents: {
        slug: string;
        liveNumber: number | null;
        setting: string | null;
        model: { id: string; paidBy: string; source: string };
      }[];
    }>(flags, "GET", "/agent-models");
    out("Models agents may run:");
    for (const m of list.models) {
      const price =
        m.price === null
          ? "no price"
          : `$${m.price.input}/$${m.price.output} per M tokens in/out`;
      const payer =
        m.paidBy === "credits"
          ? "LittleDB credits (cost + 5%)"
          : `your key (${m.keyName || "its secret"})`;
      out(
        `  ${m.default ? "*" : " "} ${m.id.padEnd(28)} ${m.label.padEnd(22)} ${price.padEnd(34)} ${payer}`,
      );
    }
    if (list.agents.length > 0) out("Agents:");
    const from = {
      version: "its live version",
      agent: "its setting",
      project: "the project's default",
    } as Record<string, string>;
    for (const a of list.agents)
      out(
        `    ${a.slug.padEnd(28)} ${a.model.id.padEnd(28)} from ${from[a.model.source] ?? a.model.source}${a.liveNumber === null ? "" : ` (v${a.liveNumber})`}`,
      );
    return;
  }
  if (action === "add" || action === "rm") {
    const model = need(id, `models ${action} <provider/model>${action === "add" ? " [--credits|--own-key] [--default]" : ""} ${modelApprovalFlags}`).toLowerCase();
    if (!isModelId(model))
      throw new CliError(
        `Name the model as provider/model, such as deepseek/deepseek-flash.`,
      );
    const view = await littledbApi<ModelSettingsView>(flags, "GET", "/settings");
    const current = view.agentModels.choices.map(modelSetting);
    let next = current.filter((m) => m.id !== model);
    if (action === "add") {
      const was = current.find((m) => m.id === model);
      next = [
        ...next,
        {
          ...was,
          id: model,
          paidBy:
            flags.credits === "true"
              ? "credits"
              : flags["own-key"] === "true"
                ? "key"
                : (was?.paidBy ?? "key"),
          sweep: was?.sweep ?? true,
        },
      ];
    } else if (next.length === current.length) {
      return out(`${model} is not on the list.`);
    } else if (next.length === 0) {
      throw new CliError(
        "Agents need at least one model; add another before removing this one.",
      );
    }
    const { default: stored, newModelCheck } = view.settings?.agentModels ?? {};
    const defaultModel =
      flags.default === "true" && action === "add"
        ? model
        : stored === model
          ? undefined
          : stored;
    const saved = await saveModels(flags, {
      ...(defaultModel === undefined ? {} : { default: defaultModel }),
      ...(newModelCheck === undefined ? {} : { newModelCheck }),
      models: next,
    });
    if (!saved) return;
    if (action === "rm")
      return out(
        `Removed ${model}. Agents running it keep it until they switch.`,
      );
    const added = next[next.length - 1]!;
    return out(
      `${model} is on the list, paid with ${added.paidBy === "credits" ? "LittleDB credits" : "your own key"}${defaultModel === model ? ", and is the default" : ""}.`,
    );
  }
  if (action === "use") {
    const model = need(
      id,
      "models use <provider/model> --agent <a> [--now|--branch <b>]",
    ).toLowerCase();
    const agent = need(
      flags.agent,
      "models use <provider/model> --agent <a> [--now|--branch <b>]",
    );
    if (flags.branch !== undefined) {
      // One branch: its own secret, which wins over LittleDB's answer for that branch alone.
      const query = `?branch=${encodeURIComponent(flags.branch)}`;
      if (model === "default") {
        const { deleted } = await api(
          flags,
          "DELETE",
          `/agents/${encodeURIComponent(agent)}/secrets/LITTLEDB_MODEL${query}`,
        );
        return out(
          deleted
            ? `${flags.branch} runs LittleDB's model again.`
            : `${flags.branch} already runs LittleDB's model.`,
        );
      }
      if (!isModelId(model))
        throw new CliError(
          `Name the model as provider/model, such as deepseek/deepseek-flash, or local/<model>.`,
        );
      await api(
        flags,
        "PUT",
        `/agents/${encodeURIComponent(agent)}/secrets/LITTLEDB_MODEL${query}`,
        { value: model },
      );
      return out(
        `${agent} on ${flags.branch} runs ${model} from its next message, on your key. Production is unchanged.`,
      );
    }
    const harness = flags.harness ?? agent;
    const result = await littledbApi<{
      action: string;
      versionId: string | null;
      proposalId: string | null;
    }>(
      flags,
      "POST",
      `/subjects/harness:${encodeURIComponent(harness)}/model`,
      {
        model,
        ...(flags.now === "true" ? { now: true } : {}),
        ...(flags.message === undefined ? {} : { reason: flags.message }),
      },
    );
    if (result.action === "promoted")
      return out(
        `${agent} runs ${model} now (${result.versionId}). The release watch rolls it back if live scores fall.`,
      );
    if (result.action === "setting")
      return out(
        `${agent} has nothing live yet; its first version runs ${model}.`,
      );
    return out(
      `Proposed switching ${agent} to ${model} (${result.proposalId}). It is tested like any fix and ships when the gates pass. To switch without the tests, use LittleDB in your browser.`,
    );
  }
  throw new CliError(
    "Use littledb models --help for model commands.",
  );
}

type CreditSummary = {
  account: string;
  balanceUsd: number;
  heldUsd: number;
  caps: {
    projectMonthUsd: number | null;
    userDayUsd: number | null;
    agentPerMinute: number | null;
  };
  autoTopUp: { belowUsd: number; amountUsd: number } | null;
  card: boolean;
  month: {
    projectId: string;
    chargeUsd: number;
    costUsd: number;
    calls: number;
  }[];
  compute?: {
    since: string;
    agents: {
      projectId: string;
      agent: string;
      turns: number;
      activeMs: number;
      vcpuSeconds: number;
      browserSeconds: number;
      costUsd: number;
      charged: false;
    }[];
  };
  /** Absent on a service that doesn't charge for stored files. */
  storage?: {
    usdPerGbMonth: number;
    projects: { projectId: string; bytes: number; monthChargeUsd: number }[];
  };
  ledger: {
    at: string;
    kind: string;
    agent: string | null;
    user: string | null;
    model: string | null;
    inputTokens: number;
    outputTokens: number;
    chargeUsd: number;
    note: string | null;
  }[];
};

/** `credits`: the account models on credits are billed to (the agents service's model gateway). */
async function credits(args: string[], flags: Flags): Promise<void> {
  const [action, value] = args;
  const show = (c: CreditSummary) => {
    out(
      `${c.account}: ${dollars(c.balanceUsd)} left${c.heldUsd > 0 ? ` (${dollars(c.heldUsd)} held by calls running now)` : ""}`,
    );
    const cap = (x: number | null, unit: string) =>
      x === null
        ? "none"
        : `${unit === "calls" ? x : dollars(x)}${unit === "calls" ? " calls" : ""}`;
    out(
      `  caps: ${cap(c.caps.userDayUsd, "usd")} per user a day, ${cap(c.caps.projectMonthUsd, "usd")} per project a month, ${cap(c.caps.agentPerMinute, "calls")} per agent a minute`,
    );
    out(
      `  auto top-up: ${c.autoTopUp === null ? "off" : `${dollars(c.autoTopUp.amountUsd)} when below ${dollars(c.autoTopUp.belowUsd)}`}${c.card ? "" : " (no card saved yet: buy once first)"}`,
    );
    for (const m of c.month)
      out(
        `  this month: ${m.calls} calls, ${dollars(m.chargeUsd)} (LittleDB's cost ${dollars(m.costUsd)})`,
      );
    for (const files of c.storage?.projects ?? [])
      out(
        `  stored files: ${(files.bytes / 1_000_000).toFixed(1)} MB now, ${dollars(files.monthChargeUsd)} this month`,
      );
    out("  Compute (not charged), last 30 days:");
    if ((c.compute?.agents.length ?? 0) === 0) out("    No recorded compute.");
    for (const row of c.compute?.agents ?? [])
      out(
        `    ${row.agent}  ${row.turns} turns, ${row.vcpuSeconds.toFixed(3)} active vCPU-seconds, ${row.browserSeconds.toFixed(3)} browser seconds, ${dollars(row.costUsd)} list-price estimate`,
      );
    for (const row of c.ledger.slice(0, 15)) {
      out(
        `    ${row.at.slice(0, 16).replace("T", " ")}  ${row.kind.padEnd(7)} ${dollars(-row.chargeUsd).padStart(11)}  ${row.kind === "call" ? `${row.agent} ${row.model} ${row.inputTokens}/${row.outputTokens} tokens${row.user ? ` ${row.user}` : ""}` : (row.note ?? "")}`,
      );
    }
  };
  if (action === undefined)
    return show(
      (await api<{ credits: CreditSummary }>(flags, "GET", "/credits")).credits,
    );
  if (action === "compute") {
    if (
      args.length > 2 ||
      (value !== undefined && !["off", "record", "credits"].includes(value))
    )
      throw new CliError(
        "Usage: littledb credits compute [off|record|credits]",
      );
    for (const flag of Object.keys(flags))
      if (!["url", "key", "project"].includes(flag))
        throw new CliError(`Unknown compute recording flag --${flag}.`);
    const { settings } =
      value === undefined
        ? await api<{ settings: ProjectSettings }>(flags, "GET", "/settings")
        : await api<{ settings: ProjectSettings }>(
            flags,
            "PATCH",
            "/settings",
            { computeBilling: value },
          );
    return out(
      `Compute recording: ${settings.computeBilling}. Compute is not charged.`,
    );
  }
  if (action === "buy") {
    const { url } = await api<{ url: string }>(
      flags,
      "POST",
      "/credits/checkout",
      { amountUsd: Number(need(value, "credits buy <usd>")) },
    );
    return out(
      `Pay here: ${url}\nThe credit arrives once Stripe confirms the payment; the card is kept for auto top-up.`,
    );
  }
  if (action === "caps") {
    const num = (flag: string) =>
      flags[flag] === undefined
        ? undefined
        : flags[flag] === "off"
          ? null
          : Number(flags[flag]);
    const patch = Object.fromEntries(
      Object.entries({
        userDayUsd: num("user-day"),
        projectMonthUsd: num("project-month"),
        agentPerMinute: num("agent-minute"),
      }).filter(([, v]) => v !== undefined),
    );
    if (Object.keys(patch).length === 0)
      throw new CliError(
        "Usage: littledb credits caps [--user-day <usd>] [--project-month <usd>] [--agent-minute <n>]",
      );
    return show(
      (await api<{ credits: CreditSummary }>(flags, "PATCH", "/credits", patch))
        .credits,
    );
  }
  if (action === "auto") {
    const autoTopUp =
      value === "off"
        ? null
        : {
            belowUsd: Number(
              need(flags.below, "credits auto --below <usd> --amount <usd>"),
            ),
            amountUsd: Number(
              need(flags.amount, "credits auto --below <usd> --amount <usd>"),
            ),
          };
    return show(
      (
        await api<{ credits: CreditSummary }>(flags, "PATCH", "/credits", {
          autoTopUp,
        })
      ).credits,
    );
  }
  throw new CliError(
    "Usage: littledb credits [buy|caps|auto|compute] ...  (littledb help)",
  );
}

type SecretListRow = {
  name: string;
  updatedAt: string;
  updatedBy?: string | null;
};

function formatSecretRow({ name, updatedAt, updatedBy }: SecretListRow, scope: string): string {
  let actor = "";
  if (updatedBy === "littledb") actor = "  by LittleDB";
  else if (updatedBy?.startsWith("user:")) actor = "  by a teammate";
  else if (updatedBy?.startsWith("key:") || updatedBy?.startsWith("agents-key:"))
    actor = "  by a key";
  return `${name.padEnd(30)} ${scope}  ${updatedAt.slice(0, 16).replace("T", " ")}${actor}`;
}

/** `secrets ... --all-agents`: the project's secrets, which every agent gets under its own. */
async function projectSecrets(
  action: string | undefined,
  name: string | undefined,
  flags: Flags,
): Promise<void> {
  if (action === "list") {
    const { secrets } = await api<{ secrets: SecretListRow[] }>(flags, "GET", "/secrets");
    for (const s of secrets) out(formatSecretRow(s, "every agent"));
    return;
  }
  if (action === "set") {
    need(name, "secrets set <NAME> --all-agents");
    await api(flags, "PUT", `/secrets/${name}`, {
      value: await readSecret(name!),
    });
    return out(
      `Set ${name} for every agent in the project. An agent's own ${name} still wins.`,
    );
  }
  if (action === "rm") {
    const { deleted } = await api(
      flags,
      "DELETE",
      `/secrets/${need(name, "secrets rm <NAME> --all-agents")}`,
    );
    return out(deleted ? `Removed ${name}.` : `${name} was not set.`);
  }
  throw new CliError("Usage: littledb secrets set|list|rm [NAME] --all-agents");
}

function need(value: string | undefined, usage: string): string {
  if (value === undefined || value === "")
    throw new CliError(`Usage: littledb ${usage}`);
  return value;
}

if (
  process.argv[1] !== undefined &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  withEnvironmentProxy(() => main(process.argv.slice(2))).catch((error: unknown) => {
    process.stderr.write(
      `${formatCliError(error, { verbose: process.argv.includes("--verbose") })}\n`,
    );
    process.exit(1);
  });
}
