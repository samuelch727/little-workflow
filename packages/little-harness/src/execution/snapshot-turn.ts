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
  deadlineAtMs?: number | undefined;
  checkCodeCatalog?: () => Promise<void>;
  verifyCode?: () => Promise<unknown>;
  registry: NonNullable<Config["executionRegistry"]>;
  tools: ToolSet;
  capabilities: SnapshotTurnCapabilities | undefined;
  pending: SnapshotEvent[];
  emit: (event: SnapshotEvent) => Promise<void>;
};
export const snapshotState = (turn: unknown): State | undefined =>
  (turn as { [STATE]?: State })[STATE];
function fail(message: string): never {
  throw new HarnessInputError(message);
}

function limits(
  owner: HarnessTurnLimits | undefined,
  requested: HarnessTurnLimits | undefined,
  hook?: unknown,
): HarnessTurnLimits {
  const out = { ...owner };
  for (const source of [requested, hook]) {
    if (source === undefined) continue;
    const raw = object(source, "/turnLimits");
    if (source === hook) object(raw, "/turnLimits", ["maxSteps", "maxCostUsd", "deadlineMs"]);
    for (const key of ["accounting", "price", "refusedBeforeEffect"] as const)
      if (key in raw && raw[key] !== owner?.[key]) fail(`Snapshot cannot replace owner ${key}.`);
    for (const key of ["maxSteps", "maxCostUsd", "deadlineMs"] as const) {
      const value = raw[key];
      if (value === undefined) continue;
      if (
        typeof value !== "number" ||
        !Number.isFinite(value) ||
        value <= 0 ||
        (key !== "maxCostUsd" && !Number.isSafeInteger(value))
      )
        fail(`Invalid snapshot ${key}.`);
      out[key] = Math.min(out[key] ?? Infinity, value);
    }
  }
  return out;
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
  const registry = config.executionRegistry;
  assertSnapshotRegistry(registry);
  const model = turn.model ?? config.model;
  if (!model || typeof model === "string")
    fail("Snapshots require a concrete installed model handle.");
  const isCode = typeof candidate === "object" && candidate !== null &&
    Object.getOwnPropertyDescriptor(candidate, "format")?.value === 2;
  const installation = isCode ? config.codeHooks : undefined;
  if (installation !== undefined) assertInstalledCodeHooks(installation, registry);
  const hookProfile = installation !== undefined &&
    (!registry.hasCodeToolInstallation || installation.matchesSnapshot(candidate));
  const pending: SnapshotEvent[] = [];
  let emit: SnapshotEventSink = async (event) => { pending.push(event); };
  if (hookProfile && resumed !== undefined) fail("Code hook snapshots cannot continue a parked turn.");
  const hookTurn = hookProfile ? await prepareCodeHookTurn(installation, candidate, model, session.id, (event) => emit(event)) : undefined;
  const verifiedCode = isCode && hookTurn === undefined
    ? await registry.verifyCode(candidate, model, session.id)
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
  if (registry.ownerLimits.maxSteps > (config.workflowBudgets?.maxModelSteps ?? 20))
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
    config.agents ||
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
  if (snapshot.format === 2 && (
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
  }, config.humanInput, resumed?.snapshotReceipts);
  await capabilities?.admit();
  const state: State = {
    snapshot,
    ...(hookTurn === undefined ? {} : { codeHooks: hookTurn.hooks }),
    registry,
    tools: {},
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
      await hookTurn.hooks.current();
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
  } else if (verifiedCode) {
    state.verifyCode = () => registry.verifyCode(verifiedCode.snapshot, turn.model ?? config.model!, session.id);
    const catalog = await registry.codeTools(verifiedCode, emit, config.tools, () => state.deadlineAtMs, undefined, capabilities);
    state.tools = catalog.tools;
    state.checkCodeCatalog = catalog.checkCatalog;
    checkCodeCurrent = catalog.checkCurrent;
  } else state.tools = await registry.tools(snapshot, emit, config.tools, capabilities);
  const enabled = Object.keys(state.tools);
  const active = turn.activeTools ?? enabled;
  if (active.length !== enabled.length || new Set(active).size !== enabled.length)
    fail("Select optional tools in the admitted snapshot before hashing it.");
  if (
    active.some((name) => !enabled.includes(name)) ||
    registry.requiredTools.some((name) => !active.includes(name))
  )
    fail("Active tools must remain inside the snapshot and include all owner-required tools.");
  const required = registry.requiredTools;
  const checkedStep = (value: unknown, messages: unknown) => {
    if (value === undefined) return {};
    const raw = object(value, "/prepareStep", ["activeTools", "messages", "toolChoice"]);
    if (
      raw.toolChoice !== undefined &&
      !["auto", "none", "required"].includes(raw.toolChoice as string)
    ) {
      const choice = object(raw.toolChoice, "/prepareStep/toolChoice", ["type", "toolName"]);
      const scope = raw.activeTools ?? active;
      if (
        choice.type !== "tool" ||
        typeof choice.toolName !== "string" ||
        !Array.isArray(scope) ||
        !scope.includes(choice.toolName)
      )
        fail("Hook tool choice is outside the current snapshot scope.");
    }
    if (
      raw.activeTools !== undefined &&
      (!Array.isArray(raw.activeTools) ||
        raw.activeTools.some((name) => typeof name !== "string" || !active.includes(name)) ||
        required.some((name) => !(raw.activeTools as string[]).includes(name)))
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
    return raw;
  };
  const hookLimits = await registry.hook(snapshot, "turnLimits", {}, emit, (value) => {
    limits(registry.ownerLimits, undefined, value);
    return value;
  }, checkCodeCurrent);
  const out = {
    ...turn,
    [STATE]: state,
    executionSnapshot: snapshot,
    system: registry.render(snapshot),
    activeTools: [...active],
    turnLimits: limits(registry.ownerLimits, undefined, hookLimits),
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
      isStepCount(registry.ownerLimits.maxSteps),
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
): Promise<void> {
  const state = snapshotState(turn);
  if (!state) return;
  state.emit = async (event) => {
    await emit(event);
  };
  for (const event of state.pending.splice(0)) await state.emit(event);
  for (const warning of state.snapshot.warnings)
    await state.emit({
      type: "harness.snapshot.warning",
      metadata: { ...warning, executionHash: state.snapshot.executionHash },
    });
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
export async function guardSnapshotInvocation(turn: unknown): Promise<void> {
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
  await state.capabilities?.checkCurrent();
}

/** Give both entry points the running turn deadline and refuse unqualified durable tool replay. */
export function startCodeSnapshotRun(turn: unknown, deadlineAtMs: number | undefined, hasReplay: boolean): void {
  const state = snapshotState(turn);
  if (state?.snapshot.format !== 2) return;
  if (hasReplay) fail("Durable replay of code snapshots requires a qualified result and effect receipt adapter.");
  state.deadlineAtMs = deadlineAtMs;
}
