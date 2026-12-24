import type { ToolSet } from "ai";
import type { IFileSystem } from "just-bash";
import { join, posix } from "node:path";
import { HarnessInputError } from "../errors.js";
import { resolveHarnessMcpGateway, type ResolvedHarnessMcpGateway, type ResolveHarnessMcpGatewayOptions } from "../mcp.js";
import { resolveSkillsWithWarnings } from "../skills/skill.js";
import { createLoadSkillTool } from "../skills/load-skill-tool.js";
import { withMemorySkill } from "../memory/skill.js";
import { createMemoryFileTools } from "../memory/file-tools.js";
import { createTriggerTools, TRIGGER_TOOL_NAMES, triggersAreTestOnly } from "../triggers/tools.js";
import { toolEffect } from "../tool-effects.js";
import type { snapshotState } from "./snapshot-turn.js";
import { createTaskControlTools } from "../tasks/control-tools.js";
import type { DynamicAllowedCapabilities } from "../dynamic-workflows/types.js";
import { createTraceErrorEnvelope } from "../trace/error.js";
import { withStepToolContext } from "../runtime/step-tools.js";
import type { ToolGate, ToolGateOrigin } from "../tool-gate.js";
import { AGENT_TOOL } from "../sub-agents/definitions.js";
import { createHumanInputTurn } from "../human-input/tool.js";
import { sessionResultsDir } from "../human-input/requests.js";
import { createInTurnShellTaskScope, createShellTaskScope, type ShellTaskRecords, type ShellTaskScope } from "../runtime/shell-tasks.js";
import type { SnapshotTurnCapabilities } from "../snapshot-capabilities.js";
import type { HumanInputAsk } from "../human-input/types.js";
import type {
  FileWriter,
  HarnessEventInput,
  HarnessOrchestrationServices,
  HarnessRuntimeUsage,
  HarnessSandbox,
  HarnessRuntimeOptions,
  HarnessSession,
  HarnessWarning,
  PreparedTurn,
  ResolvedHarnessConfig,
  ResolvedSkill,
} from "../types.js";
import {
  resolveHarnessWorkflowTools,
  workflowHandleFromId,
  type HarnessWorkflow,
  type HarnessWorkflowParentSnapshot,
} from "../workflows.js";
import { createWorkflowInspectionTools } from "../workflows-inspection.js";
import { createDynamicWorkflowTools } from "../dynamic-workflows/tools.js";
import {
  createAgentWorkflowTools,
  createDefineWorkflowTool,
  DEFINE_WORKFLOW_TOOL_NAME,
  offeredAgentWorkflows,
  type AgentWorkflowToolsConfig,
} from "../dynamic-workflows/agent-workflow-tools.js";
import { readAgentWorkflows } from "../dynamic-workflows/agent-workflows-store.js";
import { AUTHORED_PLANS_HARNESS_DIR } from "../dynamic-workflows/authored-plans-store.js";
import { createAgentGroupTools, HARNESS_AGENT_GROUP_TOOL_NAMES } from "../agents/tools.js";
import {
  createCheckpointTools,
  HARNESS_CHECKPOINT_TOOL_NAMES,
} from "../checkpoints/tools.js";
import {
  HARNESS_DYNAMIC_WORKFLOW_TOOL_NAMES,
  HARNESS_TASK_CONTROL_TOOL_NAMES,
  HARNESS_WORKFLOW_INSPECTION_TOOL_NAMES,
  resolveAgentManifest,
} from "../workspace/resolve-agent-manifest.js";

export const RUNTIME_RESERVED_TOOL_NAMES: ReadonlySet<string> = new Set(["bash"]);

