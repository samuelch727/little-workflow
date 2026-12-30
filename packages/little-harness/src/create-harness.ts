import { prepareContext } from "./execution/generate-harness.js";
import { validateContextPolicy } from "./context-policy/policy.js";
import { progressCheckOptions } from "./execution/progress-check-options.js";
import type { ToolSet } from "ai";
import { resolveDynamicWorkflows } from "./dynamic-workflows/config.js";
import { AUTHORED_PLANS_HARNESS_DIR, authoredPlansPersistentDir } from "./dynamic-workflows/authored-plans-store.js";
import { HarnessInputError } from "./errors.js";
import { validateMcpAuthConfig } from "./mcp-config.js";
import { splitMemoryOptions } from "./memory/turn-memory.js";
import { canonicalizePersistentHarnessDir, resolveHarnessMemory } from "./memory/memory.js";
import { MEMORY_FILE_TOOL_NAMES } from "./memory/file-tools.js";
import { SEARCH_FILES_TOOL_NAME } from "./memory/search.js";
import { READ_TOOL_RESULT } from "./runtime/tool-result-reader.js";
import { LOAD_SKILL_TOOL_NAME } from "./skills/load-skill-tool.js";
import { agentDefinitions, modelBindings } from "./sub-agents/definitions.js";
import { resolveTraceOptions } from "./trace/options.js";
import {
  DEFAULT_MAX_CONCURRENT_WORKFLOW_RUNS,
  DEFAULT_MAX_QUEUED_WORKFLOW_RUNS,
} from "./utils/workflow-concurrency.js";
import { HARNESS_AGENT_GROUP_TOOL_NAMES, resolveAgentGroupsOptions } from "./agents/tools.js";
import {
  HARNESS_CHECKPOINT_TOOL_NAMES,
  resolveCheckpointsOptions,
} from "./checkpoints/tools.js";
import { TRIGGER_TOOL_NAMES } from "./triggers/tools.js";
import { DEFAULT_ASK_PERSON_TOOL_NAME } from "./human-input/tool.js";
import type { HumanInputOptions } from "./human-input/types.js";
import type { CreateHarnessOptions, Harness, HarnessWorkflowBudgets, PersistentDir, ResolvedHarnessConfig } from "./types.js";

const HARNESS_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const RESERVED_USER_TOOL_NAMES = new Set([
  "bash",
  READ_TOOL_RESULT,
  "__proto__",
  "constructor",
  "prototype",
  ...HARNESS_AGENT_GROUP_TOOL_NAMES,
  ...HARNESS_CHECKPOINT_TOOL_NAMES,
]);
export const DEFAULT_WORKFLOW_BUDGETS: HarnessWorkflowBudgets = {
  maxModelSteps: 20,
  maxToolCallsPerTurn: 100,
  maxConcurrentToolCalls: 10,
  // Shared with the workflow-run gate so a direct caller of resolveHarnessWorkflowTools that
  // omits budgets is bound by the same numbers a harness would apply.
  maxConcurrentWorkflowRuns: DEFAULT_MAX_CONCURRENT_WORKFLOW_RUNS,
  maxQueuedWorkflowRuns: DEFAULT_MAX_QUEUED_WORKFLOW_RUNS,
};

