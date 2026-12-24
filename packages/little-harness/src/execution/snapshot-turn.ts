import { isStepCount, type ToolSet, type UIMessage } from "ai";
import type {
  HarnessAgentOptions,
  HarnessEventInput,
  HarnessSession,
  HarnessTurnContext,
  ResolvedHarnessConfig,
} from "../types.js";
import { HarnessInputError } from "../errors.js";
import {
  assertSnapshotRegistry,
  type HarnessExecutionSnapshot,
  type CodeToolSnapshot,
  type SnapshotEvent,
} from "../execution-snapshot.js";
import { digest, json, object, parseHarnessFiles } from "../harness-contract-v1/harness.js";
import { assertInstalledCodeHooks, bindManagedCodeHookTurn, prepareCodeHookTurn, type PreparedCodeHooks } from "../reviewer-code-hooks.js";
import type { SnapshotTurnCapabilities } from "../snapshot-capabilities.js";
import type { HarnessTurnLimits } from "./turn-limits.js";

const STATE = Symbol("harness.executionSnapshot");
type Config = ResolvedHarnessConfig<ToolSet, unknown>;
type Turn = HarnessAgentOptions & {
  harness: { config: unknown };
  turnPin?: unknown;
  extraBody?: unknown;
  abortSignal?: AbortSignal;
  connectorTools?: ToolSet;
  toolPolicy?: unknown;
};
export type SnapshotResumeContext = NonNullable<HarnessTurnContext["resumed"]> & {
  snapshotReceipts?: unknown;
};
type SnapshotEventSink = (event: SnapshotEvent) => Promise<void>;
type State = {
  snapshot: HarnessExecutionSnapshot | CodeToolSnapshot;
  codeHooks?: PreparedCodeHooks;
  /** Ask once at each boundary: before the model, before a tool acts, and before its result is shown. */
  boundaryAuthority: boolean;
  deadlineAtMs?: number | undefined;
  turnIdentity?: { turnId: string; runId: string };
  checkCodeCatalog?: () => Promise<void>;
  checkCodeCurrent?: () => Promise<void>;
  verifyCode?: () => Promise<unknown>;
  runFlow?: Awaited<ReturnType<State["registry"]["codeTools"]>>["runFlow"];
  registry: NonNullable<Config["executionRegistry"]>;
  tools: ToolSet;
  activeTools: string[];
  triggerTestOnly?: () => Promise<boolean>;
  capabilities: SnapshotTurnCapabilities | undefined;
  pending: SnapshotEvent[];
  emit: (event: SnapshotEvent) => Promise<void>;
};
export const snapshotState = (turn: unknown): State | undefined =>
  (turn as { [STATE]?: State })[STATE];
function fail(message: string): never {
  throw new HarnessInputError(message);
}