export type AssembleTurnToolsOptions<TExtraBody = unknown> = {
  config: ResolvedHarnessConfig<ToolSet, TExtraBody>;
  authorizeHumanInput?: SnapshotTurnCapabilities["humanInput"];
  /** The executable configured tools for this turn (post abstract-tool partitioning). */
  baseTools: ToolSet;
  /** Route inherited MCP through step dispatch and require compatible configured workflows. */
  guardStepTools?: boolean;
  triggerTools?: ReturnType<typeof createTriggerTools> | undefined;
  session: HarnessSession;
  turnId: string;
  extraBody?: TExtraBody | undefined;
  paramsContext?: ResolveHarnessMcpGatewayOptions["paramsContext"];
  emit?: (event: HarnessEventInput) => Promise<void>;
  onMcpWarning?: (warning: HarnessWarning) => void;
  /** Turn-scoped orchestration services (from PreparedTurn); absent when the host has none. */
  orchestration: HarnessOrchestrationServices | undefined;
  taskControlMode?: "in-turn" | "off" | undefined;
  /** Keeps the turn's own background commands across a restart. */
  shellTaskRecords?: ShellTaskRecords | undefined;
  abortSignal?: AbortSignal | undefined;
  /** The turn's file store (PreparedTurn `files`), read for the workflows the agent defined. */
  files?: FileWriter | undefined;
  /** The host's own data dir (PreparedTurn `dataDir`), shared by every session. */
  hostDataDir?: string | undefined;
  /** The exact cached filesystem backing hostDataDir, when the host has no disk. */
  hostDataFs?: IFileSystem | undefined;
};

export type AssembledTurnTools = {
  /** The resolved MCP gateway; the caller owns closing it when the turn ends. */
  mcp: ResolvedHarnessMcpGateway;
  mcpConnectRequested: () => boolean;
  resolvedSkills: ResolvedSkill[];
  manifest: ReturnType<typeof resolveAgentManifest>;
  /** Configured + MCP + workflow + task-control + inspection tools, collision-checked. */
  turnTools: ToolSet;
  warnings: HarnessWarning[];
  shellTasks?: ShellTaskScope;
  /** `ask` for tools' execution context, when the harness has `humanInput`. */
  ask?: HumanInputAsk;
};

/**
 * Assembles the full tool manifest for one turn — the "what can this turn call" half of the
 * tool-dispatch seam, shared by generateHarness and streamHarness so the two loops cannot
 * drift. Dispatch of the assembled tools stays with wrapToolsWithHarnessContext (model
 * calls) and the runtime tool bridge (sandbox calls).
 */