export function createHarness<TTools extends ToolSet = ToolSet, TExtraBody = unknown>(
  options: CreateHarnessOptions<TTools, TExtraBody>,
): Harness<TTools, TExtraBody> {
  if ("agents" in options) {
    throw new HarnessInputError("The createHarness agents option was renamed to agentGroups.");
  }
  const {
    subAgents,
    models,
    dynamicWorkflows: rawDynamicWorkflows,
    agentGroups: rawAgentGroups,
    checkpoints: rawCheckpoints,
    humanInput: rawHumanInput,
    triggers: rawTriggers,
    ...restOptions
  } = options;
  validateContextPolicy(options.contextPolicy);
  const installedModels = modelBindings(models);
  progressCheckOptions(options.progressCheck, installedModels);
  const userTools = (options.tools ?? {}) as TTools;
  assertSafeUserTools(userTools);
  const triggers = resolveTriggers(rawTriggers);
  if (triggers && TRIGGER_TOOL_NAMES.some(name => Object.hasOwn(userTools, name))) {
    throw new HarnessInputError("Rename tools that collide with the trigger capability.");
  }
  const humanInput = resolveHumanInput(rawHumanInput, userTools);
  validateMcpAuthConfig(options.mcp, [
    ...Object.keys(userTools),
    ...(humanInput === undefined || humanInput.tool === false ? [] : [humanInput.toolName ?? DEFAULT_ASK_PERSON_TOOL_NAME]),
  ], { requireResolver: false });
  for (const name of ["taskTools", "workflowTools"] as const) {
    if (options[name] !== undefined && typeof options[name] !== "boolean") {
      throw new HarnessInputError(`${name} must be a boolean.`);
    }
  }
  if (options.taskTools === false && humanInput !== undefined && humanInput.tool !== false) {
    throw new HarnessInputError(`taskTools: false cannot be used with model-facing humanInput tool ${humanInput.toolName ?? DEFAULT_ASK_PERSON_TOOL_NAME}; it directs the model to await_tasks. Leave taskTools out, or set humanInput.tool: false.`);
  }
  const { fixed, turn } = splitMemoryOptions(options.memory);
  const resolvedMemory = resolveHarnessMemory(fixed);
  assertNoBuiltInFileToolCollisions(options, userTools, resolvedMemory.configs.length > 0 || turn.length > 0);
  const dynamicWorkflows = resolveDynamicWorkflows(rawDynamicWorkflows);
  // A Persistent Dir of the caller's own at that address takes its place, such as one folder for each person.
  const ownPlansDir = options.persistentDirs?.some(
    ({ harnessDir }) => canonicalizePersistentHarnessDir(harnessDir) === AUTHORED_PLANS_HARNESS_DIR,
  );
  const dynamicPlanDirs = dynamicWorkflows && !ownPlansDir ? [authoredPlansPersistentDir<TExtraBody>()] : [];
  const persistentDirs = [
    ...(options.persistentDirs ?? []),
    ...resolvedMemory.persistentDirs,
    ...dynamicPlanDirs,
  ];
  assertUniquePersistentDirs(persistentDirs);
  const config: ResolvedHarnessConfig<TTools, TExtraBody> = {
    ...restOptions,
    tools: userTools,
    subAgents: agentDefinitions(subAgents),
    models: installedModels,
    skills: options.skills ?? [],
    persistentDirs,
    memory: resolvedMemory.configs,
    ...(turn.length === 0 ? {} : { turnMemory: turn }),
    trace: resolveTraceOptions(options.trace, undefined),
    workflowBudgets: resolveWorkflowBudgets(options.workflowBudgets),
    ...(options.workflowBudgets?.maxModelSteps === undefined ? {} : {
      authoredWorkflowStepLimit: options.workflowBudgets.maxModelSteps,
    }),
    ...(dynamicWorkflows ? { dynamicWorkflows } : {}),
    ...(rawAgentGroups === undefined ? {} : { agentGroups: resolveAgentGroupsOptions(rawAgentGroups) }),
    ...(rawCheckpoints === undefined
      ? {}
      : { checkpoints: resolveCheckpointsOptions(rawCheckpoints) }),
    ...(humanInput === undefined ? {} : { humanInput }),
    ...(triggers === undefined ? {} : { triggers }),
  };

  return {
    sessions: options.host.sessions,
    config,
    prepareContext(options) {
      return prepareContext({ ...options, harness: this });
    },
  };
}

function resolveTriggers(input: CreateHarnessOptions["triggers"]): ResolvedHarnessConfig["triggers"] {
  if (input === undefined || input === false) return undefined;
  if (input === true) return { approval: "auto" };
  if (input === null || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => key !== "approval") ||
      (input.approval !== undefined && input.approval !== "auto" && input.approval !== "ask")) {
    throw new HarnessInputError('triggers must be true, false, or an object with approval "auto" or "ask".');
  }
  return { approval: input.approval ?? "auto" };
}