/** Prepare immutable turn-local data before any runtime, remote source or model is opened. */
export async function prepareSnapshotTurn<T extends Turn>(
  turn: T,
  session: HarnessSession,
  resumed?: SnapshotResumeContext,
): Promise<T> {
  const config = turn.harness.config as Config;
  const resumedPin =
    resumed?.pin && typeof resumed.pin === "object"
      ? (resumed.pin as Record<string, unknown>).harnessSnapshot
      : undefined;
  const candidate = turn.executionSnapshot ?? resumedPin;
  if (candidate === undefined) return turn;
  if (turn.toolGate !== undefined) fail("toolGate requires the standard Harness tool dispatcher. Execution snapshots use separate policy.");
  const registry = config.executionRegistry;
  assertSnapshotRegistry(registry);
  if (registry.hasAttachedMemory) {
    const { codeFlow, output, inbox } = turn as Turn & { codeFlow?: unknown; output?: unknown; inbox?: unknown };
    if (codeFlow || output || inbox)
      fail("Turn-attached memory requires the model loop without external flow, output, or inbox routes.");
  }
  const model = turn.model ?? config.model;
  if (!model || typeof model === "string")
    fail("Snapshots require a concrete installed model handle.");
  const format = typeof candidate === "object" && candidate !== null
    ? Object.getOwnPropertyDescriptor(candidate, "format")?.value : undefined;
  const isCode = format === 2 || format === 3;
  const installation = isCode ? config.codeHooks : undefined;
  if (installation !== undefined) assertInstalledCodeHooks(installation, registry);
  const hookProfile = installation !== undefined &&
    (!registry.hasCodeToolInstallation || installation.matchesSnapshot(candidate));
  const pending: SnapshotEvent[] = [];
  let emit: SnapshotEventSink = async (event) => { pending.push(event); };
  if (hookProfile && resumed !== undefined) fail("Code hook snapshots cannot continue a parked turn.");
  const hookTurn = hookProfile
    ? await prepareCodeHookTurn(installation, candidate, model, session.id, (event) => emit(event), turn.abortSignal)
    : undefined;
  const verifiedCode = isCode && hookTurn === undefined
    ? await registry.verifyCode(candidate, model, session.id, true)
    : undefined;
  const snapshot = hookTurn?.snapshot ?? verifiedCode?.snapshot ?? (await registry.verify(candidate, model)).snapshot;
  if (hookTurn?.hooks.protectsContent) {
    const { messages, sessionLog, inbox, output, connector } = turn as Turn & {
      messages?: UIMessage[];
      sessionLog?: unknown;
      inbox?: unknown;
      output?: unknown;
      connector?: unknown;
    };
    if (messages?.some((message) =>
      message.role === "system" || message.parts.some((part) => part.type !== "text")) ||
      config.sessionLog || sessionLog || inbox || output || connector)
      fail("Code hook turns require the text loop without durable logging, connectors or inbox.");
  }
  const sameLimits = (value: HarnessTurnLimits | undefined) =>
    value === undefined ||
    ["maxSteps", "maxCostUsd", "deadlineMs", "accounting", "price", "refusedBeforeEffect"].every(
      (key) =>
        value[key as keyof HarnessTurnLimits] ===
        registry.ownerLimits[key as keyof HarnessTurnLimits],
    );
  if (!sameLimits(config.turnLimits) || !sameLimits(turn.turnLimits))
    fail(
      "Snapshot ceilings must match the installed registry. Tighten them through a registered hook.",
    );
  if (registry.stepPolicy === "explicit" && snapshot.format === 3) {
    const { accounting, maxCostUsd, price, subAgentMaxCostUsd } = registry.ownerLimits;
    if (accounting !== "logical-turn" || maxCostUsd === undefined || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0 ||
        typeof price !== "function" || typeof subAgentMaxCostUsd !== "function")
      fail("Format 3 requires verified installed logical-turn spend limits.");
  }
  const installedStepLimit = registry.ownerLimits.maxSteps;
  if (registry.stepPolicy === "legacy" && installedStepLimit !== undefined &&
      installedStepLimit > (config.workflowBudgets?.maxModelSteps ?? 20))
    fail("The installed snapshot step ceiling exceeds the host's model-step ceiling.");
  if (
    turn.prepareStep ||
    turn.stopWhen ||
    turn.providerOptions ||
    turn.headers ||
    turn.reasoning !== undefined ||
    config.reasoning !== undefined ||
    turn.maxOutputTokens !== undefined ||
    config.maxOutputTokens !== undefined ||
    turn.toolChoice ||
    (turn.maxRetries !== undefined && turn.maxRetries !== 0) ||
    (turn.temperature !== undefined && turn.temperature !== snapshot.content.temperature)
  )
    fail("Snapshot loop/model overrides must be installed or versioned, not changed on the call.");
  if (resumedPin !== undefined && digest(resumedPin) !== digest(snapshot))
    fail("A parked snapshot cannot change.");
  const runtime = { ...config.runtime, ...turn.runtime };
  if (
    runtime.bash !== false ||
    config.mcp ||
    config.workflows?.length ||
    config.taskTools === true ||
    config.workflowTools === true ||
    config.dynamicWorkflows ||
    config.agentGroups ||
    config.checkpoints ||
    (config.humanInput && config.humanInput.tool !== false) ||
    config.skills.length ||
    config.memory.length || config.turnMemory?.length ||
    config.persistentDirs.length ||
    (turn.connectorTools && Object.keys(turn.connectorTools).length > 0) ||
    turn.toolPolicy !== undefined ||
    (turn as { type?: unknown }).type !== undefined
  )
    fail(
      "Snapshot v1 requires bash:false and owner-installed capabilities. Dynamic MCP, ordinary memory or persistent directories, connector tools or policy, workflows, taskTools:true, workflowTools:true, agents, checkpoints, model-facing humanInput, configured skills and typed input require further qualification.",
    );
  if (snapshot.format !== 1 && (
    (turn.contextPolicy ?? config.contextPolicy) ||
    (turn.toolResultSpooling ?? config.toolResultSpooling)))
    fail("Code snapshots require a qualified tool route without compaction providers or spooling.");
  if (turn.system !== undefined && turn.system !== snapshot.content.system)
    fail("A call cannot replace the snapshot system.");
  if (
    config.system !== undefined &&
    config.system !== "" &&
    config.system !== snapshot.content.system
  )
    fail("Install protected system rules in the owner envelope before using snapshots.");
  await registry.assertTools(config.tools);
  const capabilities = registry.prepareCapabilities({
    snapshot, sessionId: session.id, extraBody: turn.extraBody, signal: turn.abortSignal,
    ...(resumed === undefined ? {} : { continuationId: resumed.continuationId }),
  }, config.humanInput, resumed?.snapshotReceipts, hookTurn?.hooks.hostPhase);
  await capabilities?.admit();
  const state: State = {
    snapshot,
    boundaryAuthority: hookTurn ? hookTurn.hooks.boundaryAuthority : capabilities !== undefined,
    ...(hookTurn === undefined ? {} : { codeHooks: hookTurn.hooks }),
    registry,
    tools: {},
    activeTools: [],
    capabilities,
    pending,
    emit: async (event) => {
      pending.push(event);
    },
  };
  emit = hookTurn === undefined
    ? (event) => state.emit(event)
    : (event) => state.emit({ ...event, metadata: { ...event.metadata, executionHash: snapshot.executionHash } });
  let checkCodeCurrent = hookTurn?.hooks.assertToolCurrent;
  if (hookTurn) {
    state.verifyCode = async () => {
      registry.readCodeHookSnapshot(hookTurn.snapshot, turn.model ?? config.model!);
      if (!capabilities) await registry.verify(hookTurn.base, turn.model ?? config.model!);
      if (!hookTurn.hooks.boundaryAuthority) await hookTurn.hooks.current();
    };
    const catalog = await registry.codeHookTools(
      hookTurn, hookTurn.base, emit, config.tools, () => state.deadlineAtMs,
      hookTurn.hooks.protectsContent || capabilities ? hookTurn.hooks : undefined,
      capabilities,
    );
    if (capabilities) {
      if (!catalog.checkCurrent) fail("Managed code hook snapshots require the installed code-tool authorization.");
      bindManagedCodeHookTurn(hookTurn.hooks, catalog.checkCurrent);
    }
    state.tools = catalog.tools;
    if (catalog.checkCatalog) state.checkCodeCatalog = catalog.checkCatalog;
    if (catalog.triggerTestOnly) state.triggerTestOnly = catalog.triggerTestOnly;
  } else if (verifiedCode) {
    state.verifyCode = () => registry.verifyCode(verifiedCode.snapshot, turn.model ?? config.model!, session.id, true);
    const catalog = await registry.codeTools(
      verifiedCode, emit, config.tools, () => state.deadlineAtMs, undefined, capabilities, () => state.turnIdentity,
    );
    state.tools = catalog.tools;
    state.checkCodeCatalog = catalog.checkCatalog;
    state.triggerTestOnly = catalog.triggerTestOnly;
    state.runFlow = catalog.runFlow;
    checkCodeCurrent = state.checkCodeCurrent = () => catalog.checkCurrent();
  } else {
    state.tools = await registry.tools(snapshot, emit, config.tools, capabilities);
  }
  const enabled = Object.keys(state.tools);
  // A version without skills still records the loader in its installed envelope.
  const omitSkillLoader = !Object.hasOwn(state.tools, "load_skill") &&
    parseHarnessFiles(snapshot.content.files).skills.length === 0;
  const keepTool = (name: unknown) => !omitSkillLoader || name !== "load_skill";
  const required = registry.requiredTools.filter(keepTool);
  // Own the list so host capabilities can join after prepareTurn without changing caller options.
  const active = state.activeTools;
  active.push(...(turn.activeTools ?? enabled).filter(keepTool));
  if (active.length !== enabled.length || new Set(active).size !== enabled.length)
    fail("Select optional tools in the admitted snapshot before hashing it.");
  if (
    active.some((name) => !enabled.includes(name)) ||
    required.some((name) => !active.includes(name))
  )
    fail("Active tools must remain inside the snapshot and include all owner-required tools.");
  const checkedStep = (value: unknown, messages: unknown) => {
    if (value === undefined) return {};
    const raw = object(value, "/prepareStep", ["activeTools", "messages", "toolChoice"]);
    const stepTools = Array.isArray(raw.activeTools) ? raw.activeTools.filter(keepTool) : raw.activeTools;
    if (
      raw.toolChoice !== undefined &&
      !["auto", "none", "required"].includes(raw.toolChoice as string)
    ) {
      const choice = object(raw.toolChoice, "/prepareStep/toolChoice", ["type", "toolName"]);
      const scope = stepTools ?? active;
      if (
        choice.type !== "tool" ||
        typeof choice.toolName !== "string" ||
        !Array.isArray(scope) ||
        !scope.includes(choice.toolName)
      )
        fail("Hook tool choice is outside the current snapshot scope.");
    }
    if (
      stepTools !== undefined &&
      (!Array.isArray(stepTools) ||
        stepTools.some((name) => typeof name !== "string" || !active.includes(name)) ||
        required.some((name) => !stepTools.includes(name)))
    )
      fail("Hook removed required tools or selected a tool outside caller scope.");
    if (raw.messages !== undefined) {
      if (!Array.isArray(raw.messages) || !Array.isArray(messages))
        fail("Invalid compaction messages.");
      // This slice supports pruning only. No injected/reordered/system message can weaken owner rules.
      let cursor = 0;
      for (const message of raw.messages) {
        const hash = digest(message);
        while (cursor < messages.length && digest(messages[cursor]) !== hash) cursor++;
        if (cursor === messages.length || (message as { role?: unknown }).role === "system")
          fail("Hook messages must be an ordered subset of this step's messages.");
        cursor++;
      }
    }
    return stepTools === undefined ? raw : { ...raw, activeTools: stepTools };
  };
  const hookLimits = await registry.hook(snapshot, "turnLimits", {}, emit, undefined, checkCodeCurrent) as
    Pick<HarnessTurnLimits, "maxSteps" | "maxCostUsd"> | undefined;
  const turnLimits = { ...registry.ownerLimits };
  for (const key of ["maxSteps", "maxCostUsd"] as const) {
    const value = hookLimits?.[key];
    if (value !== undefined) turnLimits[key] = Math.min(turnLimits[key] ?? Infinity, value);
  }
  const out = {
    ...turn,
    [STATE]: state,
    executionSnapshot: snapshot,
    system: registry.render(snapshot),
    activeTools: active,
    turnLimits,
    maxRetries: 0,
    ...(capabilities === undefined ? {} : { toolResultSpooling: false as const }),
    turnPin: {
      ...(turn.turnPin === undefined ? {} : object(turn.turnPin, "/pin")),
      harnessSnapshot: snapshot,
    },
    prepareStep: async (event: Parameters<NonNullable<HarnessAgentOptions["prepareStep"]>>[0]) => {
      if (snapshot.format === 1) await registry.current(snapshot);
      else if (state.checkCodeCatalog) await state.checkCodeCatalog();
      else await checkCodeCurrent?.();
      let result: Record<string, unknown> = {};
      for (const slot of ["compaction", "prepareStep"] as const) {
        const selected = await registry.hook(
          snapshot,
          slot,
          { messages: result.messages ?? event.messages, stepNumber: event.stepNumber },
          emit,
          (value) => checkedStep(value, result.messages ?? event.messages),
          checkCodeCurrent,
        );
        if (selected !== undefined) result = { ...result, ...(selected as object) };
      }
      return result as Awaited<ReturnType<NonNullable<HarnessAgentOptions["prepareStep"]>>>;
    },
    stopWhen: [
      ...(installedStepLimit === undefined ? [] : [isStepCount(installedStepLimit)]),
      async (event: { steps: unknown[] }) =>
        (await registry.hook(
          snapshot,
          "stopWhen",
          { stepCount: event.steps.length },
          emit,
          (value) => {
            if (typeof value !== "boolean") fail("stopWhen hooks must return a boolean.");
            return value;
          },
          checkCodeCurrent,
        )) === true,
    ],
  };
  return out as T;
}

