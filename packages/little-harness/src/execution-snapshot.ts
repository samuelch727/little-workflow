import { asSchema, jsonSchema, tool, zodSchema, type LanguageModel, type ToolSet } from "ai";
import { z } from "zod";
import * as contract from "./harness-contract-v1/harness.js";
import { installSnapshotCapabilities, type CheckAccess, type SnapshotCapabilityUse, type SnapshotCapabilityContext, type SnapshotManagedCapabilities, type SnapshotTurnCapabilities } from "./snapshot-capabilities.js";
import { HarnessInputError, SnapshotSkillLookupError } from "./errors.js";
import type { HumanInputAsk, HumanInputOptions } from "./human-input/types.js";
import { isParkedToolOutput } from "./execution/park-resume.js";
import { DEFAULT_JUDGMENT, progressCheckOptions, type HarnessProgressCheck } from "./execution/progress-check-options.js";
import type { HarnessTurnLimits } from "./execution/turn-limits.js";
import type { CodeHookHostIO, RunCodeHookHostPhase } from "./execution/code-hook-host-phase.js";
import type { Format3CodeExecutionSnapshot } from "./reviewer-code-contract.js";
import { DEFAULT_CODE_WALL_MS, LEGACY_STANDALONE_CODE_WALL_MS } from "./reviewer-code-limits.js";
import { isToolContent, unstoredToolContent } from "./tool-content.js";
import {
  admitCodeTools, codeContentParts, codeFileLimits, codeInstallationPins,
  codeToolCatalogBudget, resolveCodeBundle,
} from "./execution/code-snapshot.js";
import {
  assembleCodeTools, bindFormat3CodeFlow, codeToolAccess, installCodeToolSchemas, InvalidCodeToolArguments,
  type CodeToolInstallation, type CodeToolSnapshot,
} from "./execution/code-tools.js";

export type { CodeToolInstallation, CodeToolFailure, CodeToolScope, CodeToolSnapshot, ManagedCodeToolAuthority } from "./execution/code-tools.js";

export type SnapshotDigest = contract.Digest;
export type SnapshotContent = contract.AdmittedHarnessContent;
export type SnapshotHookSlot = contract.HookSlot;
export type SnapshotParameters = Record<string, contract.Parameter>;
export type SnapshotEvent = {
  type:
    | "harness.snapshot.catalog_presented"
    | "harness.snapshot.file_opened"
    | "harness.snapshot.tool_effect"
    | "harness.snapshot.hook"
    | "harness.snapshot.code_run"
    | "harness.snapshot.warning";
  metadata: Record<string, contract.Json>;
};
export type SnapshotEmitter = (event: SnapshotEvent) => Promise<void>;
export type SnapshotHookDefinition = {
  implementationHash: SnapshotDigest;
  parameters: Record<string, contract.ParameterSpec>;
  defaults: SnapshotParameters;
  order: number;
  staticHints: string;
  /** Installed code only. The slot determines and bounds the accepted return value. */
  handler: (parameters: Readonly<SnapshotParameters>, input: unknown) => unknown | Promise<unknown>;
};
export type SnapshotToolDefinition = {
  tool: ToolSet[string];
  implementationHash: SnapshotDigest;
  effect: "read" | "write" | "unknown";
  parameterDescriptionPaths?: string[];
};
export type HarnessExecutionSnapshot = {
  format: 1;
  content: SnapshotContent;
  registryHash: SnapshotDigest;
  envelopeHash: SnapshotDigest;
  pins: Record<(typeof contract.EXECUTION_PIN_KEYS)[number], SnapshotDigest>;
  executionHash: SnapshotDigest;
  modelDecision: contract.Json;
  warnings: contract.HarnessWarning[];
};
type VerifiedCodeSnapshot = {
  snapshot: CodeToolSnapshot;
  scope: import("./execution/code-tools.js").CodeToolScope;
  bundle: import("./reviewer-code-contract.js").CodeBundle;
  installation: CodeToolInstallation;
};
type InstalledSnapshot = HarnessExecutionSnapshot | CodeToolSnapshot;
type CodeHookToolDelivery = {
  hostPhase: RunCodeHookHostPhase | undefined;
  boundaryAuthority: boolean;
  protectsTool(name: string): boolean;
  afterToolResult(
    name: string, result: unknown, disclose?: (value: contract.Json) => Promise<void>, signal?: AbortSignal,
  ): Promise<contract.Json>;
  assertToolCurrent(): Promise<void>;
  safeToolError(error: unknown): Error;
};
export type SnapshotContext = {
  model: LanguageModel;
  modelDecision?: contract.Json;
  toolState: SnapshotDigest;
  memorySnapshot: SnapshotDigest;
};
type NativeTool = {
  definition: SnapshotToolDefinition;
  execute: ToolSet[string]["execute"];
  inputRef: ToolSet[string]["inputSchema"];
  outputRef: ToolSet[string]["outputSchema"];
  input: ReturnType<typeof asSchema>;
  output?: ReturnType<typeof asSchema>;
  schemaHash: SnapshotDigest;
  approvalRef: ToolSet[string]["needsApproval"];
  outputRendererRef: ToolSet[string]["toModelOutput"];
  typeRef: ToolSet[string]["type"];
};
const registryBrand = new WeakSet<object>();
// This schema is part of the format-1 hash and can change only with the next snapshot format.
const loadSchema = z
  .object({
    name: z.string().min(1).max(128),
    file: z.string().min(1).max(512).optional(),
  })
  .strict();
const loadDescription =
  "Open an available skill's SKILL.md or a listed reference from this turn's immutable bundle.";