function resolveWorkflowBudgets(overrides: Partial<HarnessWorkflowBudgets> | undefined): HarnessWorkflowBudgets {
  const budgets = {
    ...DEFAULT_WORKFLOW_BUDGETS,
    ...Object.fromEntries(Object.entries(overrides ?? {}).filter(([, value]) => value !== undefined)),
  };
  for (const [name, minimum] of [["maxModelSteps", 1], ["maxToolCallsPerTurn", 0], ["maxConcurrentToolCalls", 1], ["toolDeadlineMs", 1]] as const) {
    const value = budgets[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < minimum)) {
      throw new HarnessInputError(`workflowBudgets.${name} must be an integer >= ${minimum}.`);
    }
  }
  return budgets;
}

function resolveHumanInput(
  humanInput: CreateHarnessOptions["humanInput"],
  userTools: ToolSet,
): HumanInputOptions | undefined {
  if (humanInput === undefined || humanInput === false) return undefined;
  const resolved = humanInput === true ? {} : humanInput;
  if (resolved.tool !== false) {
    const name = resolved.toolName ?? DEFAULT_ASK_PERSON_TOOL_NAME;
    if (!HARNESS_TOOL_NAME.test(name) || RESERVED_USER_TOOL_NAMES.has(name) || Object.hasOwn(userTools, name)) {
      throw new HarnessInputError("humanInput toolName is reserved, invalid, or already a tool.", { toolName: name });
    }
  }
  if (resolved.deliver !== undefined && typeof resolved.deliver !== "function") {
    throw new HarnessInputError("humanInput deliver must be a function.");
  }
  return resolved;
}

/**
 * Memory adds search_files. With bash off, a turn also adds load_skill and the other memory
 * file tools as applicable. Catch collisions before the first turn.
 */
function assertNoBuiltInFileToolCollisions(
  options: CreateHarnessOptions<any, any>,
  userTools: ToolSet,
  hasMemory: boolean,
): void {
  const bashOff = options.runtime?.bash === false;
  const names = [
    ...(bashOff && (hasMemory || (options.skills?.length ?? 0) > 0 || options.mcp !== undefined) ? [LOAD_SKILL_TOOL_NAME] : []),
    ...(hasMemory ? [SEARCH_FILES_TOOL_NAME] : []),
    ...(hasMemory && bashOff ? MEMORY_FILE_TOOL_NAMES : []),
  ];
  for (const name of names) {
    if (Object.hasOwn(userTools, name)) {
      throw new HarnessInputError(
        `The harness adds its own ${name} tool; rename this tool.`,
        { toolName: name },
      );
    }
  }
}

function assertSafeUserTools(userTools: ToolSet): void {
  for (const name of Object.keys(userTools)) {
    if (!HARNESS_TOOL_NAME.test(name) || RESERVED_USER_TOOL_NAMES.has(name)) {
      throw new HarnessInputError("User tool name is reserved or invalid.", { toolName: name });
    }
  }
}

function assertUniquePersistentDirs(persistentDirs: readonly Pick<PersistentDir, "harnessDir">[]): void {
  const seen = new Map<string, string>();
  for (const persistentDir of persistentDirs) {
    const normalized = canonicalizeHarnessDir(persistentDir.harnessDir);
    const existing = seen.get(normalized);
    if (existing !== undefined) {
      throw new HarnessInputError("Persistent Dir harnessDir values must be unique.", {
        harnessDir: persistentDir.harnessDir,
        duplicateOf: existing,
      });
    }
    seen.set(normalized, persistentDir.harnessDir);
  }
}

function canonicalizeHarnessDir(value: string): string {
  if (!value.startsWith("/") || value.includes("\0")) {
    return value;
  }

  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      parts.pop();
    } else {
      parts.push(part);
    }
  }

  return `/${parts.join("/")}`;
}