export async function assembleTurnTools<TExtraBody>(
  options: AssembleTurnToolsOptions<TExtraBody>,
): Promise<AssembledTurnTools> {
  const { config, baseTools, session, turnId, orchestration } = options;
  const warnings: HarnessWarning[] = [];
  let mcpConnectRequested = false;
  const warn = (warning: HarnessWarning) => {
    if (options.onMcpWarning === undefined) warnings.push(warning);
    else options.onMcpWarning(warning);
  };
  // A credential wired by hand that is too short to search for in a server's answers (D17).
  const onCredentialNotSearched = (metadata: { server: string } & ({ header: string } | { parameter: string })) => {
    const name = "header" in metadata ? `header ${metadata.header}` : `query parameter ${metadata.parameter}`;
    warn({
      code: "mcp_credential_not_searched",
      message: `The ${name} of MCP server ${metadata.server} is shorter than 12 characters, so it is not removed from the server's answers.`,
      metadata,
    });
  };
  const mcp = config.mcp?.servers.some((server) => server.auth !== undefined)
    ? await resolveHarnessMcpGateway(config.mcp, {
      configuredToolNames: Object.keys(baseTools),
      turn: {
        session: session.id,
        turnId,
        extraBody: options.extraBody,
        ...(options.abortSignal === undefined ? {} : { signal: options.abortSignal }),
      },
      paramsContext: options.paramsContext,
      onUnavailable: async (metadata) => {
        // The warning may name the header a refusal is about; the event keeps its fixed shape.
        warn({ code: "mcp_server_unavailable", message: metadata.reason, metadata });
        const event = { server: metadata.server, reason: metadata.reason };
        await options.emit?.({ type: "harness.mcp.server_unavailable", metadata: event, payload: event });
      },
      onConnect: async (metadata) => {
        await options.emit?.({ type: "harness.mcp.connect_requested", metadata, payload: metadata });
        mcpConnectRequested = true;
      },
      onCredentialNotSearched,
    })
    : await resolveHarnessMcpGateway(config.mcp, { onCredentialNotSearched });

  try {
    const turnSkills = [...config.skills, ...mcp.skills];
    const resolvedSkillsResult = await resolveSkillsWithWarnings(turnSkills, {
      skillMaxRisk: config.skillMaxRisk,
      skillOidcToken: config.skillOidcToken,
    });
    const resolvedSkills = resolvedSkillsResult.skills;
    warnings.push(...resolvedSkillsResult.warnings);
    const manifest = resolveAgentManifest({
      configuredToolNames: Object.keys(baseTools),
      mcpToolNames: Object.keys(mcp.tools),
      taskControlToolNames: HARNESS_TASK_CONTROL_TOOL_NAMES,
      workflowInspectionToolNames: HARNESS_WORKFLOW_INSPECTION_TOOL_NAMES,
      dynamicWorkflowToolNames: config.dynamicWorkflows
        ? [
            ...HARNESS_DYNAMIC_WORKFLOW_TOOL_NAMES,
            ...(config.dynamicWorkflows.define === true ? [DEFINE_WORKFLOW_TOOL_NAME] : []),
          ]
        : [],
      agentGroupToolNames: config.agentGroups ? [...HARNESS_AGENT_GROUP_TOOL_NAMES] : [],
      checkpointToolNames: config.checkpoints
        ? [...HARNESS_CHECKPOINT_TOOL_NAMES]
        : [],
      workflows: config.workflows ?? [],
    });
    warnings.push(...manifest.warnings);
    // What workflow and plan steps call: the configured tools, with the caller's harness context,
    // an idempotency key, and recorded results for tools marked with `once`.
    const stepOptions = {
      sessionId: session.id,
      onceDir: workflowDataPath(options, "once"),
      ...(options.hostDataFs === undefined ? {} : { fs: options.hostDataFs }),
    };
    const stepTools = withStepToolContext(baseTools, stepOptions);
    const stepMcpTools = options.guardStepTools ? withStepToolContext(mcp.tools, stepOptions) : mcp.tools;
    const workflowTools = resolveHarnessWorkflowTools(config.workflows, {
      sessionId: session.id,
      turnId,
      originTurnId: turnId,
      dataDir: workflowDataPath(options, "workflows"),
      ...(options.hostDataFs === undefined ? {} : { fs: options.hostDataFs }),
      abortSignal: options.abortSignal,
      budgets: config.workflowBudgets,
      requireInheritedToolDispatch: options.guardStepTools,
      parentSnapshot: workflowParentSnapshot({
        tools: stepTools,
        mcpTools: stepMcpTools,
        skills: resolvedSkills,
        workflows: config.workflows,
        bash: bashSnapshotFromRuntime(config.runtime),
      }),
    });
    const shellTasksAllowed = config.runtime?.bash !== false && config.taskTools !== false;
    const inTurnShellTasks = options.taskControlMode === "in-turn" && shellTasksAllowed
      ? createInTurnShellTaskScope(options.abortSignal, options.shellTaskRecords) : undefined;
    const durableShellTasks = options.taskControlMode === undefined && orchestration !== undefined && shellTasksAllowed
      ? createShellTaskScope({ sessionId: session.id, sessionDataDir: sessionResultsDir(session), services: orchestration }) : undefined;
    const shellTasks = inTurnShellTasks ?? durableShellTasks;
    // Infer only from this configuration, never from stored tasks or queued runs.
    // Keep optional values unresolved until assembly: folder loading may add workflows.
    const offerTaskTools = config.taskTools ?? (
      (config.workflows?.length ?? 0) > 0 || config.agentGroups !== undefined || config.humanInput !== undefined
    );
    const offerWorkflowTools = config.workflowTools ?? (config.workflows?.length ?? 0) > 0;
    const durableTaskControls = orchestration === undefined || (!offerTaskTools && durableShellTasks === undefined)
      ? {}
      : createTaskControlTools({
          sessionId: session.id,
          originTurnId: turnId,
          ledger: orchestration.tasks,
          continuations: orchestration.continuations,
          resumeQueue: orchestration.resumeQueue,
          ...(options.taskControlMode === undefined ? { wakeups: orchestration.wakeups } : { allowParking: false }),
          results: orchestration.results,
          modelFacingSafeOnly: true,
          ...(durableShellTasks === undefined ? {} : { cancelShellTask: durableShellTasks.cancel, shellOnly: !offerTaskTools }),
        });
    const taskControlTools = { ...durableTaskControls, ...inTurnShellTasks?.tools(durableTaskControls.await_tasks) };
    const workflowInspectionTools = !offerWorkflowTools ? {} : createWorkflowInspectionTools({
      sessionId: session.id,
      workflows: manifest.workflows,
      ...(orchestration === undefined
        ? {}
        : {
            tasks: orchestration.tasks,
            workflowQueue: orchestration.workflowQueue,
            results: orchestration.results,
            resultGrants: orchestration.resultGrants,
          }),
    });
    const dynamicWorkflowConfig = config.dynamicWorkflows
      ? {
          sessionId: session.id,
          turnId,
          originTurnId: turnId,
          dataDir: workflowDataPath(options, "dynamic-workflows"),
          ...(options.hostDataFs === undefined ? {} : { fs: options.hostDataFs }),
          dynamic: config.dynamicWorkflows,
          parentSnapshot: {
            tools: stepTools,
            mcpTools: stepMcpTools,
            bash: bashSnapshotFromRuntime(config.runtime),
          },
          model: config.model,
          budgets: config.workflowBudgets,
          bashCapability: bashCapabilityFromRuntime(config.runtime),
          ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
        }
      : undefined;
    // Workflows the agent defined run in one store for the whole host, so the steps the planner
    // wrote in one session are kept in the next. A host without a data dir keeps them per session.
    // A registry, when the host gave one, decides which of them this turn offers.
    let turnTools = baseTools;
    let agentWorkflowConfig: AgentWorkflowToolsConfig | undefined;
    if (dynamicWorkflowConfig !== undefined && config.dynamicWorkflows?.define === true) {
      const offered = await offeredAgentWorkflows(
        options.files === undefined ? [] : await readAgentWorkflows(options.files, AUTHORED_PLANS_HARNESS_DIR),
        config.dynamicWorkflows.registry,
        { sessionId: session.id, turnId },
      );
      warnings.push(...offered.warnings);
      agentWorkflowConfig = {
        ...dynamicWorkflowConfig,
        agentWorkflowsDataDir: agentWorkflowsDataPath(options),
        records: offered.offers,
        takenToolNames: () => new Set(Object.keys(turnTools)),
      };
    }
    const dynamicWorkflowTools = dynamicWorkflowConfig === undefined
      ? {}
      : {
          ...createDynamicWorkflowTools(dynamicWorkflowConfig),
          ...(agentWorkflowConfig === undefined ? {} : createDefineWorkflowTool(agentWorkflowConfig)),
        };
    if (config.taskTools === true && orchestration === undefined) {
      throw new HarnessInputError("taskTools: true requires durable orchestration services for this turn.");
    }
    if (config.agentGroups !== undefined && orchestration === undefined) {
      throw new HarnessInputError("Agent Groups require Harness orchestration services.");
    }
    const agentGroupTools = config.agentGroups === undefined || orchestration === undefined
      ? {}
      : createAgentGroupTools({
          sessionId: session.id,
          originTurnId: turnId,
          ledger: orchestration.tasks,
          agents: config.agentGroups,
          ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
        });
    const checkpointTools = config.checkpoints === undefined
      ? {}
      : createCheckpointTools({
          sessionId: session.id,
          originTurnId: turnId,
          checkpoints: config.checkpoints,
          ...(options.abortSignal === undefined
            ? {}
            : { abortSignal: options.abortSignal }),
        });
    if (config.humanInput !== undefined && orchestration === undefined) {
      throw new HarnessInputError("humanInput needs a host with durable services, such as localHost.");
    }
    const humanInput = config.humanInput === undefined || orchestration === undefined
      ? undefined
      : createHumanInputTurn({
          options: config.humanInput,
          authorize: options.authorizeHumanInput,
          services: { tasks: orchestration.tasks, results: orchestration.results },
          session,
          sessionDataDir: sessionResultsDir(session),
          turnId,
        });
    for (const [additionalTools, source] of [
      [mcp.tools, "MCP gateway"],
      [workflowTools, "workflow"],
      [taskControlTools, "task-control"],
      [options.triggerTools ?? {}, "trigger"],
      [workflowInspectionTools, "workflow-inspection"],
      [dynamicWorkflowTools, "dynamic-workflow"],
      [agentGroupTools, "agent-group"],
      [checkpointTools, "checkpoint"],
      [humanInput?.tools ?? {}, "human-input"],
    ] as const) {
      turnTools = mergedTurnTools(turnTools, additionalTools, source);
    }
    if (agentWorkflowConfig !== undefined) {
      // Last, so a stored workflow whose name another tool now uses is left out, not fatal.
      const agentWorkflows = createAgentWorkflowTools(agentWorkflowConfig);
      warnings.push(...agentWorkflows.warnings);
      turnTools = mergedTurnTools(turnTools, agentWorkflows.tools, "agent-defined workflow");
    }

    // The built-in memory skill joins the turn's skills here, after the workflow snapshot: workflow
    // steps do not see the memory folders, so they do not get the skill either.
    const turnResolvedSkills = withMemorySkill(resolvedSkills, config.memory);
    if (config.runtime?.bash === false) {
      // Without bash the agent cannot cat a skill or edit a memory file, so it gets plain tools
      // for exactly that: one to open skills, and file tools limited to its memory folders.
      turnTools = mergedTurnTools(
        turnTools,
        {
          ...(turnResolvedSkills.length === 0 ? {} : createLoadSkillTool(turnResolvedSkills)),
        },
        "built-in file",
      );
    }
    if (config.memory.length > 0) {
      turnTools = mergedTurnTools(
        turnTools,
        createMemoryFileTools(config.memory, config.runtime?.bash !== false),
        "built-in memory file",
      );
    }

    return {
      mcp,
      mcpConnectRequested: () => mcpConnectRequested,
      resolvedSkills: turnResolvedSkills,
      manifest: {
        ...manifest,
        taskControlToolNames: Object.keys(taskControlTools).sort(),
        workflowInspectionToolNames: Object.keys(workflowInspectionTools).sort(),
      },
      turnTools,
      warnings,
      ...(shellTasks === undefined ? {} : { shellTasks }),
      ...(humanInput === undefined ? {} : { ask: humanInput.ask }),
    };
  } catch (error) {
    try {
      await mcp.close();
    } catch {
      // Preserve the original assembly failure.
    }
    throw error;
  }
}