export function snapshotConfig<T extends { tools: ToolSet; skills: unknown }>(config: T, turn: unknown): T {
  const state = snapshotState(turn);
  if (state === undefined) return config;
  return {
    ...config, tools: state.tools, skills: [], taskTools: false, workflowTools: false,
  };
}

export function assertSnapshotCatalog(state: State | undefined, actual: ToolSet): void {
  if (state === undefined) return;
  const names = Object.keys(actual);
  if (names.length !== Object.keys(state.tools).length ||
      names.some(name => !Object.hasOwn(state.tools, name) || actual[name] !== state.tools[name])) {
    fail("The assembled tool catalog differs from the admitted snapshot.");
  }
}

export async function bindSnapshotEvents(
  turn: unknown,
  emit: (event: HarnessEventInput) => Promise<unknown>,
  /** The turn goes on after a restart, so it already told which catalog it runs with. */
  presented = false,
): Promise<void> {
  const state = snapshotState(turn);
  if (!state) return;
  state.emit = async (event) => {
    await emit(event);
  };
  for (const event of state.pending.splice(0)) await state.emit(event);
  const checksPresentation = state.codeHooks !== undefined && state.boundaryAuthority;
  if (presented) {
    if (checksPresentation) await state.capabilities!.checkCurrent();
    return;
  }
  for (const warning of state.snapshot.warnings)
    await state.emit({
      type: "harness.snapshot.warning",
      metadata: { ...warning, executionHash: state.snapshot.executionHash },
    });
  if (checksPresentation) await state.capabilities!.checkCurrent();
  await state.emit({
    type: "harness.snapshot.catalog_presented",
    metadata: {
      executionHash: state.snapshot.executionHash,
      registryHash: state.snapshot.registryHash,
      envelopeHash: state.snapshot.envelopeHash,
      contentHash: digest(state.snapshot.content),
      pins: json(state.snapshot.pins),
      tools: Object.keys(state.tools),
      files: json(parseHarnessFiles(state.snapshot.content.files).manifest),
      complete: true,
    },
  });
}
export async function guardSnapshotInvocation(turn: unknown, preparing = false): Promise<void> {
  const state = snapshotState(turn);
  if (!state) return;
  if (state.verifyCode) {
    await state.verifyCode();
    await state.checkCodeCatalog?.();
  } else {
    await state.registry.verify(
      state.snapshot,
      (turn as Turn).model ?? ((turn as Turn).harness.config as Config).model!,
    );
  }
  await state.registry.assertTools(((turn as Turn).harness.config as Config).tools);
  if (state.boundaryAuthority && preparing) return;
  await (state.boundaryAuthority && state.checkCodeCurrent ? state.checkCodeCurrent() : state.capabilities?.checkCurrent());
}

/**
 * An installed tool asks for the turn's authority right before it acts and before it returns its result.
 * A tool the host adds, such as a trigger tool, doesn't, and nobody has asked about a saved or stand-in result.
 */
export function snapshotToolChecks(turn: unknown) {
  const state = snapshotState(turn);
  if (!state?.capabilities) return undefined;
  const { capabilities, boundaryAuthority, codeHooks, tools: installed } = state;
  const asks = (name: string) => boundaryAuthority && Object.hasOwn(installed, name);
  return {
    asksBeforeActing: asks,
    async disclose(name: string, executed: boolean) {
      if (!executed || codeHooks || !asks(name)) await capabilities.checkCurrent();
    },
  };
}

/** Give both entry points the running turn deadline and refuse unqualified durable tool replay. */
export function startCodeSnapshotRun(
  turn: unknown,
  deadlineAtMs: number | undefined,
  hasReplay: boolean,
  turnIdentity: { turnId: string; runId: string },
): void {
  const state = snapshotState(turn);
  if (!state || state.snapshot.format === 1) return;
  if (hasReplay) fail("Durable replay of code snapshots requires a qualified result and effect receipt adapter.");
  state.deadlineAtMs = deadlineAtMs;
  state.turnIdentity = turnIdentity;
}