const turnLimitsHookSchema = z.strictObject({
  maxSteps: z.number().int().positive().optional(),
  maxCostUsd: z.number().positive().optional(),
});
function fail(message: string): never {
  throw new HarnessInputError(message);
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
// Zod attaches a non-enumerable Standard Schema adapter to its JSON Schema.
// Match the provider's JSON projection, without invoking getters or toJSON code.
function schemaData(value: unknown): contract.Json {
  if (Array.isArray(value)) return value.map(schemaData);
  if (value && typeof value === "object") {
    const out: Record<string, contract.Json> = {};
    for (const [key, property] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (!property.enumerable && key === "~standard") continue;
      if (!property.enumerable || property.get || property.set)
        fail("Invalid canonical schema metadata.");
      Object.defineProperty(out, key, { value: schemaData(property.value), enumerable: true });
    }
    return contract.json(out);
  }
  return contract.json(value);
}
export function snapshotModelIdentity(model: LanguageModel): contract.Json {
  return typeof model === "string"
    ? { provider: "gateway", modelId: model }
    : { provider: model.provider, modelId: model.modelId };
}
export function assertSnapshotRegistry(value: unknown): asserts value is HarnessSnapshotRegistry {
  if (!value || typeof value !== "object" || !registryBrand.has(value))
    fail(
      "Execution snapshots require an owner-installed registry, not serialized functions or validators.",
    );
}

/** Install actual tools and fixed hook code. No candidate-supplied implementation is accepted. */
export async function createHarnessSnapshotRegistry(options: {
  tools: Record<string, SnapshotToolDefinition>;
  hooks?: Partial<Record<SnapshotHookSlot, Record<string, SnapshotHookDefinition>>>;
  envelope: Record<string, unknown>;
  runtime: SnapshotDigest;
  renderer?: SnapshotDigest;
  accounting?: SnapshotDigest;
  /** Installed developer ceilings, including any opt-in deadline. Function identity is covered by the owner runtime/accounting digest. */
  turnLimits?: HarnessTurnLimits;
  /** Select the versioned step policy. Omission preserves legacy installations. */
  stepPolicy?: "explicit";
  /** Owner-installed only. Use the pinned worker model or a concrete checker handle. */
  progressCheck?: HarnessProgressCheck;
  workflowStepLimit?: number;
  exactCounter?: (
    parts: Record<string, contract.StaticPart>,
  ) => contract.ExactAccounting | Promise<contract.ExactAccounting>;
  capabilities?: SnapshotManagedCapabilities;
  assertCurrent?: (snapshot: InstalledSnapshot, io?: CodeHookHostIO) => void | Promise<void>;
  code?: CodeToolInstallation;
}) {
  contract.hash(options.runtime, "/runtime");
  const exactCounter = options.exactCounter;
  const assertCurrent = options.assertCurrent;
  const explicitSteps = options.stepPolicy === "explicit";
  if (!explicitSteps && options.progressCheck !== undefined)
    fail('An installed progressCheck requires stepPolicy: "explicit".');
  const progressCheck = progressCheckOptions(options.progressCheck, undefined);
  if (progressCheck) {
    // Copy and freeze the policy, leaving the provider's model handle under its owner's control.
    if (typeof progressCheck.agent.effort === "object") Object.freeze(progressCheck.agent.effort);
    Object.freeze(progressCheck.agent);
    Object.freeze(progressCheck);
  }
  const checkerIdentity = progressCheck?.model && snapshotModelIdentity(progressCheck.model);
  const workflowStepLimit = explicitSteps ? options.workflowStepLimit : undefined;
  if (workflowStepLimit !== undefined && (!Number.isSafeInteger(workflowStepLimit) || workflowStepLimit < 1))
    fail("The installed workflow step limit must be a positive safe integer.");
  const ownerLimits: Readonly<HarnessTurnLimits> = Object.freeze(explicitSteps ? { ...options.turnLimits }
    : { maxSteps: 20, ...options.turnLimits });
  if ((exactCounter || ownerLimits.price || ownerLimits.refusedBeforeEffect) && !options.accounting)
    fail("Custom counters or accounting callbacks require an installed accounting digest.");
  const numericLimits = Object.fromEntries(
    ["maxSteps", "maxCostUsd", "deadlineMs", "accounting"]
      .filter((key) => ownerLimits[key as keyof HarnessTurnLimits] !== undefined)
      .map((key) => [key, ownerLimits[key as keyof HarnessTurnLimits]]),
  );
  const capabilities = options.capabilities === undefined ? undefined : installSnapshotCapabilities(options.capabilities, options.runtime);
  const hasAttachedMemory = options.capabilities?.attachedMemory !== undefined;
  const builtIns = capabilities?.definitions ?? {};
  for (const name of Object.keys(builtIns))
    if (Object.hasOwn(options.tools, name) || name === "load_skill")
      fail(`Snapshot capability tool ${name} conflicts with an installed tool.`);
  const definitions = { ...options.tools, ...builtIns };
  if (Object.hasOwn(definitions, "load_skill"))
    fail("load_skill is reserved by the immutable snapshot loader.");
  definitions.load_skill = {
    tool: tool({
      description: loadDescription,
      inputSchema: zodSchema(loadSchema),
      execute: async (_input: z.infer<typeof loadSchema>): Promise<unknown> =>
        fail("Snapshot loader requires a turn context."),
    }),
    implementationHash: options.runtime,
    effect: "read",
    parameterDescriptionPaths: ["/properties/name", "/properties/file"],
  };
  const native = new Map<string, NativeTool>();
  const rawTools: Record<string, unknown> = {};
  for (const name of Object.keys(definitions).sort()) {
    const definition = definitions[name]!;
    contract.object(definition, `/tools/${name}`, [
      "tool",
      "implementationHash",
      "effect",
      "parameterDescriptionPaths",
    ]);
    if (typeof definition.tool.execute !== "function")
      fail(`Snapshot tool ${name} has no installed execute function.`);
    if (definition.tool.type === "provider")
      fail("Provider-executed tools are not qualified by the installed local tool fence.");
    if (
      definition.tool.onInputStart ||
      definition.tool.onInputDelta ||
      definition.tool.onInputAvailable
    )
      fail("Snapshot tools cannot install unfenced input lifecycle callbacks.");
    const input = asSchema(definition.tool.inputSchema);
    const output =
      definition.tool.outputSchema === undefined
        ? undefined
        : asSchema(definition.tool.outputSchema);
    if (typeof input.validate !== "function" || (output && typeof output.validate !== "function"))
      fail(`Snapshot tool ${name} needs real canonical validators.`);
    const inputSchema = schemaData(await input.jsonSchema);
    const outputSchema = output ? schemaData(await output.jsonSchema) : null;
    const schemaHash = contract.digest({ inputSchema, outputSchema });
    const expectedSchema = capabilities?.expectedSchemas.get(name);
    if (expectedSchema !== undefined && schemaHash !== expectedSchema)
      fail(`The installed MCP schema for ${name} differs from its catalog pin.`);
    Object.freeze(input);
    if (output) Object.freeze(output);
    native.set(name, {
      definition,
      execute: definition.tool.execute,
      inputRef: definition.tool.inputSchema,
      outputRef: definition.tool.outputSchema,
      input,
      ...(output ? { output } : {}),
      schemaHash,
      approvalRef: definition.tool.needsApproval,
      outputRendererRef: definition.tool.toModelOutput,
      typeRef: definition.tool.type,
    });
    rawTools[name] = {
      implementationHash: definition.implementationHash,
      inputSchema,
      outputSchema,
      description: definition.tool.description ?? "",
      parameterDescriptionPaths: definition.parameterDescriptionPaths ?? [],
      effect: definition.effect,
    };
  }
  const handlers = new Map<string, SnapshotHookDefinition["handler"]>();
  const rawHooks: Record<string, unknown> = {};
  for (const slot of contract.HOOK_SLOTS) {
    const profiles: Record<string, unknown> = {};
    for (const [name, definition] of Object.entries(options.hooks?.[slot] ?? {})) {
      contract.object(definition, `/hooks/${slot}/${name}`, [
        "handler",
        "implementationHash",
        "parameters",
        "defaults",
        "order",
        "staticHints",
      ]);
      if (typeof definition.handler !== "function")
        fail(`Snapshot hook ${slot}/${name} has no installed handler.`);
      const { handler, ...descriptor } = definition;
      handlers.set(`${slot}/${name}`, handler);
      profiles[name] = descriptor;
    }
    if (Object.keys(profiles).length) rawHooks[slot] = profiles;
  }
  const descriptor = freeze(contract.json({ format: 1, tools: rawTools, hooks: rawHooks }));
  const registryHash = contract.normalizeHarnessRegistry(descriptor).registryHash;
  const withLoader = (value: unknown) => {
    if (value === undefined) return ["load_skill"];
    if (!Array.isArray(value)) fail("Owner capability lists must be arrays.");
    return value.includes("load_skill") ? [...value] : [...value, "load_skill"];
  };
  const envelope = freeze(
    contract.json({
      ...options.envelope,
      format: 1,
      registryHash,
      allowedTools: withLoader(options.envelope.allowedTools),
      requiredTools: withLoader(options.envelope.requiredTools),
      defaultTools: withLoader(options.envelope.defaultTools),
    }),
  );
  const owner = freeze(contract.harnessOwner(descriptor, envelope));
  for (const name of capabilities?.humanInputTools ?? []) {
    if (options.tools[name]?.effect !== "write" || !owner.envelope.allowedTools.includes(name))
      fail("Snapshot human input requires installed write-effect tools in the owner envelope.");
  }
  const codeInstallation = options.code && Object.freeze({
    ...options.code,
    runner: Object.freeze({
      run: options.code.runner.run.bind(options.code.runner),
      ...(options.code.runner.runFormat3 === undefined ? {} : {
        runFormat3: options.code.runner.runFormat3.bind(options.code.runner),
      }),
    }),
    ...(options.code.format3 === undefined ? {} : {
      format3: Object.freeze({
        toolchain: Object.freeze({ ...options.code.format3.toolchain }),
        ...(options.code.format3.agents === undefined ? {} : {
          agents: Object.freeze({ open: options.code.format3.agents.open.bind(options.code.format3.agents) }),
        }),
        ...(options.code.format3.invocations === undefined ? {} : {
          invocations: Object.freeze({
            prepare: options.code.format3.invocations.prepare.bind(options.code.format3.invocations),
            bindAuthority: options.code.format3.invocations.bindAuthority.bind(options.code.format3.invocations),
            reserve: options.code.format3.invocations.reserve.bind(options.code.format3.invocations),
            confirm: options.code.format3.invocations.confirm.bind(options.code.format3.invocations),
            seal: options.code.format3.invocations.seal.bind(options.code.format3.invocations),
          }),
        }),
        ...(options.code.format3.flow === undefined ? {} : {
          flow: Object.freeze({
            authorize: options.code.format3.flow.authorize.bind(options.code.format3.flow),
            disclose: options.code.format3.flow.disclose.bind(options.code.format3.flow),
          }),
        }),
      }),
    }),
    limits: Object.freeze({ ...options.code.limits,
      wallMs: contract.integer(options.code.limits.wallMs ?? DEFAULT_CODE_WALL_MS, "/codeLimits/wallMs", 1, DEFAULT_CODE_WALL_MS),
    }),
    callableTools: Object.freeze([...options.code.callableTools]),
    fallbackTools: Object.freeze({ ...options.code.fallbackTools }),
  });
  const fileLimits = codeFileLimits(codeInstallation?.files);
  const callable = new Set(codeInstallation?.callableTools);
  const installedNames = new Set(native.keys());
  const codeProfile = (installation: CodeToolInstallation, format: 2 | 3 = 2) => ({
    installation,
    installationPins: codeInstallationPins(format === 3 ? installation.format3!.toolchain : installation.toolchain, {
      ...installation.policy,
      ...(format === 2 ? {} : { flowPolicyHash: contract.digest({ format, flow: installation.policy.flowPolicyHash }) }),
      capabilityPolicyHash: contract.digest({
        host: contract.hash(installation.policy.capabilityPolicyHash, "/codePolicy/capability"),
        callableTools: [...callable].sort(),
        ...(capabilities === undefined ? {} : { managed: capabilities.pins }),
      }),
      fallbackPolicyHash: contract.digest({
        host: contract.hash(installation.policy.fallbackPolicyHash, "/codePolicy/fallback"),
        tools: installation.fallbackTools,
      }),
      limitsPolicyHash: contract.digest({
        host: contract.hash(installation.policy.limitsPolicyHash, "/codePolicy/limits"),
        files: fileLimits,
        invocation: installation.limits,
      }),
    }, format),
  });
  const currentCode = codeInstallation && codeProfile(codeInstallation);
  const format3Code = codeInstallation?.format3 && codeInstallation.runner.runFormat3 && codeProfile(codeInstallation, 3);
  // Omitted standalone walls used to be pinned as exactly one second.
  const legacyCode = codeInstallation && capabilities === undefined && options.code?.limits.wallMs === undefined
    ? codeProfile(Object.freeze({
      ...codeInstallation,
      limits: Object.freeze({ ...codeInstallation.limits, wallMs: LEGACY_STANDALONE_CODE_WALL_MS }),
    }))
    : undefined;
  if (codeInstallation) {
    for (const name of callable)
      if (name === "load_skill" || !owner.envelope.allowedTools.includes(name))
        fail("Code tool grants must name owner-installed callable raw tools.");
    for (const target of Object.values(codeInstallation.fallbackTools))
      if (target === "load_skill" || !owner.envelope.allowedTools.includes(target))
        fail("Code tool fallback must name an owner-installed raw tool.");
    for (const key of ["cpuMs", "memoryBytes", "outputBytes"] as const)
      contract.integer(codeInstallation.limits[key], `/codeLimits/${key}`, 1);
  }
  function assertNativeCodeRegistry() {
    if (capabilities) fail("Code hook snapshots require a native-tool registry.");
  }
  function installedCode(format: 2 | 3, policyHash?: unknown) {
    if (format === 3) {
      if (!format3Code) fail("The pinned format 3 code installation is unavailable.");
      return format3Code;
    }
    if (!currentCode) fail("The pinned code-tool installation is unavailable.");
    return legacyCode && legacyCode.installationPins.policyHash === policyHash ? legacyCode : currentCode;
  }
  const validateCode = (raw: unknown, content: SnapshotContent, parts: Record<string, contract.StaticPart>, format: 2 | 3) => {
    const compiler = format === 3 ? installedCode(3).installation : undefined;
    const code = freeze(admitCodeTools(raw, content, fileLimits, callable, owner.envelope.requiredTools, installedNames,
      compiler?.compileSchema.bind(compiler)));
    codeToolCatalogBudget(code, parts, owner.envelope.staticLimits);
    return code;
  };
  const fixedPins = freeze({
    runtime: contract.digest({
      build: options.runtime,
      route: "inline-no-bash-json-v1",
      limits: numericLimits,
      ...(explicitSteps ? { stepPolicy: "explicit-v1", ...(workflowStepLimit === undefined ? {} : { workflowStepLimit }) } : {}),
      ...(progressCheck === undefined ? {} : { progressCheck: {
        firstAtStep: progressCheck.firstAtStep,
        instructions: progressCheck.agent.instructions ?? DEFAULT_JUDGMENT,
        effort: progressCheck.agent.effort ?? "default",
        model: checkerIdentity ?? "inherit",
      } }),
    }),
    renderer:
      options.renderer ??
      contract.digest({ renderer: "snapshot-inline-no-bash-v1", runtime: options.runtime }),
    accounting:
      options.accounting ??
      contract.digest({ accounting: "utf8-static-v1", runtime: options.runtime }),
  });
  for (const [key, value] of Object.entries(fixedPins)) contract.hash(value, `/pins/${key}`);
  const refine = async (content: unknown) => {
    if (!exactCounter) return undefined;
    const parts = contract.resolveHarnessContent(content, owner, true).parts;
    try {
      return await exactCounter(parts);
    } catch {
      return undefined;
    }
  };
  const read = (input: unknown, format: 1 | 2 | 3) => {
    const raw = contract.object(contract.json(input), "/snapshot", [
      "format",
      "content",
      "registryHash",
      "envelopeHash",
      "pins",
      "executionHash",
      "modelDecision",
      "warnings",
    ]);
    if (raw.format !== format) fail("Unsupported execution snapshot format.");
    if (!Array.isArray(raw.warnings) || raw.warnings.length > 128)
      fail("Invalid snapshot warnings.");
    for (const warning of raw.warnings) {
      const value = contract.object(warning, "/warnings", ["event", "path", "reason"]);
      if (value.event !== "harness_selector_warning") fail("Invalid snapshot warning event.");
      contract.text(value.path, "/warnings/path", 1024);
      contract.text(value.reason, "/warnings/reason", 128);
    }
    return raw;
  };
  const makePins = (context: SnapshotContext) => ({
    ...fixedPins,
    model: contract.digest({ model: snapshotModelIdentity(context.model), decision: context.modelDecision ?? null }),
    toolState: contract.hash(context.toolState, "/pins/toolState"),
    memorySnapshot: contract.hash(context.memorySnapshot, "/pins/memorySnapshot"),
  });
  const verifyFixed = (snapshot: InstalledSnapshot, model: LanguageModel) => {
    if (progressCheck?.model && contract.digest(snapshotModelIdentity(progressCheck.model)) !== contract.digest(checkerIdentity))
      fail("Snapshot progress check model pin mismatch.");
    if (snapshot.registryHash !== owner.registryHash || snapshot.envelopeHash !== owner.envelopeHash)
      fail("The pinned snapshot installation or owner policy is unavailable.");
    for (const key of ["runtime", "renderer", "accounting"] as const)
      if (snapshot.pins?.[key] !== fixedPins[key]) fail(`Snapshot ${key} pin mismatch.`);
    const expectedModel = contract.digest({ model: snapshotModelIdentity(model), decision: snapshot.modelDecision });
    if (snapshot.pins.model !== expectedModel) fail("Snapshot model pin mismatch.");
  };
  const readCodeIdentity = (input: unknown, model: LanguageModel): CodeToolSnapshot => {
    const format = typeof input === "object" && input !== null
      ? Object.getOwnPropertyDescriptor(input, "format")?.value : undefined;
    if (format !== 2 && format !== 3) fail("Unsupported code execution snapshot format.");
    const snapshot = freeze(read(input, format)) as unknown as CodeToolSnapshot;
    codeContentParts(snapshot.content, format);
    verifyFixed(snapshot, model);
    const pins = contract.object(snapshot.pins, "/pins", [...contract.EXECUTION_PIN_KEYS, "code"]);
    for (const key of contract.EXECUTION_PIN_KEYS) contract.hash(pins[key], `/pins/${key}`);
    assertCapabilityPins(snapshot.pins);
    if (pins.code === undefined) fail("The required code pin is missing.");
    const { executionHash, warnings: _warnings, ...identity } = snapshot;
    if (contract.digest(identity) !== executionHash) fail("Snapshot code execution identity mismatch.");
    return snapshot;
  };
  const assertCapabilityPins = (pins: Pick<SnapshotContext, "toolState" | "memorySnapshot">) => {
    if (capabilities && (pins.toolState !== capabilities.pins.toolState || pins.memorySnapshot !== capabilities.pins.memorySnapshot))
      fail("Snapshot capability pins changed or are missing.");
  };
  const installedTool = (tools: ToolSet, name: string) => {
    const builtIn = Object.hasOwn(builtIns, name) ? builtIns[name]?.tool : undefined;
    if (builtIn !== undefined && Object.hasOwn(tools, name)) fail(`Cannot replace snapshot capability tool ${name}.`);
    return builtIn ?? tools[name];
  };
  const nativeBoundaryAuthority = options.capabilities !== undefined && options.capabilities.mcp === undefined &&
    !hasAttachedMemory && options.capabilities.memory === undefined && options.capabilities.humanInput === undefined &&
    assertCurrent === undefined && handlers.size === 0 && ownerLimits.accounting !== "logical-turn" &&
    [...native.values()].every(tool => !tool.approvalRef);
  const managedToolAuthority = nativeBoundaryAuthority && Object.keys(codeInstallation?.fallbackTools ?? {}).length === 0
    ? codeInstallation?.managedToolAuthority : undefined;
  if (managedToolAuthority && (!Number.isSafeInteger(managedToolAuthority.timeoutMs) || managedToolAuthority.timeoutMs < 1 ||
      typeof managedToolAuthority.prepareRun !== "function")) fail("Invalid managed code tool authority.");
  const api = {
    assertNativeCodeRegistry,
    hasAttachedMemory,
    hasCodeToolInstallation: codeInstallation !== undefined,
    codeHookSchemaCompiler: codeInstallation?.compileSchema.bind(codeInstallation),
    codeHookToolPolicyHash: currentCode?.installationPins.policyHash,
    legacyCodeHookToolPolicyHash: legacyCode?.installationPins.policyHash,
    readCodeHookSnapshot(input: unknown, model: LanguageModel) {
      if (!codeInstallation) assertNativeCodeRegistry();
      return readCodeIdentity(input, model);
    },
    prepareCapabilities(context: SnapshotCapabilityContext, humanInput: HumanInputOptions | undefined, receipts: unknown, hostPhase?: RunCodeHookHostPhase) {
      if (capabilities === undefined) {
        // Existing installed-tool snapshots can continue with their installed
        // current-authority check. Delivery adapters need the new policy pin.
        if (humanInput !== undefined && (context.snapshot.format !== 1 || humanInput.deliver !== undefined || assertCurrent === undefined))
          fail("Snapshot human input requires an installed authorization and delivery policy.");
        return undefined;
      }
      capabilities.validateHumanInput(humanInput);
      return capabilities.forTurn(context, receipts, hostPhase);
    },
    capabilityPins: capabilities?.pins,
    supportsHookBoundaryAuthority: nativeBoundaryAuthority && codeInstallation?.useManagedCapabilityAuthority === true,
    descriptor,
    envelope,
    registryHash: owner.registryHash,
    envelopeHash: owner.envelopeHash,
    fixedPins,
    ownerLimits,
    supportsSnapshotSettingsStepLimit: true as const,
    stepPolicy: explicitSteps ? "explicit" as const : "legacy" as const,
    progressCheck,
    workflowStepLimit,
    current: async (snapshot: InstalledSnapshot, io?: CodeHookHostIO) => {
      if (io) await assertCurrent?.(snapshot, io);
      else await assertCurrent?.(snapshot);
    },
    requiredTools: owner.envelope.requiredTools,
    admit: (request: unknown) => contract.admitHarnessContent(request, descriptor, envelope),
    serve: (content: unknown) => contract.serveHarnessContent(content, descriptor, envelope),
    validate: (content: unknown) => contract.validateHarnessContent(content, descriptor, envelope),
    async snapshot(
      content: unknown,
      context: SnapshotContext,
      warnings: contract.HarnessWarning[] = [],
    ): Promise<HarnessExecutionSnapshot> {
      const modelDecision = context.modelDecision ?? null;
      const pins = makePins(context);
      assertCapabilityPins(pins);
      const refinement = await refine(content);
      const normalized = contract.validateHarnessContent(content, descriptor, envelope, refinement);
      const identity = contract.harnessExecutionIdentity(
        normalized.content,
        descriptor,
        envelope,
        pins,
        refinement,
      );
      return freeze(
        read({
          format: 1,
          content: normalized.content,
          registryHash: owner.registryHash,
          envelopeHash: owner.envelopeHash,
          pins,
          executionHash: identity.executionHash,
          modelDecision,
          warnings,
        }, 1) as unknown as HarnessExecutionSnapshot,
      );
    },
    async verify(input: unknown, model: LanguageModel) {
      const snapshot = read(input, 1) as unknown as HarnessExecutionSnapshot;
      verifyFixed(snapshot, model);
      assertCapabilityPins(snapshot.pins);
      const refinement = await refine(snapshot.content);
      const identity = contract.harnessExecutionIdentity(
        snapshot.content,
        descriptor,
        envelope,
        snapshot.pins,
        refinement,
      );
      if (identity.executionHash !== snapshot.executionHash)
        fail("Snapshot execution identity mismatch.");
      await assertCurrent?.(snapshot);
      return {
        snapshot: freeze(snapshot),
        ...contract.validateHarnessContent(snapshot.content, descriptor, envelope, refinement),
      };
    },
    async admitCode(request: unknown): Promise<Format3CodeExecutionSnapshot["content"]> {
      const { installation, installationPins } = installedCode(3);
      const { legacy, code: raw } = codeContentParts(request, 3);
      const admitted = contract.admitHarnessContent(legacy, descriptor, envelope);
      const code = validateCode(raw, admitted.content, admitted.parts, 3);
      installCodeToolSchemas(installation, code.tools);
      await resolveCodeBundle(code, installation.loadArtifacts, installationPins, 3);
      return freeze({ ...admitted.content, harnessFormat: 3, code });
    },
    /** Rebuild the execution snapshot using the signed content's original format. */
    async codeSnapshot<Content extends CodeToolSnapshot["content"]>(
      content: Content,
      context: SnapshotContext,
      warnings: contract.HarnessWarning[] = [],
    ): Promise<Extract<CodeToolSnapshot, { format: Content["harnessFormat"] }>> {
      const { legacy, code: raw, format } = codeContentParts(content);
      const { installation, installationPins } = installedCode(format);
      const snapshotPins = makePins(context);
      assertCapabilityPins(snapshotPins);
      const admitted = contract.validateHarnessContent(legacy, descriptor, envelope, await refine(legacy));
      const code = validateCode(raw, admitted.content, admitted.parts, format);
      installCodeToolSchemas(installation, code.tools);
      const { pins } = await resolveCodeBundle(code, installation.loadArtifacts, installationPins, format);
      const identity = {
        format,
        content: { ...admitted.content, harnessFormat: format, code },
        registryHash: owner.registryHash,
        envelopeHash: owner.envelopeHash,
        modelDecision: context.modelDecision ?? null,
        pins: { ...snapshotPins, code: pins },
      };
      return freeze(read({ ...identity, executionHash: contract.digest(identity), warnings }, format)) as unknown as
        Extract<CodeToolSnapshot, { format: Content["harnessFormat"] }>;
    },
    async verifyCode(input: unknown, model: LanguageModel, sessionId: string, managedTurn = false): Promise<VerifiedCodeSnapshot> {
      const snapshot = readCodeIdentity(input, model);
      const { format } = snapshot;
      const { installation, installationPins } = installedCode(format, snapshot.pins.code?.policyHash);
      for (const [key, value] of Object.entries(installationPins))
        if (snapshot.pins.code?.[key as keyof typeof installationPins] !== value)
          fail(`The installed code ${key} pin is missing or changed.`);
      const scope = Object.freeze({ snapshot, sessionId });
      // A turn with installed capabilities asks for its authority at each boundary.
      const local = managedTurn && capabilities !== undefined;
      if (!local) {
        if (capabilities) await api.current(snapshot);
        await installation.assertCurrent(scope);
      }
      const { legacy, code: raw } = codeContentParts(snapshot.content, format);
      const admitted = contract.validateHarnessContent(legacy, descriptor, envelope, await refine(legacy));
      const code = validateCode(raw, admitted.content, admitted.parts, format);
      if (contract.digest({ ...admitted.content, harnessFormat: format, code }) !== contract.digest(snapshot.content))
        fail("The admitted code content changed.");
      const { pins: expected, bundle } = await resolveCodeBundle(code, installation.loadArtifacts, installationPins, format);
      if (contract.digest(expected) !== contract.digest(snapshot.pins.code))
        fail("The pinned code source or artifact is missing or changed.");
      if (!local) {
        if (capabilities) await api.current(snapshot);
        await installation.assertCurrent(scope);
      }
      return { snapshot, scope, bundle, installation };
    },
    async codeTools(
      verified: VerifiedCodeSnapshot,
      emit: SnapshotEmitter,
      tools: ToolSet,
      turnDeadline: () => number | undefined,
      delivery?: CodeHookToolDelivery,
      turnCapabilities?: SnapshotTurnCapabilities,
      turnIdentity?: () => { turnId: string; runId: string } | undefined,
    ): Promise<{
      tools: ToolSet; checkCatalog: () => Promise<void>; checkCurrent: () => Promise<void>;
      runFlow: ReturnType<typeof bindFormat3CodeFlow>;
      triggerTestOnly: () => Promise<boolean>;
    }> {
      const { snapshot, scope, bundle, installation } = verified;
      const hostPhase = delivery?.hostPhase;
      const managed = snapshot.format === 2 && turnCapabilities && !delivery ? managedToolAuthority : undefined;
      const boundaryAuthority = delivery ? delivery.boundaryAuthority : turnCapabilities !== undefined;
      const access = codeToolAccess(installation, scope, turnCapabilities && (async (signal, uses) => {
        if (hostPhase) await hostPhase(io => api.current(snapshot, io), signal);
        else await api.current(snapshot);
        await turnCapabilities.checkCurrent(signal, uses);
      }), hostPhase, boundaryAuthority, managed !== undefined);
      const raw = await api.tools(snapshot, emit, tools, turnCapabilities, access.rawGuard, delivery);
      const schemas = installCodeToolSchemas(installation, snapshot.content.code.tools);
      const catalog = await assembleCodeTools({ installation, access, scope, bundle, raw, schemas, emit, turnDeadline, turnIdentity,
        ...(managed === undefined ? {} : { managed }) });
      const checkCatalog = async () => {
        if (!boundaryAuthority) await access.current();
        for (const name of Object.keys(catalog))
          await access.requireAccess({ route: "model", phase: "expose", tool: name });
      };
      const runFlow = snapshot.format === 3
        ? bindFormat3CodeFlow({ snapshot, sessionId: scope.sessionId, installation, access, bundle, raw, emit, turnDeadline })
        : undefined;
      // A shadow installation also constrains host writes, including on hook-only turns.
      const triggerTestOnly = async () => {
        const mode = hostPhase ? await hostPhase(io => installation.mode(scope, io)) : await installation.mode(scope);
        return mode !== "live";
      };
      return { tools: catalog, checkCatalog, checkCurrent: access.current, runFlow, triggerTestOnly };
    },
    async codeHookTools(
      verified: Pick<VerifiedCodeSnapshot, "snapshot" | "scope" | "bundle">,
      base: HarnessExecutionSnapshot,
      emit: SnapshotEmitter,
      tools: ToolSet,
      turnDeadline: () => number | undefined,
      delivery?: CodeHookToolDelivery,
      turnCapabilities?: SnapshotTurnCapabilities,
    ): Promise<{
      tools: ToolSet; checkCatalog?: () => Promise<void>; checkCurrent?: () => Promise<void>;
      triggerTestOnly?: () => Promise<boolean>;
    }> {
      if (codeInstallation) {
        // A registry with code tools installed still applies its catalog, effect and disclosure
        // checks to a hook-only snapshot. The hook adapter verifies its own pins and bounds execution.
        if (capabilities && !delivery) fail("Managed code hook snapshots require read-only tool delivery.");
        return api.codeTools({ ...verified, installation: codeInstallation }, emit, tools, turnDeadline, delivery, turnCapabilities);
      }
      assertNativeCodeRegistry();
      return {
        tools: await api.tools(delivery ? verified.snapshot : base, emit, tools, undefined, undefined, delivery),
      };
    },
    async assertTools(tools: ToolSet) {
      for (const [name, registered] of native) {
        if (name === "load_skill") continue;
        const actual = installedTool(tools, name);
        if (
          !actual ||
          actual.execute !== registered.execute ||
          actual.inputSchema !== registered.inputRef ||
          actual.outputSchema !== registered.outputRef ||
          actual.needsApproval !== registered.approvalRef ||
          actual.toModelOutput !== registered.outputRendererRef ||
          actual.type !== registered.typeRef ||
          actual.onInputStart ||
          actual.onInputDelta ||
          actual.onInputAvailable
        )
          fail(`Installed snapshot tool ${name} changed or is missing.`);
        const inputSchema = schemaData(await asSchema(actual.inputSchema).jsonSchema);
        const outputSchema =
          actual.outputSchema === undefined
            ? null
            : schemaData(await asSchema(actual.outputSchema).jsonSchema);
        if (contract.digest({ inputSchema, outputSchema }) !== registered.schemaHash)
          fail(`Canonical validator/schema for ${name} changed.`);
      }
    },
    async hook(
      snapshot: InstalledSnapshot,
      slot: SnapshotHookSlot,
      input: unknown,
      emit: SnapshotEmitter,
      validate?: (output: unknown) => unknown,
      checkCodeCurrent?: () => void | Promise<void>,
    ) {
      const selection = snapshot.content.hooks[slot];
      if (!selection) return undefined;
      const registered = owner.registry.hooks[slot]?.[selection.profile];
      const handler = handlers.get(`${slot}/${selection.profile}`);
      if (!registered || !handler)
        fail(`Installed hook ${slot}/${selection.profile} is unavailable.`);
      const parameters = freeze(
        contract.hookParameters(registered.parameters, selection.parameters, `/hooks/${slot}`),
      );
      try {
        if (snapshot.format === 1) await assertCurrent?.(snapshot);
        else if (checkCodeCurrent) await checkCodeCurrent();
        else fail("Installed code hooks require a current authorization check.");
        let output = await handler(parameters, freeze(contract.json(input)));
        if (slot === "turnLimits" && output !== undefined) {
          // Discard the legacy hook deadline before passing limits to the turn.
          const { deadlineMs: _legacyDeadlineMs, ...limits } = contract.object(
            output, "/turnLimits", ["maxSteps", "maxCostUsd", "deadlineMs"],
          );
          const parsed = turnLimitsHookSchema.safeParse(limits);
          if (!parsed.success) fail("Invalid snapshot turn limits.");
          output = parsed.data;
        }
        const checked = validate ? validate(output) : output;
        await emit({
          type: "harness.snapshot.hook",
          metadata: {
            executionHash: snapshot.executionHash,
            slot,
            profile: selection.profile,
            implementationHash: registered.implementationHash,
            parameterHash: contract.digest(parameters),
            outcome: "applied",
          },
        });
        return checked;
      } catch (error) {
        await emit({
          type: "harness.snapshot.hook",
          metadata: {
            executionHash: snapshot.executionHash,
            slot,
            profile: selection.profile,
            outcome: "denied",
          },
        });
        throw error;
      }
    },
    render(snapshot: InstalledSnapshot) {
      const data = contract.resolveHarnessContent(
        snapshot.format !== 1 ? codeContentParts(snapshot.content, snapshot.format).legacy : snapshot.content,
        owner, true,
      );
      return Object.values(data.parts)
        .filter((part) => part.category !== "tools")
        .map((part) => part.text)
        .filter(Boolean)
        .join("\n\n");
    },
    async tools(
      snapshot: InstalledSnapshot,
      emit: SnapshotEmitter,
      tools: ToolSet,
      turnCapabilities?: SnapshotTurnCapabilities,
      rawGuard?: ReturnType<typeof codeToolAccess>["rawGuard"],
      delivery?: CodeHookToolDelivery,
    ): Promise<ToolSet> {
      if (snapshot.format !== 1 && !rawGuard && !delivery)
        fail("Code snapshot raw tools require an installed guard.");
      await api.assertTools(tools);
      if (capabilities && turnCapabilities === undefined) fail("Snapshot capability tools require an authorized turn.");
      const files = contract.parseHarnessFiles(snapshot.content.files);
      // This guard's own check before it shows a result covers the turn's capabilities too.
      const boundaryGuard = turnCapabilities && !delivery ? rawGuard : undefined;
      const out: ToolSet = {};
      for (const name of owner.envelope.allowedTools) {
        const selection = snapshot.content.tools[name]!;
        if (!selection.enabled) continue;
        if (name === "load_skill" && files.skills.length === 0) continue;
        const registered = native.get(name)!;
        const canonical = owner.registry.tools[name]!;
        const protectedResult = delivery?.protectsTool(name) === true;
        const attachedMemoryTool = capabilities?.isAttachedMemoryTool(name) === true;
        if (delivery && canonical.effect !== "read" && !attachedMemoryTool)
          fail("Code hook turns require tools with an installed read-only effect classification.");
        if (rawGuard && registered.outputRendererRef)
          fail(`The code snapshot route cannot qualify the installed output renderer for ${name}.`);
        const isMcpTool = capabilities?.expectedSchemas.has(name) === true;
        const isMemoryTool = Object.hasOwn(builtIns, name) && !isMcpTool;
        const display = contract.overlayParameterDescriptions(
          canonical.inputSchema,
          selection.parameterDescriptions,
          canonical.parameterDescriptionPaths,
        );
        const original = name === "load_skill"
          ? snapshotLoader(snapshot, emit, files)
          : installedTool(tools, name)!;
        const receipts = new Map<unknown, string>();
        const outputReceipts = new Map<unknown, { hash: string; count: number }>();
        const checkedInput = async (input: unknown) => {
          const result = await registered.input.validate!(input);
          if (result.success) receipts.set(result.value, contract.digest(result.value));
          else
            await emit({
              type: "harness.snapshot.tool_effect",
              metadata: {
                executionHash: snapshot.executionHash,
                tool: name,
                outcome: "denied",
                stage: "input",
              },
            });
          return result;
        };
        // AI SDK retains canonical validation. Display metadata never replaces its real validator.
        out[name] = {
          ...original,
          description: selection.description,
          inputSchema: jsonSchema(display.schema, { validate: checkedInput }),
          ...(protectedResult ? { toModelOutput: undefined, outputSchema: undefined } : {}),
          ...(registered.output && !protectedResult
            ? {
                outputSchema: jsonSchema(canonical.outputSchema as Record<string, unknown>, {
                  validate: async (value: unknown) => {
                    const receipt = outputReceipts.get(value);
                    if (receipt && receipt.hash === contract.digest(value)) {
                      if (--receipt.count === 0) outputReceipts.delete(value);
                      return { success: true, value };
                    }
                    return registered.output!.validate!(value);
                  },
                }),
              }
            : {}),
          execute: async (
            input: unknown,
            context: Parameters<NonNullable<ToolSet[string]["execute"]>>[1],
          ) => {
            const metadata = {
              executionHash: snapshot.executionHash,
              registryHash: owner.registryHash,
              envelopeHash: owner.envelopeHash,
              tool: name,
              toolCallId: context.toolCallId,
              implementationHash: canonical.implementationHash,
              schemaHash: canonical.schemaHash,
              effect: canonical.effect,
            };
            let dispatched = false;
            let resultUses: readonly SnapshotCapabilityUse[] = [];
            let stubbed = false;
            let effect = canonical.effect;
            let recorded = false;
            await emit({
              type: "harness.snapshot.tool_effect",
              metadata: { ...metadata, outcome: "attempted" },
            });
            try {
              if (snapshot.format === 1) await api.current(snapshot);
              await api.assertTools(tools);
              const stamp = contract.digest(input);
              if (receipts.get(input) !== stamp) {
                // A fallback validator can be owner code. Recheck before calling it
                // when the enclosing tool wrapper only performed local preparation.
                if (delivery?.boundaryAuthority) await delivery.assertToolCurrent();
                const checked = await checkedInput(input);
                if (!checked.success) {
                  if (isMcpTool) fail("The managed MCP input did not match its installed schema.");
                  throw rawGuard ? new InvalidCodeToolArguments() : checked.error;
                }
                input = checked.value;
              }
              receipts.delete(input);
              const execute = name === "load_skill" ? original.execute! : registered.execute!;
              const ask = (context as typeof context & { ask?: HumanInputAsk }).ask;
              const canAsk = capabilities?.canAsk(name) === true && (rawGuard?.isModelCall(context) ?? true);
              const liveHumanInput = canAsk && typeof ask === "function" && !delivery;
              const parkedReceipts = new Set<string>();
              if (delivery && !delivery.boundaryAuthority) await delivery.assertToolCurrent();
              const invoke = async (checkAccess?: CheckAccess) => {
                // The guard of a code turn has just asked, and an MCP call asks right before it is sent.
                if (!checkAccess && !isMcpTool) await turnCapabilities?.checkCurrent(context.abortSignal);
                if (isMcpTool)
                  return turnCapabilities!.executeMcp(name, input, uses => {
                    dispatched = true;
                    resultUses = uses;
                  }, context.abortSignal, checkAccess);
                if (attachedMemoryTool) {
                  if (rawGuard && !rawGuard.isModelCall(context))
                    fail("Turn-attached memory tools require the answering model's call.");
                  dispatched = true;
                  return turnCapabilities!.executeAttachedMemory(name, input, context);
                }
                let installedAsk = canAsk ? ask : undefined;
                if (liveHumanInput && checkAccess) {
                  installedAsk = async (...args) => {
                    await checkAccess();
                    const result = await ask(...args);
                    if (result.status === "parked") parkedReceipts.add(contract.digest(result.output));
                    return result;
                  };
                }
                const executionContext = capabilities === undefined ? context : {
                  ...context,
                  ask: installedAsk,
                  ...(isMemoryTool ? { files: turnCapabilities?.files } : {}),
                };
                dispatched = true;
                return execute(input, executionContext);
              };
              const returned = rawGuard
                ? await rawGuard.dispatch(name, input, canonical.effect, context, liveHumanInput, attachedMemoryTool, invoke, (actual, usedStub) => {
                  effect = actual;
                  stubbed = usedStub;
                })
                : await invoke();
              // An installed version keeps no tool files: a file becomes the small JSON, with its
              // text, so the model reads the text and the fixed line, and code gets the JSON.
              const result = isToolContent(returned) ? unstoredToolContent(returned) : returned;
              // Streaming tool outputs need a separate consumption receipt. Never certify one here.
              if (result && typeof result === "object" && Symbol.asyncIterator in result)
                fail(
                  "Snapshot tools currently require a single JSON output, not an async iterable.",
                );
              contract.json(result);
              if (registered.output) {
                if (delivery?.boundaryAuthority) await delivery.assertToolCurrent();
                const checked = await registered.output.validate!(result);
                if (!checked.success) {
                  if (isMcpTool) fail("The managed MCP result did not match its installed output schema.");
                  throw checked.error;
                }
                // Keep the SDK's output validator authoritative; transformed outputs are not
                // certified by this first slice because a second parse may change them again.
                if (contract.digest(checked.value) !== contract.digest(result))
                  fail("Snapshot output validators must preserve the JSON output.");
                if (!protectedResult) {
                  const receipt = outputReceipts.get(result);
                  outputReceipts.set(result, {
                    hash: contract.digest(result),
                    count: (receipt?.count ?? 0) + 1,
                  });
                }
              }
              if ((rawGuard || delivery) && isParkedToolOutput(result) && !parkedReceipts.has(contract.digest(result)))
                fail("Code routes require a completed JSON result.");
              if (boundaryGuard) await boundaryGuard.disclose(name, input, result, context, resultUses);
              else await turnCapabilities?.checkCurrent(context.abortSignal, resultUses);
              await emit({
                type: "harness.snapshot.tool_effect",
                metadata: {
                  ...metadata,
                  effect,
                  outcome: isParkedToolOutput(result) ? "uncertain" : "completed",
                  ...(rawGuard || delivery ? (stubbed ? { stubbed } : {}) : { inputHash: contract.digest(input), outputHash: contract.digest(result) }),
                },
              });
              recorded = true;
              if (!boundaryGuard) await rawGuard?.disclose(name, input, result, context);
              if (protectedResult) {
                return await delivery.afterToolResult(
                  name, result, rawGuard && ((shaped) => rawGuard.disclose(name, input, shaped, context)), context.abortSignal,
                );
              }
              if (delivery && !delivery.boundaryAuthority) await delivery.assertToolCurrent();
              return result;
            } catch (error) {
              await emit({
                type: "harness.snapshot.tool_effect",
                metadata: {
                  ...metadata, effect,
                  outcome: dispatched && !recorded ? "uncertain" : "denied",
                  ...(recorded ? { stage: "disclosure" } : {}),
                },
              });
              if (delivery) throw delivery.safeToolError(error);
              if (name === "load_skill" && error instanceof SnapshotSkillLookupError &&
                  (!rawGuard || rawGuard.isModelCall(context))) {
                try {
                  if (rawGuard) {
                    await rawGuard.disclose(name, input, error.message, context);
                  } else {
                    await api.current(snapshot);
                    await turnCapabilities?.checkCurrent(context.abortSignal);
                    context.abortSignal?.throwIfAborted();
                  }
                } catch {
                  fail(rawGuard ? "The installed code snapshot tool was unavailable or unauthorized."
                    : SnapshotSkillLookupError.genericMessage);
                }
                throw error;
              }
              if (rawGuard && !(error instanceof InvalidCodeToolArguments))
                fail("The installed code snapshot tool was unavailable or unauthorized.");
              throw error;
            }
          },
        } as ToolSet[string];
      }
      return out;
    },
    skills(snapshot: InstalledSnapshot) {
      return contract.parseHarnessFiles(snapshot.content.files).skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        harnessDir: `.agents/skills/snapshots/${snapshot.executionHash.slice(7)}/${skill.name}`,
        files: Object.fromEntries(
          Object.entries(snapshot.content.files)
            .filter(([path]) => path.startsWith(`skills/${skill.name}/`))
            .map(([path, value]) => [
              path.slice(`skills/${skill.name}/`.length),
              new TextEncoder().encode(value),
            ]),
        ),
      }));
    },
  };
  registryBrand.add(api);
  return Object.freeze(api);
}
export type HarnessSnapshotRegistry = Awaited<ReturnType<typeof createHarnessSnapshotRegistry>>;