/** The session-bound host store is only available after snapshot verification. */
export async function prepareTurnTriggers(
  triggers: ResolvedHarnessConfig["triggers"],
  prepared: Pick<PreparedTurn, "triggerStore" | "triggerMode" | "triggerTestSource">,
  gate: ToolGate | undefined,
  snapshot: ReturnType<typeof snapshotState>,
) {
  const store = triggers === undefined ? undefined : prepared.triggerStore;
  const testOnly = triggersAreTestOnly(gate, prepared.triggerMode) || prepared.triggerTestSource !== undefined ||
    (store !== undefined && snapshot?.triggerTestOnly !== undefined && await snapshot.triggerTestOnly());
  const tools = store === undefined ? undefined : createTriggerTools(store, testOnly, prepared.triggerTestSource);
  if (snapshot && tools) {
    // Keep the registry's catalog (and the reviewer's callable tools) separate.
    // Only the model catalog and this turn's active selection get host tools.
    const admitted = Object.fromEntries(TRIGGER_TOOL_NAMES.map(name => [name, tools[name]]));
    snapshot.tools = mergedTurnTools(snapshot.tools, admitted, "trigger");
    snapshot.activeTools.push(...TRIGGER_TOOL_NAMES);
  }
  return {
    tools, testOnly,
    trace: (name: string) => snapshot && tools && Object.hasOwn(tools, name)
      ? { effect: toolEffect(tools, name) } : undefined,
  };
}

export function turnToolOrigins(assembled: AssembledTurnTools, configured: ToolSet, host?: ToolSet): Map<string, ToolGateOrigin> {
  const origins = new Map<string, ToolGateOrigin>();
  for (const [name, tool] of Object.entries(assembled.turnTools)) {
    if (Object.hasOwn(assembled.mcp.tools, name)) origins.set(name, "mcp");
    else if (host !== undefined && Object.hasOwn(host, name) && host[name] === tool) origins.set(name, "host");
    else if ((TRIGGER_TOOL_NAMES as readonly string[]).includes(name)) origins.set(name, "agent");
    else if (!Object.hasOwn(configured, name) || AGENT_TOOL in tool) origins.set(name, "builtin");
    else origins.set(name, "agent");
  }
  origins.set("bash", "builtin");
  return origins;
}

/**
 * Disposes the turn's execution environment without letting cleanup mask the turn's outcome.
 *
 * Disposal is where an execution environment does its last real work — reaping a child,
 * closing a remote session, syncing a sandbox workspace back to the host. Swallowing those
 * failures silently turns data loss into a no-op, so the error is reported as one
 * `harness.runtime.dispose.failed` event carrying the trace error envelope. Emission itself
 * is best effort: neither the disposal error nor a failing emitter may escape this function.
 *
 * Disposal is also when a sandbox's usage is final: a remote sandbox knows its awake time
 * only once it has been put to sleep. So after the teardown, failed or not, the turn's one
 * `harness.runtime.usage` event is emitted from what the sandbox reports (see
 * {@link runtimeUsageOf}). Callers dispose before the turn's terminal session event, so the
 * usage lands inside the turn's trace. A sandbox that reports nothing emits nothing.
 */