function snapshotLoader(
  snapshot: InstalledSnapshot,
  emit: SnapshotEmitter,
  parsed: ReturnType<typeof contract.parseHarnessFiles>,
): ToolSet[string] {
  return tool({
    description: loadDescription,
    inputSchema: zodSchema(loadSchema),
    execute: async ({ name, file }) => {
      const skill = parsed.skills.find((s) => s.name === name);
      if (!skill) {
        // The snapshot prompt already presents these same admitted names.
        if (snapshot.format !== 3)
          throw new SnapshotSkillLookupError(parsed.skills.map((entry) => entry.name));
        fail(SnapshotSkillLookupError.genericMessage);
      }
      let path = file ?? skill.path;
      if (!Object.hasOwn(parsed.files, path)) {
        const parts = skill.path.split("/").slice(0, -1);
        for (const segment of path.split("/")) {
          if (segment === "..") parts.pop();
          else if (segment !== ".") parts.push(segment);
        }
        path = parts.join("/");
      }
      const content = Object.hasOwn(parsed.files, path) ? parsed.files[path] : undefined;
      if (content === undefined) fail("Unknown snapshot file.");
      const manifest = parsed.manifest.find((f) => f.path === path)!;
      await emit({
        type: "harness.snapshot.file_opened",
        metadata: {
          executionHash: snapshot.executionHash,
          skill: name,
          path,
          hash: manifest.hash,
          bytes: manifest.bytes,
          complete: true,
          entry: path === skill.path,
        },
      });
      return {
        name,
        file: path,
        content,
        otherFiles: parsed.manifest.map((f) => f.path).filter((p) => p !== path),
      };
    },
  });
}