export async function disposeTurnRuntime(
  runtime: HarnessSandbox | undefined,
  emit?: (event: HarnessEventInput) => Promise<unknown>,
): Promise<void> {
  if (runtime === undefined) {
    return;
  }
  try {
    await runtime.dispose?.();
  } catch (error) {
    try {
      await emit?.({
        type: "harness.runtime.dispose.failed",
        metadata: { error: createTraceErrorEnvelope(error) },
      });
    } catch {
      // Reporting the failure must never mask the turn's outcome either.
    }
  }
  const usage = runtimeUsageOf(runtime);
  if (usage === undefined) {
    return;
  }
  try {
    await emit?.({ type: "harness.runtime.usage", metadata: usage });
  } catch {
    // Usage accounting is observability; it never fails the turn.
  }
}

export async function disposePreparedTurn(
  prepared: Pick<PreparedTurn, "dispose"> | undefined,
  emit?: (event: HarnessEventInput) => Promise<unknown>,
): Promise<void> {
  try {
    await prepared?.dispose?.();
  } catch {
    // Host errors may contain sensitive paths or contents. Keep the diagnostic generic.
    try {
      await emit?.({
        type: "harness.runtime.dispose.failed",
        metadata: { error: createTraceErrorEnvelope(new Error("Turn workspace disposal failed.")) },
      });
    } catch {
      // Preserve the turn outcome if reporting fails.
    }
  }
}

/**
 * What a turn's sandbox used, from its `tiering()` and `usage()`. A sandbox that implements
 * neither is not accounted for. One that reports usage but no tiering is a real execution
 * environment unless it names itself `just-bash`; one that reports tiering but no usage is
 * measured as nothing from an unknown provider. Both reads are best effort: a sandbox that
 * throws here has already been disposed and cannot be asked again.
 */
export function runtimeUsageOf(runtime: HarnessSandbox): HarnessRuntimeUsage | undefined {
  const sandbox = read(() => runtime.usage?.());
  const tiering = read(() => runtime.tiering?.());
  if (sandbox === undefined && tiering === undefined) {
    return undefined;
  }
  const tier = tiering?.tier ?? (sandbox?.provider === "just-bash" ? "tier-0" : "next-tier");
  return {
    tier,
    commands: tiering?.commands ?? { tier0: 0, nextTier: 0, denied: 0 },
    escalations: tiering?.escalations ?? 0,
    sandbox: sandbox ?? { provider: "unknown", activeMs: 0 },
  };
}

function read<T>(get: () => T | undefined): T | undefined {
  try {
    return get();
  } catch {
    return undefined;
  }
}

export function mergedTurnTools(
  configuredTools: ToolSet,
  incomingTools: ToolSet,
  incomingLabel: string,
): ToolSet {
  for (const name of Object.keys(incomingTools)) {
    if (Object.hasOwn(configuredTools, name)) {
      throw new HarnessInputError(`${incomingLabel} tool name collides with a configured harness tool.`, {
        toolName: name,
      });
    }
    if (RUNTIME_RESERVED_TOOL_NAMES.has(name)) {
      throw new HarnessInputError(`${incomingLabel} tool name collides with a runtime reserved tool.`, {
        toolName: name,
      });
    }
  }
  return { ...configuredTools, ...incomingTools };
}

function workflowParentSnapshot(options: {
  tools: ToolSet;
  mcpTools: ToolSet;
  skills: readonly { readonly name: string }[];
  workflows: readonly HarnessWorkflow[] | undefined;
  bash: Readonly<Record<string, unknown>>;
}): HarnessWorkflowParentSnapshot {
  return {
    tools: options.tools,
    mcpTools: options.mcpTools,
    bash: options.bash,
    skills: Object.fromEntries(options.skills.map((skill) => [skill.name, skill])),
    workflows: Object.fromEntries((options.workflows ?? []).map((workflow) => [
      workflowHandleFromId(workflow.id),
      {
        id: workflow.id,
        description: workflow.description,
        definitionIdentity: workflow.definitionIdentity,
      },
    ])),
  };
}

/**
 * Derives the serializable bash capability snapshot the parent hands to a child (dynamic)
 * run. The bash *tool* (`runtime.shellTool()`) is created lazily after the turn's tools are
 * assembled and carries a non-serializable `execute` fn, so it cannot enter the snapshot
 * (the snapshot is hashed into the child's definitionIdentity). Instead we capture the
 * config-derived, serializable bash capabilities from `config.runtime` under a `default`
 * key, mirroring the single model slot. Bash defaults ON — it is present unless the runtime
 * options explicitly set `bash: false`. Task 10 threads these caps into
 * `executeWorkflowVersion`'s `bashCapabilities` (normalizing the `network` field, which is
 * `boolean | HarnessNetworkPolicy` here but `BashNetworkCapabilities` there).
 */
export function bashSnapshotFromRuntime(
  runtime: HarnessRuntimeOptions | undefined,
): Readonly<Record<string, unknown>> {
  if (runtime?.bash === false) {
    return {};
  }
  return {
    default: {
      network: runtime?.network ?? false,
      python: runtime?.python ?? false,
      javascript: runtime?.javascript ?? false,
    },
  };
}

/**
 * The concrete, opaque `BashCapabilities` (little-workflow `bash-tool.ts`) threaded into a
 * dynamic plan's run context under `capabilities.bash.capabilities`. Kept consistent with
 * {@link bashSnapshotFromRuntime}: `undefined` iff the snapshot's bash is empty (bash off),
 * defined otherwise — so the factory never accepts a bash-referencing plan at compile then
 * gets `undefined` bash at run.
 *
 * NETWORK IS CONSERVATIVELY DISABLED. Task 11's brief assumed an existing harness
 * `runtime -> BashCapabilities` conversion to reuse, but there is none: the harness's own
 * bash tool goes `runtime -> just-bash BashOptions` via `bashOptionsForRuntime`
 * (fields `allowedUrlPrefixes`/`allowedMethods`, a *different* normalizer), while
 * `BashCapabilities.network` (`BashNetworkCapabilities`) uses `allow`/`methods` and runs
 * through little-workflow's `normalizeBashCapabilities`. Hand-mapping the
 * `boolean | HarnessNetworkPolicy` runtime network (whose `allowedUrlPrefixes` entries are
 * `string | HarnessAllowedUrl`, not `string`) across those two normalizers — untested here
 * (Task 12 exercises tool.call/ai.generate, not bash) — risks getting `denyPrivateRanges` /
 * full-internet wrong in the permissive direction. We only ever under-grant: `network: false`.
 * A network-via-bash one-shot plan under a `network`-enabled harness fails at run time (safe,
 * flagged). Follow-up: extract a shared runtime->BashCapabilities normalizer used by both the
 * harness's own bash tool and this seam, then map network faithfully.
 */
export function bashCapabilityFromRuntime(
  runtime: HarnessRuntimeOptions | undefined,
): { readonly network: false; readonly python: boolean; readonly javascript: boolean } | undefined {
  if (runtime?.bash === false) {
    return undefined;
  }
  return {
    network: false,
    python: runtime?.python ?? false,
    javascript: runtime?.javascript ?? false,
  };
}

/**
 * Derives the ceiling of capabilities a one-shot dynamic plan may reference: the parent
 * agent's own snapshot. The allow-set is the union of tool + MCP handle names (minus
 * `exclude`), the `default` model slot plus any configured `modelSlots`, and `bash` iff the snapshot carries a
 * non-empty bash capability and bash is not excluded.
 */
export function dynamicAllowedCapabilities(
  snapshot: {
    tools?: Readonly<Record<string, unknown>>;
    mcpTools?: Readonly<Record<string, unknown>>;
    bash?: Readonly<Record<string, unknown>>;
  },
  exclude: readonly string[],
  modelSlots: readonly string[] = [],
): DynamicAllowedCapabilities {
  const excluded = new Set(exclude);
  const tools = [
    ...Object.keys(snapshot.tools ?? {}),
    ...Object.keys(snapshot.mcpTools ?? {}),
  ]
    .filter((name) => !excluded.has(name))
    .sort();
  const bash =
    snapshot.bash !== undefined &&
    Object.keys(snapshot.bash).length > 0 &&
    !excluded.has("bash");
  return { tools, models: ["default", ...modelSlots], bash };
}

/**
 * Filesystem-backed hosts supply both the session data dir and their exact cached filesystem.
 * Never interpret a virtual workflow path relative to the process working directory.
 */
function workflowDataPath(options: AssembleTurnToolsOptions<any>, name: string): string {
  if (options.hostDataFs === undefined) return sessionDataPath(options.session, name);
  if (options.session.dataDir === undefined || !posix.isAbsolute(options.session.dataDir)) {
    throw new HarnessInputError("A workflow data filesystem needs an absolute session dataDir.");
  }
  return posix.join(options.session.dataDir, name);
}

function agentWorkflowsDataPath(options: AssembleTurnToolsOptions<any>): string {
  if (options.hostDataDir === undefined) return sessionDataPath(options.session, "agent-workflows");
  // Next 15's build tracer mistakes a conditional path callee for a thenable.
  if (options.hostDataFs === undefined) return join(options.hostDataDir, "agent-workflows");
  return posix.join(options.hostDataDir, "agent-workflows");
}

/**
 * Where a turn's workflow event stores live: under the host's session data dir, so they never
 * land wherever the process happened to start (LIT-44). A host without one keeps the old
 * `<sessionId>/<name>` path, relative to the working directory.
 */
function sessionDataPath(session: HarnessSession, name: string): string {
  return session.dataDir === undefined ? `${session.id}/${name}` : join(session.dataDir, name);
}
