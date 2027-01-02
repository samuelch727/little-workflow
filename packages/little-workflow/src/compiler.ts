import type { AgentSpec, NamedAgent } from "@little-stack/harness";
import { agentModelSlot, agentModelSlots, isWorkflowAgentRunner, workflowAgentDefinitions } from "./workflow-agents.js";
import { getSchemaValidator as getAjv } from "./schema-validator.js";
import {
  runWorkflowHarnessWithSession,
  workflowHarness,
} from "@little-stack/harness/workflow-harness";
import { canonicalHarnessEventRequestDigest } from "@little-stack/harness/events";
import type { LocalWorld, ModelSlot, ToolSelectionPolicy } from "./authoring.js";
import { canonicalJson, sha256Digest } from "./canonical.js";
import {
  model as createModelSlot,
  resolveModelSlots,
  type ResolvedModelSlot,
} from "./model-slots.js";
import type { ToolRegistry } from "./tool-registry.js";
import {
  createBashTool,
  normalizeBashCapabilities,
  type BashCapabilities,
  type NormalizedBashCapabilities,
} from "./bash-tool.js";
import {
  createHarnessEventRecorder,
} from "./harness/event-recorder.js";
import { hashHarnessManifest, plannerManifest, type SkillManifestIdentity } from "./manifests.js";
import { readSkillContents, remoteSkillIdentityFromValue } from "./skills.js";
import {
  computeCompiledWorkflowVersionIdentity,
  computeCompilerValidationHash,
} from "./compiler-lock.js";
import type {
  Harness,
  HarnessContext,
  HarnessEventInput,
  HarnessEventRecorder,
  MemoryMount,
  ScratchMount,
  SkillDescriptor,
} from "./harness/types.js";
import type { EventEnvelope, RunId } from "./world.js";
import {
  getPlanningDefinitionSnapshot,
  getWorkflowDefinitionHash,
  getWorkflowDefinitionSnapshot,
  type PlanningDefinitionSnapshot,
  type WorkflowDefinitionSnapshotInput,
} from "./workflow-definition-hash.js";
import {
  concreteInputStructure,
  type ConcreteInputStructure,
  type WorkflowVersionReuseStrategy,
} from "./workflow-version-reuse.js";
import {
  inferStepNeeds,
  registerWorkflowVersion,
  validateAlphaJsonSchema,
  validateLwir,
  validateLwirInputFields,
  type LwirStep,
  type LwirStepOutput,
  type LwirValidationFinding,
  type LwirWorkflow,
  type WorkflowVersion,
} from "./lwir.js";
import {
  normalizeOutputMode,
  normalizeSchema,
  type NormalizedOutputMode,
  type NormalizedSchemaDescriptor,
} from "./schema.js";

type JsonRecord = Record<string, unknown>;

export type CompilableWorkflowDefinition = WorkflowDefinitionSnapshotInput & {
  readonly suggestedInputSchema?: unknown;
  readonly workflowVersionReuseStrategy?: WorkflowVersionReuseStrategy;
};

export type OrchestrationRequestOuterLoop = {
  readonly cycleNumber: number;
  readonly maxCycles: number;
  readonly isFinalCycle: boolean;
  readonly priorCycles: ReadonlyArray<{
    readonly cycleNumber: number;
    readonly status: "completed" | "failed";
    readonly output: unknown;
    readonly summary?: string;
  }>;
};

export type OrchestrationRequest = {
  readonly apiVersion: "littleworkflow.dev/v0.1";
  readonly kind: "OrchestrationRequest";
  readonly requestId: string;
  readonly actor?: unknown;
  readonly metadata: {
    readonly name: string;
    readonly description?: string;
    readonly policy?: string;
  };
  readonly messages: {
    readonly user: string;
    readonly system?: string;
  };
  readonly input: unknown;
  readonly inputSchema: NormalizedSchemaDescriptor;
  readonly suggestedInputSchema?: NormalizedSchemaDescriptor;
  readonly requestedOutput: CompilerOutputMode;
  readonly capabilityManifest: CapabilityManifest;
  readonly controls: {
    readonly maxWorkflowRevisions: number;
  };
  readonly outerLoop?: OrchestrationRequestOuterLoop;
  readonly locks: CompilerRequestLocks;
};

export type CompilerOutputMode =
  | { readonly mode: "text"; readonly name?: string; readonly description?: string }
  | {
      readonly mode: "object";
      readonly schema: NormalizedSchemaDescriptor;
      readonly name?: string;
      readonly description?: string;
    }
  | {
      readonly mode: "array";
      readonly schema: NormalizedSchemaDescriptor;
      readonly name?: string;
      readonly description?: string;
    }
  | {
      readonly mode: "choice";
      readonly values: readonly string[];
      readonly name?: string;
      readonly description?: string;
    }
  | {
      readonly mode: "json";
      readonly schema?: NormalizedSchemaDescriptor;
      readonly name?: string;
      readonly description?: string;
    };

export type CapabilityManifest = {
  readonly stepTypes: readonly LwirStep["uses"][];
  readonly agents?: readonly NamedAgent[];
  readonly agentPolicy?: string;
  readonly toolSelection: ToolSelectionPolicy;
  readonly tools: readonly ToolSnapshot[];
  readonly models: readonly ModelSlotSnapshot[];
  readonly modelSlots: readonly string[];
  readonly mcpCapabilitiesHash?: string;
  readonly workerHarness?: {
    readonly harnessId: string;
  };
  readonly secrets: readonly string[];
  readonly network: {
    readonly default: "deny";
    readonly allow: readonly string[];
  };
  readonly bash: NormalizedBashCapabilities;
};

export type ToolScope = "global";

export type ToolSnapshot = {
  readonly name: string;
  readonly scope: ToolScope;
  readonly description?: string;
  readonly inputSchema?: NormalizedSchemaDescriptor;
  readonly outputSchema?: NormalizedSchemaDescriptor;
  readonly approvalRequired?: true;
  readonly descriptionHash: string;
  readonly inputSchemaHash?: string;
  readonly outputSchemaHash?: string;
};

export type ModelSlotSnapshot = {
  readonly slotId: string;
  readonly role: string;
  readonly metadata: unknown;
  readonly modelIdentity: unknown;
  readonly metadataHash: string;
  readonly modelIdentityHash: string;
};

export type ModelSlotLock = {
  readonly slotId: string;
  readonly role: string;
  readonly metadataHash: string;
  readonly modelIdentityHash: string;
};

export type CompilerRequestLocks = {
  readonly requestHash: string;
  readonly inputHash: string;
  readonly plannedInputStructure: ConcreteInputStructure;
  readonly plannedInputStructureHash: string;
  readonly workflowDefinitionHash: string;
  readonly inputSchemaHash: string;
  readonly requestedOutputHash: string;
  readonly capabilityManifest: CapabilityManifest;
  readonly modelSlots: readonly ModelSlotLock[];
  readonly tools: readonly ToolSnapshot[];
};

export type PlannerRepairContext = {
  readonly previousLwir: unknown;
  readonly findings: readonly LwirValidationFinding[];
};

export type SuperviseOuterLoopState = {
  readonly goal: { readonly workflowDefinitionHash: string; readonly description: string };
  readonly cycles: ReadonlyArray<{
    readonly cycleNumber: number;
    readonly workflowVersionId: string;
    readonly runId: string;
    readonly status: "completed" | "failed";
    readonly output: unknown;
    readonly summary?: string;
  }>;
};

export type SuperviseDecision =
  | { readonly kind: "done"; readonly finalOutput: unknown }
  | { readonly kind: "continue"; readonly promptNote?: string };

export type PlannerAdapter = {
  draft(
    request: OrchestrationRequest,
    repair?: PlannerRepairContext,
  ): Promise<unknown>;
  supervise?(state: SuperviseOuterLoopState): Promise<SuperviseDecision>;
};

export type CompilerRevision = {
  readonly revision: number;
  readonly lwir: unknown;
  readonly valid: boolean;
  readonly findings: readonly LwirValidationFinding[];
};

export type WorkflowCompileOptions = {
  readonly input: unknown;
  readonly planner?: PlannerAdapter;
  readonly tools?: ToolRegistry;
  readonly requestId?: string;
  readonly actor?: unknown;
  readonly controls?: {
    readonly maxWorkflowRevisions?: number;
  };
  readonly maxWorkflowRevisions?: number;
  readonly outerLoop?: OrchestrationRequestOptions["outerLoop"];
  readonly promptNote?: string;
  readonly bash?: BashCapabilities;
  readonly mcpCapabilities?: unknown;
  readonly onCompilerLifecycleEvent?: (
    event: CompilerLifecycleEvent,
  ) => Promise<void> | void;
  readonly plannerHarnessRuntime?: PlannerHarnessRuntimeContext;
  /**
   * Keep this stored WorkflowVersion without calling the planner. The runtime sets it when nothing
   * the planner reads has changed since the version was planned, so a review would only repeat the
   * last answer. Compile still records the request and checks the input before handing back.
   */
  readonly keepWithoutPlanner?: {
    readonly workflowVersionId: string;
    readonly rationale: string;
    readonly acknowledgedWarnings?: readonly string[];
  };
};

export type PlannerHarnessRuntimeContext = {
  readonly world: LocalWorld;
  readonly runId: RunId;
  readonly parentRunId?: RunId;
  readonly logDir: string;
  readonly memoryMounts: readonly MemoryMount[];
  readonly scratchMounts: readonly ScratchMount[];
  readonly skills: readonly SkillDescriptor[];
  readonly skillWarnings?: readonly Record<string, unknown>[];
  readonly mcpCapabilities?: unknown;
  readonly bashCapabilities?: BashCapabilities;
  readonly abortSignal?: AbortSignal;
};

export type OrchestrationRequestOptions = {
  readonly input: unknown;
  readonly tools?: ToolRegistry;
  readonly requestId?: string;
  readonly actor?: unknown;
  readonly controls?: {
    readonly maxWorkflowRevisions?: number;
  };
  readonly maxWorkflowRevisions?: number;
  readonly outerLoop?: Omit<OrchestrationRequestOuterLoop, "isFinalCycle"> & { readonly isFinalCycle?: boolean };
  readonly promptNote?: string;
  readonly bash?: BashCapabilities;
  readonly mcpCapabilities?: unknown;
  readonly supportsSuspension?: boolean;
};

export type WorkflowCompileResult = {
  readonly request: OrchestrationRequest;
  readonly workflowVersion: CompiledWorkflowVersion;
  readonly revisions: readonly CompilerRevision[];
  readonly lock: WorkflowVersionLock;
  readonly plannerReuseDecision?: PlannerCompileReuseDecision;
};

export type PlannerCompileReuseDecision =
  | {
      readonly kind: "adapt";
      readonly baseWorkflowVersionId: string;
      readonly rationale: string;
    }
  | {
      readonly kind: "draft_fresh";
      readonly rationale: string;
    };

export type CompilerLifecycleEvent =
  | {
      readonly type: "OrchestrationRequested";
      readonly request: OrchestrationRequest;
      /** True when compile keeps a stored version and the planner will not run. */
      readonly keepsWithoutPlanner?: true;
    }
  | {
      readonly type: "PlannerStarted";
      readonly request: OrchestrationRequest;
      readonly revision: number;
      readonly repair?: PlannerRepairContext;
    }
  | {
      readonly type: "PlannerDraftedWorkflow";
      readonly request: OrchestrationRequest;
      readonly revision: CompilerRevision;
    }
  | {
      readonly type: "WorkflowValidationFailed";
      readonly request: OrchestrationRequest;
      readonly revision: CompilerRevision;
    }
  | {
      readonly type: "WorkflowValidationSucceeded";
      readonly request: OrchestrationRequest;
      readonly revision: CompilerRevision;
      readonly workflowVersion: CompiledWorkflowVersion;
    };

export type CompiledWorkflowVersion = Omit<WorkflowVersion, "id" | "hash"> & {
  readonly id: string;
  readonly hash: string;
  readonly lwirVersionId: string;
  readonly lwirHash: string;
  readonly lock: WorkflowVersionLock;
};

export type WorkflowVersionLock = {
  readonly workflowVersionId: string;
  readonly workflowVersionHash: string;
  readonly lwirVersionId: string;
  readonly lwirHash: string;
  readonly requestId: string;
  readonly requestHash: string;
  readonly inputHash: string;
  readonly plannedInputStructure: ConcreteInputStructure;
  readonly plannedInputStructureHash: string;
  readonly inputBinding?: "required";
  readonly workflowDefinitionHash: string;
  readonly planningDefinitionSnapshot?: PlanningDefinitionSnapshot;
  readonly planningDefinitionSnapshotHash?: string;
  readonly inputSchemaHash: string;
  readonly requestedOutput: CompilerOutputMode;
  readonly requestedOutputHash: string;
  readonly capabilityManifest: CapabilityManifest;
  readonly capabilityManifestHash: string;
  readonly modelSlots: readonly ModelSlotLock[];
  readonly tools: readonly ToolSnapshot[];
  readonly validationHash: string;
};

const ALPHA_STEP_TYPES = [
  "ai.generate",
  "agent.run",
  "tool.call",
  "code.run",
  "parallel",
  "decision",
] as const;
// 3 real attempts: the Md2 repair-loop fix means each revision now genuinely re-prompts
// the planner with its prior validation findings (they used to be useless replays), so 3
// is already 3 self-correction passes.
const DEFAULT_MAX_WORKFLOW_REVISIONS = 3;


type OrchestrationRequestBody = Omit<OrchestrationRequest, "requestId" | "locks"> & {
  readonly locks: Omit<CompilerRequestLocks, "requestHash">;
};
type OrchestrationRequestHashInput = Omit<OrchestrationRequest, "locks"> & {
  readonly locks: Omit<CompilerRequestLocks, "requestHash">;
};
type CompilerWorkflowVersionLockSeed = Omit<
  WorkflowVersionLock,
  "workflowVersionId" | "workflowVersionHash"
>;

export class WorkflowInputValidationError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowInputValidationError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class WorkflowSchemaValidationError extends TypeError {
  readonly findings: readonly LwirValidationFinding[];

  constructor(findings: readonly LwirValidationFinding[]) {
    super(findings.map((finding) => `${finding.path}: ${finding.message}`).join("; "));
    this.name = "WorkflowSchemaValidationError";
    this.findings = findings;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class WorkflowCompileError extends Error {
  readonly request: OrchestrationRequest;
  readonly revisions: readonly CompilerRevision[];

  constructor(
    request: OrchestrationRequest,
    revisions: readonly CompilerRevision[],
    message = "Planner did not produce valid LWIR within maxWorkflowRevisions.",
  ) {
    super(message);
    this.name = "WorkflowCompileError";
    this.request = request;
    this.revisions = revisions;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class PlannerReuseUnchangedDecisionError extends Error {
  readonly workflowVersionId: string;
  readonly rationale: string;
  readonly acknowledgedWarnings?: readonly string[];

  constructor(options: {
    readonly workflowVersionId: string;
    readonly rationale: string;
    readonly acknowledgedWarnings?: readonly string[];
  }) {
    super(
      "Planner selected reuse_unchanged; runtime integration must handle workflow version reuse.",
    );
    this.name = "PlannerReuseUnchangedDecisionError";
    this.workflowVersionId = options.workflowVersionId;
    this.rationale = options.rationale;
    this.acknowledgedWarnings = options.acknowledgedWarnings;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class WorkflowMissingToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowMissingToolError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function toOrchestrationRequest(
  workflow: CompilableWorkflowDefinition,
  options: OrchestrationRequestOptions,
): OrchestrationRequest {
  const inputSchema = workflow.inputSchema === undefined
    ? true
    : normalizeSchema(workflow.inputSchema);
  const suggestedInputSchema = workflow.suggestedInputSchema === undefined
    ? undefined
    : normalizeSchema(workflow.suggestedInputSchema);
  const requestedOutput = compileOutputMode(workflow);
  validateSchemaForRequest(inputSchema, "$.inputSchema");
  if (suggestedInputSchema !== undefined) {
    validateSchemaForRequest(suggestedInputSchema, "$.suggestedInputSchema");
  }
  validateSchemaForRequest(requestedOutputSchema(requestedOutput), "$.requestedOutput.schema");
  const models = modelSlotEntries(workflow);
  const modelLocks = models.map((entry) => entry.lock);
  const tools = allToolSnapshots(workflow, options.tools);
  const maxWorkflowRevisions = maxWorkflowRevisionsFor(options);
  const bashCapabilities = options.bash ?? workflow.bash;
  const workerHarness = workerHarnessCapability(workflow);
  const input = canonicalClone(options.input);
  validateInputAgainstSchema(input, inputSchema);
  const inputHash = sha256Digest(input);
  const plannedInputStructure = concreteInputStructure(input);
  const plannedInputStructureHash = sha256Digest(plannedInputStructure);
  const canRunAgents = isWorkflowAgentRunner(workflow.worker?.agentRunner);
  const agents = canRunAgents ? workflowAgentDefinitions(workflow.agents) : [];
  const stepTypes: LwirStep["uses"][] = ALPHA_STEP_TYPES.filter((type) => canRunAgents || type !== "agent.run");
  if (options.supportsSuspension) stepTypes.push("wait", "approval");
  const capabilityManifest = {
    stepTypes,
    ...(agents.length === 0 ? {} : { agents }),
    ...(canRunAgents && workflow.policy !== undefined ? { agentPolicy: workflow.policy } : {}),
    toolSelection: workflow.toolSelection ?? "planner_selected",
    tools,
    models: models.map((entry) => entry.snapshot),
    modelSlots: modelLocks.map((slot) => slot.slotId),
    ...(options.mcpCapabilities === undefined
      ? {}
      : { mcpCapabilitiesHash: sha256Digest(options.mcpCapabilities) }),
    ...(workerHarness === undefined ? {} : { workerHarness }),
    secrets: [],
    network: { default: "deny", allow: [] },
    bash: normalizeBashCapabilities(bashCapabilities),
  } satisfies CapabilityManifest;
  const requestBody = {
    apiVersion: "littleworkflow.dev/v0.1",
    kind: "OrchestrationRequest",
    ...(options.actor === undefined ? {} : { actor: options.actor }),
    metadata: stripUndefined({
      name: workflow.id,
      description: workflow.description,
      policy: workflow.policy,
    }) as OrchestrationRequest["metadata"],
    messages: {
      user: workflow.description ?? workflow.id,
      ...(options.promptNote !== undefined
        ? { system: `\n\n--- Prior cycle note ---\n${options.promptNote}` }
        : {}),
    },
    input,
    inputSchema,
    ...(suggestedInputSchema === undefined ? {} : { suggestedInputSchema }),
    requestedOutput,
    capabilityManifest,
    controls: { maxWorkflowRevisions },
    ...(options.outerLoop === undefined
      ? {}
      : {
          outerLoop: {
            ...options.outerLoop,
            isFinalCycle:
              options.outerLoop.isFinalCycle ??
              options.outerLoop.cycleNumber === options.outerLoop.maxCycles,
          },
        }),
    locks: {
      inputHash,
      plannedInputStructure,
      plannedInputStructureHash,
      workflowDefinitionHash: getWorkflowDefinitionHash(workflow, options.tools),
      inputSchemaHash: sha256Digest(inputSchema),
      requestedOutputHash: sha256Digest(requestedOutput),
      capabilityManifest,
      modelSlots: modelLocks,
      tools,
    },
  } satisfies OrchestrationRequestBody;
  const requestBodyHash = sha256Digest(requestBody);
  const requestHashInput = {
    ...requestBody,
    requestId: options.requestId ?? requestIdFor(requestBodyHash),
  } satisfies OrchestrationRequestHashInput;
  const requestHash = sha256Digest(requestHashInput);
  const request = {
    ...requestHashInput,
    locks: {
      ...requestHashInput.locks,
      requestHash,
    },
  } satisfies OrchestrationRequest;
  return deepFreeze(canonicalClone(request));
}

export function requestedOutputHashForWorkflow(
  workflow: CompilableWorkflowDefinition,
): string {
  return sha256Digest(compileOutputMode(workflow));
}

export async function compileWorkflow(
  workflow: CompilableWorkflowDefinition,
  options: WorkflowCompileOptions,
): Promise<WorkflowCompileResult> {
  const request = toOrchestrationRequest(workflow, options);
  const planner = plannerAdapterForCompile(workflow, options, request);
  const fixedPlan = isFixedPlanPlanner(workflow.planner);
  await options.onCompilerLifecycleEvent?.({
    type: "OrchestrationRequested",
    request,
    ...(options.keepWithoutPlanner === undefined ? {} : { keepsWithoutPlanner: true as const }),
  });
  validateInputAgainstSchema(request.input, request.inputSchema);
  if (options.keepWithoutPlanner !== undefined) {
    throw new PlannerReuseUnchangedDecisionError(options.keepWithoutPlanner);
  }

  const revisions: CompilerRevision[] = [];
  let repair: PlannerRepairContext | undefined;
  for (let revision = 1; revision <= request.controls.maxWorkflowRevisions; revision += 1) {
    await options.onCompilerLifecycleEvent?.({
      type: "PlannerStarted",
      request,
      revision,
      ...(repair === undefined ? {} : { repair }),
    });
    const plannerOutput = await planner.draft(request, repair);
    const unwrappedPlannerOutput = unwrapPlannerDecision(plannerOutput);
    const { plannerReuseDecision } = unwrappedPlannerOutput;
    // A drafted plan that reads an earlier step's output without listing it in `needs` gets the
    // entry added, instead of costing a repair call. A fixed plan runs as its author wrote it.
    const lwir = fixedPlan ? unwrappedPlannerOutput.lwir : inferStepNeeds(unwrappedPlannerOutput.lwir);
    const validation = validateLwir(lwir);
    // A one-shot plan binds to concrete input; its input schema is `true`.
    const findings = validation.valid ? validateRequestBinding(lwir, request, request.inputSchema !== true) : validation.findings;
    const findingSnapshot = deepFreeze(canonicalClone(findings));
    const lwirSnapshot = snapshotRevisionValue(lwir, findingSnapshot);
    const record: CompilerRevision = deepFreeze({
      revision,
      lwir: lwirSnapshot,
      valid: findingSnapshot.length === 0,
      findings: findingSnapshot,
    });
    revisions.push(record);
    await options.onCompilerLifecycleEvent?.({
      type: "PlannerDraftedWorkflow",
      request,
      revision: record,
    });

    if (record.valid) {
      return await finalizeValidLwir({ record, request, revisions, options, workflow, plannerReuseDecision });
    }

    await options.onCompilerLifecycleEvent?.({
      type: "WorkflowValidationFailed",
      request,
      revision: record,
    });
    if (fixedPlan) {
      // A fixed plan is the author's plan: asking again returns the same document, and the
      // synthesized fallback below would run a different plan in its place.
      throw new WorkflowCompileError(
        request,
        deepFreeze([...revisions]),
        `Fixed plan for workflow '${request.metadata.name}' is invalid: ${
          record.findings.map((finding) => `${finding.path}: ${finding.message}`).join("; ")
        }`,
      );
    }
    repair = deepFreeze({
      previousLwir: record.lwir,
      findings: record.findings,
    });
  }

  // Deterministic floor. A workflow that just needs a model to produce its
  // declared output has an obvious plan: a single ai.generate step. If the LLM
  // planner couldn't produce valid LWIR within its revisions, fall back to that
  // synthesized plan so a bare workflow (description + output schema + a model
  // slot, no planner prompt) still compiles instead of hard-failing.
  const synthesized = synthesizeSimpleLwir(request);
  if (synthesized !== undefined) {
    const validation = validateLwir(synthesized);
    const findings = validation.valid ? validateRequestBinding(synthesized, request, request.inputSchema !== true) : validation.findings;
    if (findings.length === 0) {
      const record: CompilerRevision = deepFreeze({
        revision: revisions.length + 1,
        lwir: snapshotRevisionValue(synthesized, deepFreeze([])),
        valid: true,
        findings: deepFreeze([]),
      });
      revisions.push(record);
      await options.onCompilerLifecycleEvent?.({
        type: "PlannerDraftedWorkflow",
        request,
        revision: record,
      });
      return await finalizeValidLwir({ record, request, revisions, options, workflow });
    }
  }

  throw new WorkflowCompileError(request, deepFreeze([...revisions]));
}

/**
 * Build the {@link WorkflowCompileResult} from a validated LWIR revision —
 * registers the workflow version, computes the lock + identity, and emits the
 * success lifecycle event. Shared by the planner path and the deterministic
 * synthesis fallback.
 */
async function finalizeValidLwir(args: {
  readonly record: CompilerRevision;
  readonly request: OrchestrationRequest;
  readonly revisions: readonly CompilerRevision[];
  readonly options: WorkflowCompileOptions;
  readonly workflow: CompilableWorkflowDefinition;
  readonly plannerReuseDecision?: PlannerCompileReuseDecision;
}): Promise<WorkflowCompileResult> {
  const { record, request, revisions, options, workflow, plannerReuseDecision } = args;
  const baseWorkflowVersion = registerWorkflowVersion(record.lwir);
  const capabilityManifestHash = sha256Digest(request.capabilityManifest);
  const planningDefinitionSnapshot = getPlanningDefinitionSnapshot(workflow, options.tools);
  const planningDefinitionSnapshotHash = sha256Digest(planningDefinitionSnapshot);
  const validationHash = computeCompilerValidationHash({
    canonicalizer: baseWorkflowVersion.canonicalizer,
    lwirVersionId: baseWorkflowVersion.id,
    lwirHash: baseWorkflowVersion.hash,
    requestId: request.requestId,
    requestHash: request.locks.requestHash,
    inputHash: request.locks.inputHash,
    plannedInputStructureHash: request.locks.plannedInputStructureHash,
    workflowDefinitionHash: request.locks.workflowDefinitionHash,
    inputSchemaHash: request.locks.inputSchemaHash,
    requestedOutputHash: request.locks.requestedOutputHash,
    capabilityManifestHash,
  });
  const lockSeed: CompilerWorkflowVersionLockSeed = deepFreeze({
    lwirVersionId: baseWorkflowVersion.id,
    lwirHash: baseWorkflowVersion.hash,
    requestId: request.requestId,
    requestHash: request.locks.requestHash,
    inputHash: request.locks.inputHash,
    plannedInputStructure: request.locks.plannedInputStructure,
    plannedInputStructureHash: request.locks.plannedInputStructureHash,
    inputBinding: "required",
    workflowDefinitionHash: request.locks.workflowDefinitionHash,
    planningDefinitionSnapshot,
    planningDefinitionSnapshotHash,
    inputSchemaHash: request.locks.inputSchemaHash,
    requestedOutput: request.requestedOutput,
    requestedOutputHash: request.locks.requestedOutputHash,
    capabilityManifest: request.capabilityManifest,
    capabilityManifestHash,
    modelSlots: request.locks.modelSlots,
    tools: request.locks.tools,
    validationHash,
  });
  const { workflowVersionHash, workflowVersionId } = computeCompiledWorkflowVersionIdentity({
    canonicalizer: baseWorkflowVersion.canonicalizer,
    lwirVersionId: baseWorkflowVersion.id,
    lwirHash: baseWorkflowVersion.hash,
    lockSeed,
  });
  const lock = deepFreeze({
    workflowVersionId,
    workflowVersionHash,
    ...lockSeed,
  });
  const workflowVersion = deepFreeze({
    ...baseWorkflowVersion,
    id: workflowVersionId,
    hash: workflowVersionHash,
    lwirVersionId: baseWorkflowVersion.id,
    lwirHash: baseWorkflowVersion.hash,
    lock,
  });
  await options.onCompilerLifecycleEvent?.({
    type: "WorkflowValidationSucceeded",
    request,
    revision: record,
    workflowVersion,
  });
  return {
    request,
    workflowVersion,
    revisions: deepFreeze([...revisions]),
    lock,
    ...(plannerReuseDecision === undefined ? {} : { plannerReuseDecision }),
  };
}

/**
 * Synthesize the obvious single-step LWIR for a workflow that needs a model to
 * produce its declared output: one `ai.generate` step bound to the first
 * available model slot, passing the whole input through, emitting the requested
 * output schema. Returns `undefined` when there is no model slot to bind (then
 * the workflow genuinely needs a planner-authored plan). Used both as the LLM
 * planner's reference example and as the deterministic compile fallback.
 */
export function synthesizeSimpleLwir(request: OrchestrationRequest): LwirWorkflow | undefined {
  const modelSlots = request.capabilityManifest.modelSlots;
  // The obvious single-model plan applies only when the workflow needs a model to
  // produce its output and registers no tools. A workflow that registers tools
  // likely needs to call them, so a tool-less single step would be valid but
  // wrong — defer those to the planner instead of synthesizing.
  if (modelSlots.length === 0 || request.capabilityManifest.tools.length > 0) {
    return undefined;
  }
  const modelSlot = modelSlots[0];
  const requested = request.requestedOutput;
  const outputSchema = requestedOutputSchema(requested);
  const description = request.metadata.description;
  return {
    apiVersion: "littleworkflow.dev/v0.1",
    kind: "Workflow",
    metadata: {
      name: request.metadata.name,
      version: "0.1.0-alpha",
      ...(description === undefined ? {} : { description }),
    },
    input: { schema: request.inputSchema },
    output: { schema: outputSchema },
    permissions: { tools: [], models: [modelSlot], secrets: [], network: [] },
    steps: [
      {
        id: "generate",
        uses: "ai.generate",
        input: "{{ input }}",
        with: { model: modelSlot, ...(description === undefined ? {} : { prompt: description }) },
        output: stepOutputForRequested(requested),
      },
    ],
  } as LwirWorkflow;
}

/**
 * A format-valid LWIR reference for the planner to ADAPT — used only as a planner
 * reference example, never as a deterministic compile fallback. For a tool-free
 * workflow this is {@link synthesizeSimpleLwir} (the exact one-step plan). For a
 * tool-registering workflow (where the simple plan is gated out) it returns a valid
 * `tool.call` -> `ai.generate` skeleton showing the required format and how to bind
 * this workflow's own tools — so a planner model never has to author the proprietary
 * LWIR format blind from a bare capability list.
 */
export function synthesizeReferenceLwir(request: OrchestrationRequest): LwirWorkflow | undefined {
  const simple = synthesizeSimpleLwir(request);
  if (simple !== undefined) {
    return simple;
  }
  const modelSlots = request.capabilityManifest.modelSlots;
  const tools = request.capabilityManifest.tools;
  if (modelSlots.length === 0 || tools.length === 0) {
    return undefined;
  }
  const modelSlot = modelSlots[0];
  const firstTool = tools[0];
  const requested = request.requestedOutput;
  const outputSchema = requestedOutputSchema(requested);
  const description = request.metadata.description;
  const toolStepId = "call_tool";
  return {
    apiVersion: "littleworkflow.dev/v0.1",
    kind: "Workflow",
    metadata: {
      name: request.metadata.name,
      version: "0.1.0-alpha",
      ...(description === undefined ? {} : { description }),
    },
    input: { schema: request.inputSchema },
    output: { schema: outputSchema },
    permissions: { tools: tools.map((tool) => tool.name), models: [modelSlot], secrets: [], network: [] },
    steps: [
      {
        id: toolStepId,
        uses: "tool.call",
        with: { tool: firstTool.name, args: skeletonToolArgs(firstTool.inputSchema) },
        output: { mode: "json", schema: true },
      },
      {
        id: "generate",
        uses: "ai.generate",
        needs: [toolStepId],
        input: "{{ input }}",
        with: { model: modelSlot, ...(description === undefined ? {} : { prompt: description }) },
        output: stepOutputForRequested(requested),
      },
    ],
  } as LwirWorkflow;
}

/** A valid parallel step for the planner to adapt. Its format is the hardest part of the LWIR to guess. */
export function parallelStepExample(modelSlot: string): LwirStep {
  return {
    id: "check_each",
    uses: "parallel",
    needs: ["read"],
    with: {
      items: "{{ steps.read.output.files }}",
      itemKey: "{{ item.name }}",
      cardinality: { kind: "matches_items" },
      maxConcurrency: 8,
      failureMode: "all_settled",
      fanIn: { order: "input", output: "array" },
    },
    steps: [
      {
        id: "check",
        uses: "ai.generate",
        input: "{{ item }}",
        with: { model: modelSlot, prompt: "What to do with this one item" },
        output: {
          mode: "object",
          schema: { type: "object", additionalProperties: false, required: ["fits", "reason"], properties: { fits: { type: "boolean" }, reason: { type: "string" } } },
        },
      },
    ],
    output: {
      mode: "array",
      schema: {
        type: "array",
        items: {
          type: "object",
          required: ["itemKey", "status", "artifacts"],
          properties: { itemKey: { type: "string" }, status: { type: "string" }, output: true, error: true, artifacts: { type: "array" } },
        },
      },
    },
  } as unknown as LwirStep;
}

/**
 * Build a `tool.call` step's `with.args` from a tool's input schema: map each input
 * property to a `{{ input.<prop> }}` expression. Passing the whole `{{ input }}` would
 * break tools with strict (`additionalProperties: false`) schemas, so the skeleton must
 * show per-field args. Falls back to the whole input for a tool with no object schema.
 */
function skeletonToolArgs(inputSchema: NormalizedSchemaDescriptor | undefined): unknown {
  if (typeof inputSchema === "object" && inputSchema !== null) {
    const properties = (inputSchema as { readonly properties?: unknown }).properties;
    if (typeof properties === "object" && properties !== null) {
      const keys = Object.keys(properties as Record<string, unknown>);
      if (keys.length > 0) {
        const args: Record<string, string> = {};
        for (const key of keys) {
          args[key] = `{{ input.${key} }}`;
        }
        return args;
      }
    }
  }
  return "{{ input }}";
}

/** The ai.generate step output that produces the workflow's requested output. */
function stepOutputForRequested(requested: CompilerOutputMode): LwirStepOutput {
  switch (requested.mode) {
    case "object":
    case "array":
      return { mode: requested.mode, schema: requested.schema };
    case "choice":
      return { mode: "choice", values: requested.values };
    case "json":
      return { mode: "json", schema: requested.schema ?? true };
    case "text":
      return { mode: "text" };
  }
}

/**
 * The planning context handed to the planner every compile: the concrete model
 * slots / tools / step types it may bind, and — when the workflow is
 * synthesizable — a complete valid reference LWIR to adapt. This is what lets a
 * workflow compile with no developer-authored planner prompt.
 */
export function buildPlanningContext(request: OrchestrationRequest): string {
  const manifest = request.capabilityManifest;
  const lines: string[] = [];
  lines.push("Available capabilities for this workflow (use ONLY these ids — never invent model or tool ids):");
  lines.push(`- model slots (set as a step's with.model): ${manifest.modelSlots.length === 0 ? "(none)" : manifest.modelSlots.join(", ")}`);
  if (manifest.stepTypes.includes("agent.run")) {
    if (manifest.agents?.length) {
      lines.push(`- named agents (use a literal name in agent.run and list it in permissions.agents): ${JSON.stringify(
        manifest.agents.map(({ name, description, model, tools }) => ({ name, description, model, tools })),
      )}`);
    }
    lines.push("agent.run takes a literal with.agent (name or inline definition), optional with.model (required without an agent model), optional with.effort, and a JSON input prompt. Include the selected slot in permissions.models and the agent's tools in permissions.tools.");
  }
  lines.push("ai.generate also accepts with.effort.");
  if (manifest.tools.length === 0) {
    lines.push("- tools (set as a tool.call step's with.tool): (none)");
  } else {
    lines.push("- tools (call via a tool.call step; the step's with.args object MUST match that tool's input schema below — pass only the listed properties):");
    for (const t of manifest.tools) {
      const desc = t.description === undefined ? "" : ` — ${t.description}`;
      const schema = t.inputSchema === undefined ? "(no input)" : JSON.stringify(t.inputSchema);
      // The output schema gives the field names a `{{ steps.<id>.output.<field> }}` reads.
      const output = t.outputSchema === undefined ? "" : `; output schema: ${JSON.stringify(t.outputSchema)}`;
      lines.push(`    - ${t.name}${desc}; input schema: ${schema}${output}`);
    }
  }
  lines.push(`- step types (a step's uses): ${manifest.stepTypes.join(", ")}`);
  if (manifest.stepTypes.includes("wait")) {
    lines.push("Use wait or approval only when the workflow calls for it. Wait takes exactly one of with.until (ISO timestamp with timezone) or with.durationMs. Approval accepts an optional literal with.message and with.show from earlier step outputs. Rejection ends the run. These steps declare no input, output, or repair.");
  }
  if (manifest.stepTypes.includes("parallel") && manifest.modelSlots.length > 0) {
    lines.push("");
    // One model step that reads a hundred files skips some of them, and nobody notices.
    lines.push(
      "When the same work is done on every item of a list (each file, order or person), use a parallel step, so that each item gets a model call of its own. Never give the whole list to one ai.generate step for that: it leaves items out. " +
        "`items` is the list, from the input or an earlier step's output, and `itemKey` is a string that differs for each item. Inside its `steps`, {{ item.<field> }} is the item. Leave maxBranches out, because a later run can have more items. " +
        "Its output is an array of { itemKey, status, output, error }, and a later step can read it to compare or sum up. An example, with invented field names:",
    );
    lines.push(JSON.stringify(parallelStepExample(manifest.modelSlots[0]), null, 2));
  }
  lines.push("");
  // Left to itself a planner model paraphrases a stated policy into its own cut-offs, and a case
  // the policy never covered gets a rule nobody wrote.
  lines.push(
    "If the workflow description states rules, a policy or thresholds, copy them word for word into the with.system of each ai.generate step that applies them. Do not add, drop, tighten or loosen a rule, and do not invent a cut-off the description does not state.",
  );
  if (manifest.modelSlots.length > 0) {
    // Asked for "years" alone, a model gives a CV from 04/2023 until today one year too few.
    lines.push(
      "An ai.generate step with an output schema writes its fields in their order and nothing else, and it can't run code. When it has to work a field out (a sum, a length of time, a score), give its schema a string field `working` before that field, and say in the prompt that every step of each calculation is written out there first, such as (2024 - 2020) x 12 + (4 - 7) = 48 - 3 = 45 months, and not only its result. Do that in a step before the last one: the last step writes the declared output and has no such field.",
    );
  }
  // A kept plan runs again, without a planner call, for later inputs of the same shape, so a
  // value copied from this run's input would be reused for every later input.
  lines.push(
    "This plan is kept and reused for later runs whose input has the same shape. Read input values through {{ input.<field> }} expressions; never copy a value from this run's input into a step's with.prompt, with.system or with.args.",
  );
  if (request.metadata.policy !== undefined) {
    lines.push("");
    lines.push(
      "This workflow has a policy. The runtime adds it, word for word, to the system prompt of every ai.generate step, so do not copy it into with.system. Plan the steps it needs (for example a tool.call for each fact it checks), and do not add rules of your own. The policy:",
    );
    lines.push(request.metadata.policy);
  }
  const reference = synthesizeSimpleLwir(request);
  if (reference !== undefined) {
    lines.push("");
    lines.push(
      "A valid reference LWIR for THIS workflow is below. It already satisfies the output contract — return it as-is, or adapt it (e.g. add steps) if the task needs more. Return ONLY the LWIR JSON, no prose or markdown fences:",
    );
    lines.push(JSON.stringify(reference, null, 2));
    return lines.join("\n");
  }
  // Tool-registering workflows have no simple synthesis, but must NOT be left to author
  // the LWIR format from a bare id list (weak models can't). Give them a valid skeleton.
  const skeleton = synthesizeReferenceLwir(request);
  if (skeleton !== undefined) {
    lines.push("");
    lines.push(
      'This workflow registers tools, so author the plan yourself. Below is a VALID LWIR skeleton in the required format that calls a tool and then generates the declared output. Adapt it: add a `tool.call` step for each tool you need, chain steps with `needs: ["<step id>"]`, reference a prior result with a `{{ steps.<id>.output }}` expression, and keep the final step producing the declared output schema. Return ONLY the LWIR JSON, no prose or markdown fences:',
    );
    lines.push(JSON.stringify(skeleton, null, 2));
  }
  return lines.join("\n");
}

function composePlanningContext(planningContext: string, priorNote: string | undefined): string {
  return priorNote === undefined ? planningContext : `${planningContext}\n\n${priorNote}`;
}

/**
 * Turn a rejected draft + its validation findings into a repair note appended to the
 * planner's prompt on the next revision. This both (a) tells the model exactly what to
 * fix and (b) changes the prompt so the durable planner harness re-invokes the model
 * instead of replaying the same invalid draft.
 */
export function buildPlannerRepairNote(repair: PlannerRepairContext, revision?: number): string {
  const findings = repair.findings.length === 0
    ? "(validator reported no specific findings)"
    : repair.findings.map((finding) => `- ${finding.path}: ${finding.message}`).join("\n");
  return [
    "Your previous LWIR draft was REJECTED by the validator. Fix EVERY error listed below and return corrected LWIR — ONLY the JSON, no prose or markdown fences.",
    "",
    // The revision keeps each retry's prompt distinct even when the model repeats the same
    // rejected draft, so the retry re-invokes it instead of replaying the earlier session.
    ...(revision === undefined ? [] : [`This is planner revision ${revision}.`, ""]),
    "Validation errors:",
    findings,
    "",
    "Your previous (invalid) draft was:",
    JSON.stringify(repair.previousLwir),
  ].join("\n");
}

function unwrapPlannerDecision(value: unknown): {
  readonly lwir: unknown;
  readonly plannerReuseDecision?: PlannerCompileReuseDecision;
} {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return { lwir: value };
  }

  switch (value.kind) {
    case "adapt":
      return {
        lwir: value.lwir,
        plannerReuseDecision: {
          kind: "adapt",
          baseWorkflowVersionId: stringDecisionValue(value.baseWorkflowVersionId),
          rationale: stringDecisionValue(value.rationale),
        },
      };
    case "draft_fresh":
      return {
        lwir: value.lwir,
        plannerReuseDecision: {
          kind: "draft_fresh",
          rationale: stringDecisionValue(value.rationale),
        },
      };
    case "reuse_unchanged":
      throw new PlannerReuseUnchangedDecisionError({
        workflowVersionId: stringDecisionValue(value.workflowVersionId),
        rationale: stringDecisionValue(value.rationale),
        acknowledgedWarnings: stringArrayDecisionValue(value.acknowledgedWarnings),
      });
    default:
      return { lwir: value };
  }
}

function stringDecisionValue(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stringArrayDecisionValue(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? value
    : undefined;
}

function plannerAdapterForCompile(
  workflow: CompilableWorkflowDefinition,
  options: WorkflowCompileOptions,
  request: OrchestrationRequest,
): PlannerAdapter {
  const plannerConfig = workflow.planner;
  if (plannerConfig === undefined) {
    if (options.planner !== undefined) {
      return options.planner;
    }
    throw new Error("compileWorkflow requires a planner adapter in alpha.");
  }

  const harness = isHarnessLike(plannerConfig.harness)
    ? plannerConfig.harness
    : workflowHarness;

  const resolvedModel = resolvePlannerModelSlot(plannerConfig.model);
  const runtime = options.plannerHarnessRuntime;
  const plannerBashCapabilities = runtime?.bashCapabilities ?? options.bash ?? workflow.bash;
  const harnessRunId = runtime?.runId ?? `compile:${request.requestId}`;
  const recorder = runtime === undefined
    ? createInMemoryHarnessRecorder(harnessRunId)
    : createHarnessEventRecorder({ world: runtime.world, runId: runtime.runId });
  const context = {
    scope: {
      runId: harnessRunId,
      ...(runtime?.parentRunId === undefined ? {} : { parentRunId: runtime.parentRunId }),
      logDir: runtime?.logDir ?? `/tmp/little-workflow/compile/${request.requestId}`,
      role: "planner",
    },
    model: {
      slotId: resolvedModel.slotId,
      providerId: resolvedModel.providerId ?? "runtime",
      modelId: resolvedModel.modelId ?? resolvedModel.slotId,
      model: resolvedModel.aiSdkModel,
    },
    ...(plannerConfig.system === undefined ? {} : { system: plannerConfig.system }),
    // Planning only writes the LWIR. The workflow's tools run later as tool.call steps and may
    // have side effects, so the planner is offered bash alone; its prompt still lists the tools.
    tools: {},
    bash: runtime === undefined
      ? createBashTool({
          cwd: process.cwd(),
          readableRoots: [{ path: process.cwd(), mode: "rw" }],
          ...(plannerBashCapabilities === undefined ? {} : { capabilities: plannerBashCapabilities }),
        })
      : createBashTool(plannerBashScope(runtime)),
    memoryMounts: runtime?.memoryMounts ?? [],
    scratchMounts: runtime?.scratchMounts ?? [],
    skills: runtime?.skills ?? [],
    recorder,
    session: {
      runId: harnessRunId,
      role: "planner" as const,
      task: { kind: "plan" as const },
      manifest: {},
      manifestHash: sha256Digest({}),
      ...(runtime?.parentRunId === undefined ? {} : { parentRunId: runtime.parentRunId }),
      ...(runtime?.skillWarnings === undefined || runtime.skillWarnings.length === 0 ? {} : { warnings: runtime.skillWarnings }),
    },
    mounts: runtime === undefined
      ? []
      : plannerHarnessMounts(runtime),
    durability: {
      append: async (event) => {
        const eventWithWarnings = eventWithSessionWarnings(event, runtime?.skillWarnings);
        if (eventWithWarnings.payload === undefined) {
          throw new TypeError("Little Workflow recorder requires an inline Harness event payload.");
        }
        await recorder.append({
          type: eventWithWarnings.type,
          appendIdempotencyKey: eventWithWarnings.appendIdempotencyKey,
          ...(eventWithWarnings.occurrenceId === undefined ? {} : { occurrenceId: eventWithWarnings.occurrenceId }),
          payload: eventWithWarnings.payload,
        });
      },
      priorEvents: async (query) => {
        const events = await recorder.priorEvents(query?.runId);
        const queryType = query?.type;
        return queryType === undefined
          ? events as never
          : events.filter((event) => isEventEnvelope(event) && event.type === queryType) as never;
      },
    },
    abortSignal: runtime?.abortSignal ?? new AbortController().signal,
  } as HarnessContext & {
    readonly recorder: HarnessEventRecorder;
    readonly bash: ReturnType<typeof createBashTool>;
  };

  let drafts = 0;
  return {
    async draft(requestInput, repair): Promise<unknown> {
      drafts += 1;
      const repairNote = repair === undefined ? undefined : buildPlannerRepairNote(repair, drafts);
      const task = {
        kind: "plan" as const,
        workflowSnapshot: {
          id: workflow.id,
          description: workflow.description ?? "",
          inputSchema: requestInput.inputSchema,
          ...(requestInput.suggestedInputSchema === undefined
            ? {}
            : { suggestedInputSchema: requestInput.suggestedInputSchema }),
          outputSchema: requestedOutputSchema(requestInput.requestedOutput),
          workflowDefinitionHash: requestInput.locks.workflowDefinitionHash,
        },
        input: requestInput.input,
        // Always give the planner the concrete capabilities + a valid reference
        // LWIR for this workflow, so it can author a plan with no dev-provided
        // system prompt. On a repair revision, the prior draft's validation errors
        // are appended so the model corrects them (and the changed prompt prevents
        // the durable harness from replaying the same rejected draft).
        systemMessage: composePlanningContext(
          composePlanningContext(buildPlanningContext(requestInput), requestInput.messages.system),
          repairNote,
        ),
        ...(requestInput.outerLoop === undefined
          ? {}
          : { outerLoopContext: requestInput.outerLoop }),
      };
      const manifest = plannerManifest({
        harnessId: harnessIdFor(harness),
        plannerModelSlotId: resolvedModel.slotId,
        ...(plannerConfig.system === undefined ? {} : { systemPrompt: plannerConfig.system }),
        skills: context.skills.map(skillManifestIdentity),
        mcpCapabilities: runtime?.mcpCapabilities ?? options.mcpCapabilities,
        workflowDefinitionHash: requestInput.locks.workflowDefinitionHash,
        toolRegistry: options.tools,
        memoryStoreIds: context.memoryMounts.map((mount) => mount.storeId),
        bashCapabilities: plannerBashCapabilities,
        ...(requestInput.outerLoop === undefined ? {} : { outerLoopContext: requestInput.outerLoop }),
      });

      const manifestHash = hashHarnessManifest(manifest);
      const skillContents = context.skills.length === 0
        ? undefined
        : await readSkillContents(context.skills);
      const harnessContext = {
        ...context,
        session: {
          runId: context.scope.runId,
          role: "planner" as const,
          task: { kind: "plan" as const },
          ...(context.scope.parentRunId === undefined ? {} : { parentRunId: context.scope.parentRunId }),
          manifest,
          manifestHash,
          ...(runtime?.skillWarnings === undefined || runtime.skillWarnings.length === 0 ? {} : { warnings: runtime.skillWarnings }),
          ...(skillContents === undefined ? {} : { skillContents }),
        },
      };

      let result = await raceAbortSignal(
        runWorkflowHarnessWithSession(harness as never, task as never, harnessContext as never),
        context.abortSignal,
      );
      if (result.kind === "delegate_to_default") {
        if (harness === workflowHarness) {
          throw new Error(
            "planner harness delegated to default, but no default planner adapter is available in compileWorkflow.",
          );
        }
        const defaultManifest = plannerManifest({
          harnessId: harnessIdFor(workflowHarness),
          plannerModelSlotId: resolvedModel.slotId,
          ...(plannerConfig.system === undefined ? {} : { systemPrompt: plannerConfig.system }),
          skills: context.skills.map(skillManifestIdentity),
          mcpCapabilities: runtime?.mcpCapabilities ?? options.mcpCapabilities,
          workflowDefinitionHash: requestInput.locks.workflowDefinitionHash,
          toolRegistry: options.tools,
          memoryStoreIds: context.memoryMounts.map((mount) => mount.storeId),
          bashCapabilities: plannerBashCapabilities,
          ...(requestInput.outerLoop === undefined ? {} : { outerLoopContext: requestInput.outerLoop }),
        });
        const defaultRecorder = runtime === undefined
          ? recorder
          : createHarnessEventRecorder({
              world: runtime.world,
              runId: runtime.runId,
              skipManifestDriftCheck: true,
            });
        const defaultHarnessContext = {
          ...harnessContext,
          recorder: defaultRecorder,
          durability: {
            append: async (event: Parameters<HarnessContext["durability"]["append"]>[0]) => {
              const eventWithWarnings = eventWithSessionWarnings(event, runtime?.skillWarnings);
              if (eventWithWarnings.payload === undefined) {
                throw new TypeError("Little Workflow recorder requires an inline Harness event payload.");
              }
              await defaultRecorder.append({
                type: eventWithWarnings.type,
                appendIdempotencyKey: eventWithWarnings.appendIdempotencyKey,
                ...(eventWithWarnings.occurrenceId === undefined ? {} : { occurrenceId: eventWithWarnings.occurrenceId }),
                payload: eventWithWarnings.payload,
              });
            },
            priorEvents: async (query?: { readonly runId?: string; readonly type?: string }) => {
              const events = await defaultRecorder.priorEvents(query?.runId);
              const queryType = query?.type;
              return queryType === undefined
                ? events as never
                : events.filter((event) => isEventEnvelope(event) && event.type === queryType) as never;
            },
          },
          session: {
            runId: context.scope.runId,
            role: "planner" as const,
            task: { kind: "plan" as const },
            ...(context.scope.parentRunId === undefined ? {} : { parentRunId: context.scope.parentRunId }),
            manifest: defaultManifest,
            manifestHash: hashHarnessManifest(defaultManifest),
            ...(runtime?.skillWarnings === undefined || runtime.skillWarnings.length === 0 ? {} : { warnings: runtime.skillWarnings }),
            ...(skillContents === undefined ? {} : { skillContents }),
          },
        };
        result = await raceAbortSignal(
          runWorkflowHarnessWithSession(workflowHarness as never, task as never, defaultHarnessContext as never),
          context.abortSignal,
        );
      }
      if (result.kind !== "plan") {
        throw new Error(
          `planner harness returned '${result.kind}' for plan task.`,
        );
      }
      return result.lwir;
    },
  };
}

function harnessIdFor(harness: Harness): string {
  const id = isRecord(harness) ? (harness as Record<string, unknown>).harnessId : undefined;
  return typeof id === "string" && id.length > 0 ? id : "customHarness@unknown";
}

function workerHarnessCapability(
  workflow: CompilableWorkflowDefinition,
): CapabilityManifest["workerHarness"] {
  const worker = workflow.worker;
  if (isRecord(worker) && isHarnessLike(worker.harness)) {
    return { harnessId: harnessIdFor(worker.harness) };
  }
  return { harnessId: harnessIdFor(workflowHarness) };
}

function skillFrontmatterHash(
  skill: { readonly name: string; readonly frontmatterHash?: unknown },
): string {
  if (typeof skill.frontmatterHash === "string" && skill.frontmatterHash.length > 0) {
    return skill.frontmatterHash;
  }
  return sha256Digest({ name: skill.name });
}

function skillManifestIdentity(skill: { readonly name: string; readonly frontmatterHash?: unknown }): SkillManifestIdentity {
  const remote = remoteSkillIdentityFromValue(propertyValue(skill, "remote"));
  return {
    name: skill.name,
    frontmatterHash: skillFrontmatterHash(skill),
    ...(remote === undefined ? {} : { remote }),
  };
}

function plannerBashScope(runtime: PlannerHarnessRuntimeContext): Parameters<typeof createBashTool>[0] {
  const ownScratch = runtime.scratchMounts.find((mount) => mount.mountPath === "/mnt/scratch/own/");
  const readableRoots = mergedReadableRoots([
    ...(ownScratch === undefined ? [{ path: runtime.logDir, mode: "rw" as const }] : []),
    ...runtime.memoryMounts
      .filter((mount) => !mount.backingPath.includes("*"))
      .map((mount) => ({ path: mount.backingPath, mode: mount.mode })),
    ...runtime.scratchMounts
      .filter((mount) => !mount.backingPath.includes("*"))
      .map((mount) => ({ path: mount.backingPath, mode: mount.mode })),
    ...runtime.skills
      .map((skill) => stringProperty(skill, "source") ?? stringProperty(skill, "bodyPath"))
      .filter((path): path is string => typeof path === "string" && !path.includes("*"))
      .map((path) => ({ path, mode: "ro" as const })),
  ]);
  const pathAliases = [
    ...runtime.memoryMounts
      .filter((mount) => !mount.backingPath.includes("*"))
      .map((mount) => ({ mountPath: mount.mountPath, backingPath: mount.backingPath })),
    ...runtime.scratchMounts
      .filter((mount) => !mount.backingPath.includes("*"))
      .map((mount) => ({ mountPath: mount.mountPath, backingPath: mount.backingPath })),
    ...runtime.skills
      .map((skill) => {
        const mountPath = stringProperty(skill, "mountPath");
        const backingPath = stringProperty(skill, "source") ?? stringProperty(skill, "bodyPath");
        return { mountPath, backingPath };
      })
      .filter((entry): entry is { mountPath: string; backingPath: string } =>
        typeof entry.mountPath === "string" &&
        typeof entry.backingPath === "string" &&
        !entry.mountPath.includes("*") &&
        !entry.backingPath.includes("*")
      ),
  ];
  return {
    cwd: ownScratch?.mountPath ?? runtime.logDir,
    ...(runtime.world.files === undefined ? {} : { files: runtime.world.files }),
    readableRoots,
    ...(runtime.bashCapabilities === undefined ? {} : { capabilities: runtime.bashCapabilities }),
    ...(pathAliases.length === 0 ? {} : { pathAliases }),
  };
}

function plannerHarnessMounts(
  runtime: PlannerHarnessRuntimeContext,
): NonNullable<Parameters<typeof workflowHarness.run>[1]>["mounts"] {
  return [
    ...runtime.memoryMounts.map((mount) => ({
      mountPath: mount.mountPath,
      backingPath: mount.backingPath,
      mode: mount.mode,
    })),
    ...runtime.scratchMounts.map((mount) => ({
      mountPath: mount.mountPath,
      backingPath: mount.backingPath,
      mode: mount.mode,
    })),
    ...runtime.skills.flatMap((skill) => {
      const mountPath = stringProperty(skill, "mountPath");
      const backingPath = stringProperty(skill, "source") ?? stringProperty(skill, "bodyPath");
      if (
        mountPath === undefined ||
        backingPath === undefined ||
        mountPath.includes("*") ||
        backingPath.includes("*")
      ) {
        return [];
      }
      return [{ mountPath, backingPath, mode: "ro" as const }];
    }),
  ];
}

function mergedReadableRoots(
  roots: ReadonlyArray<{ readonly path: string; readonly mode: "rw" | "ro" }>,
): ReadonlyArray<{ readonly path: string; readonly mode: "rw" | "ro" }> {
  const merged = new Map<string, "rw" | "ro">();
  for (const root of roots) {
    const existing = merged.get(root.path);
    if (existing === "rw" || root.mode === "rw") {
      merged.set(root.path, "rw");
    } else {
      merged.set(root.path, "ro");
    }
  }
  return [...merged.entries()].map(([path, mode]) => ({ path, mode }));
}

function raceAbortSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function abortError(): Error {
  const error = new Error("Planner harness execution aborted.");
  error.name = "AbortError";
  return error;
}

function resolvePlannerModelSlot(value: unknown): ResolvedModelSlot {
  const slot = isModelSlot(value) ? value : createModelSlot(value ?? {});
  const [resolved] = resolveModelSlots([slot]);
  if (resolved === undefined) {
    throw new Error("planner model slot resolution failed.");
  }
  return resolved;
}

function isHarnessLike(value: unknown): value is Harness {
  return isRecord(value) && typeof value.run === "function";
}

function createInMemoryHarnessRecorder(runId: string): HarnessEventRecorder {
  let sequence = 0;
  const events: Array<{
    readonly eventId: string;
    readonly runId: string;
	    readonly sequence: number;
	    readonly type: HarnessEventInput["type"];
	    readonly occurrenceId?: string;
	    readonly appendIdempotencyKey?: string;
	    readonly canonicalRequestDigest?: string;
	    readonly recordedAt: string;
	    readonly payload: Record<string, unknown>;
  }> = [];

  return {
    async append(event) {
      const canonicalRequestDigest = event.appendIdempotencyKey === undefined
        ? undefined
        : canonicalHarnessEventRequestDigest({
            type: event.type,
            runId,
            appendIdempotencyKey: event.appendIdempotencyKey,
            ...(event.occurrenceId === undefined ? {} : { occurrenceId: event.occurrenceId }),
            payload: event.payload,
          });
      if (event.appendIdempotencyKey !== undefined) {
        const existing = events.find(
          (candidate) => candidate.appendIdempotencyKey === event.appendIdempotencyKey,
        );
        if (existing !== undefined) {
          if (existing.canonicalRequestDigest !== canonicalRequestDigest) {
            throw new Error(
              `Append key ${event.appendIdempotencyKey} was reused with different content.`,
            );
          }
          return existing;
        }
      }
      sequence += 1;
      const envelope = {
        eventId: `inmem_${sequence}`,
        runId,
	        sequence,
	        type: event.type,
	        ...(event.occurrenceId === undefined ? {} : { occurrenceId: event.occurrenceId }),
	        ...(event.appendIdempotencyKey === undefined
            ? {}
            : { appendIdempotencyKey: event.appendIdempotencyKey }),
	        ...(canonicalRequestDigest === undefined ? {} : { canonicalRequestDigest }),
	        recordedAt: new Date(0).toISOString(),
	        payload: event.payload,
      };
      events.push(envelope);
      return envelope;
    },
    priorEvents() {
      return events;
    },
  };
}

function eventWithSessionWarnings<TEvent extends {
  readonly type: string;
  readonly payload?: Record<string, unknown>;
}>(
  event: TEvent,
  warnings: readonly Record<string, unknown>[] | undefined,
): TEvent {
  if (
    event.payload === undefined ||
    event.type !== "harness.session.started" ||
    warnings === undefined ||
    warnings.length === 0 ||
    propertyValue(event.payload, "warnings") !== undefined
  ) {
    return event;
  }
  return {
    ...event,
    payload: {
      ...event.payload,
      warnings,
    },
  } as TEvent;
}

function compileOutputMode(workflow: CompilableWorkflowDefinition): CompilerOutputMode {
  const output = workflow.output ?? {
    kind: "object",
    schema: workflow.outputSchema ?? true,
  };
  const normalized = normalizeOutputMode(output);
  return compilerOutputFromNormalized(normalized);
}

function compilerOutputFromNormalized(output: NormalizedOutputMode): CompilerOutputMode {
  const metadata = stripUndefined({
    name: output.name,
    description: output.description,
  });

  switch (output.kind) {
    case "text":
      return { mode: "text", ...metadata };
    case "object":
      return { mode: "object", schema: output.schema, ...metadata };
    case "array":
      return { mode: "array", schema: { type: "array", items: output.element }, ...metadata };
    case "choice":
      return { mode: "choice", values: output.values, ...metadata };
    case "json":
      return output.schema === undefined
        ? { mode: "json", ...metadata }
        : { mode: "json", schema: output.schema, ...metadata };
  }
}

type ModelSlotEntry = {
  readonly lock: ModelSlotLock;
  readonly snapshot: ModelSlotSnapshot;
};

function modelSlotEntries(workflow: CompilableWorkflowDefinition): readonly ModelSlotEntry[] {
  const slots = resolveModelSlots(uniqueModelSlots([...(workflow.models ?? [])].filter(isModelSlot)));
  return slots.map((slot, index) => {
    const role = "model";
    const metadata = safeModelMetadata(slot.metadata);
    const modelIdentity = modelIdentityFor(slot, index);
    const metadataHash = sha256Digest(metadata);
    const modelIdentityHash = sha256Digest(modelIdentity);
    return {
      lock: {
        slotId: slot.slotId,
        role,
        metadataHash,
        modelIdentityHash,
      },
      snapshot: {
        slotId: slot.slotId,
        role,
        metadata,
        modelIdentity,
        metadataHash,
        modelIdentityHash,
      },
    };
  });
}

function uniqueModelSlots(slots: readonly ModelSlot[]): readonly ModelSlot[] {
  const unique: ModelSlot[] = [];
  for (const slot of slots) {
    if (!unique.includes(slot)) {
      unique.push(slot);
    }
  }
  return unique;
}

function globalToolSnapshots(
  workflow: CompilableWorkflowDefinition,
  registry: ToolRegistry | undefined,
): readonly ToolSnapshot[] {
  const names = workflow.globalTools ?? [];
  if (names.length === 0) {
    return [];
  }
  return [...names].sort().map((name) => {
    const tool = registry?.get(name);
    if (tool === undefined) {
      throw new WorkflowMissingToolError(`tool '${name}' is not registered`);
    }
    const description = typeof tool.description === "string" ? tool.description : "";
    const inputSchema = tool.inputSchema;
    const normalizedInputSchema = inputSchema === undefined ? undefined : normalizeSchema(inputSchema);
    if (normalizedInputSchema !== undefined) {
      validateSchemaForRequest(normalizedInputSchema, `$.tools.${name}.inputSchema`);
    }
    const outputSchema = tool.outputSchema;
    const normalizedOutputSchema = outputSchema === undefined ? undefined : normalizeSchema(outputSchema);
    if (normalizedOutputSchema !== undefined) {
      validateSchemaForRequest(normalizedOutputSchema, `$.tools.${name}.outputSchema`);
    }
    const needsApproval = tool.needsApproval;
    const approvalRequired =
      needsApproval !== undefined && needsApproval !== false ? true : undefined;
    return stripUndefined({
      name,
      scope: "global" as ToolScope,
      description,
      inputSchema: normalizedInputSchema,
      outputSchema: normalizedOutputSchema,
      approvalRequired,
      descriptionHash: sha256Digest(description),
      inputSchemaHash:
        normalizedInputSchema === undefined ? undefined : sha256Digest(normalizedInputSchema),
      outputSchemaHash:
        normalizedOutputSchema === undefined ? undefined : sha256Digest(normalizedOutputSchema),
    }) as ToolSnapshot;
  });
}

function allToolSnapshots(
  workflow: CompilableWorkflowDefinition,
  registry: ToolRegistry | undefined,
): readonly ToolSnapshot[] {
  return [...globalToolSnapshots(workflow, registry)].sort(compareToolSnapshots);
}

function compareToolSnapshots(left: ToolSnapshot, right: ToolSnapshot): number {
  const nameOrder = left.name.localeCompare(right.name);
  return nameOrder === 0 ? left.scope.localeCompare(right.scope) : nameOrder;
}

function toolSnapshots(
  tools: Record<string, unknown>,
  scope: ToolScope = "global",
): readonly ToolSnapshot[] {
  return Object.keys(tools)
    .sort()
    .map((name) => {
      const tool = tools[name];
      const descriptionValue = toolPropertyValue(tool, "description");
      const description = typeof descriptionValue === "string"
        ? descriptionValue
        : "";
      const inputSchema = toolPropertyValue(tool, "inputSchema");
      const normalizedInputSchema =
        inputSchema === undefined ? undefined : normalizeSchema(inputSchema);
      if (normalizedInputSchema !== undefined) {
        validateSchemaForRequest(normalizedInputSchema, `$.tools.${name}.inputSchema`);
      }
      const outputSchema = toolPropertyValue(tool, "outputSchema");
      const normalizedOutputSchema =
        outputSchema === undefined ? undefined : normalizeSchema(outputSchema);
      if (normalizedOutputSchema !== undefined) {
        validateSchemaForRequest(normalizedOutputSchema, `$.tools.${name}.outputSchema`);
      }
      return stripUndefined({
        name,
        scope,
        description,
        inputSchema: normalizedInputSchema,
        outputSchema: normalizedOutputSchema,
        approvalRequired: scope === "global" && toolRequiresApproval(tool) ? true : undefined,
        descriptionHash: sha256Digest(description),
        inputSchemaHash:
          normalizedInputSchema === undefined ? undefined : sha256Digest(normalizedInputSchema),
        outputSchemaHash:
          normalizedOutputSchema === undefined ? undefined : sha256Digest(normalizedOutputSchema),
      }) as ToolSnapshot;
    });
}

function toolRequiresApproval(tool: unknown): boolean {
  const value = toolPropertyValue(tool, "needsApproval");
  return value !== undefined && value !== false;
}

function toolPropertyValue(tool: unknown, key: string): unknown {
  if ((typeof tool !== "object" && typeof tool !== "function") || tool === null) {
    return undefined;
  }
  return Object.hasOwn(tool, key) ? (tool as Record<string, unknown>)[key] : undefined;
}

function safeModelMetadata(metadata: ModelSlot["metadata"]): unknown {
  return stripUndefined({
    id: metadata.id,
    description: metadata.description,
  });
}

function modelIdentityFor(slot: ResolvedModelSlot, _index: number): unknown {
  if (slot.providerId === undefined || slot.modelId === undefined) {
    return { slotId: slot.slotId };
  }
  return stripUndefined({
    providerId: slot.providerId,
    modelId: slot.modelId,
  });
}

export function snapshotWorkflowDefinition(
  workflow: CompilableWorkflowDefinition,
  registry: ToolRegistry | undefined,
): unknown {
  return getWorkflowDefinitionSnapshot(workflow, registry);
}

function validateInputAgainstSchema(input: unknown, schema: NormalizedSchemaDescriptor): void {
  if (schema === true) {
    return;
  }
  if (schema === false) {
    throw new WorkflowInputValidationError("Input schema rejects all values.");
  }
  const ajv = getAjv();
  const valid = ajv.validate(schema, input);
  if (valid !== true) {
    const message = typeof ajv.errorsText === "function"
      ? ajv.errorsText(ajv.errors)
      : "Input does not match workflow input schema.";
    throw new WorkflowInputValidationError(message);
  }
}

function validateSchemaForRequest(
  schema: NormalizedSchemaDescriptor,
  path: string,
): void {
  const findings = validateAlphaJsonSchema(schema, path);
  if (findings.length > 0) {
    throw new WorkflowSchemaValidationError(deepFreeze(canonicalClone(findings)));
  }
}

function validateRequestBinding(
  lwir: unknown,
  request: OrchestrationRequest,
  checkInputFields: boolean,
): readonly LwirValidationFinding[] {
  const findings: LwirValidationFinding[] = [];
  if (!isRecord(lwir)) {
    return [
      bindingFinding("binding.invalid", "$", "LWIR document must be an object."),
    ];
  }

  if (!isRecord(lwir.metadata) || lwir.metadata.name !== request.metadata.name) {
    findings.push(
      bindingFinding(
        "binding.workflow_name_mismatch",
        "$.metadata.name",
        "LWIR workflow name must match the orchestration request.",
      ),
    );
  }

  if (
    !isRecord(lwir.input) ||
    sha256Digest(lwir.input.schema) !== request.locks.inputSchemaHash
  ) {
    findings.push(
      bindingFinding(
        "binding.input_schema_mismatch",
        "$.input.schema",
        "LWIR input schema must match the orchestration request input schema.",
      ),
    );
  }

  const expectedOutputSchema = requestedOutputSchema(request.requestedOutput);
  if (
    !isRecord(lwir.output) ||
    sha256Digest(lwir.output.schema) !== sha256Digest(expectedOutputSchema)
  ) {
    findings.push(
      bindingFinding(
        "binding.output_schema_mismatch",
        "$.output.schema",
        "LWIR output schema must match the orchestration request output schema.",
      ),
    );
  }

  if (checkInputFields) findings.push(...validateLwirInputFields(lwir.steps, request.inputSchema));

  const allowedModels = new Set(request.capabilityManifest.modelSlots);
  const allowedWorkflowTools = new Set(
    request.capabilityManifest.toolSelection === "explicit_only"
      ? []
      : request.capabilityManifest.tools
        .filter((tool) => tool.scope === "global")
        .map((tool) => tool.name),
  );
  const allowedSecrets = new Set(request.capabilityManifest.secrets);
  const allowedNetwork = new Set(request.capabilityManifest.network.allow);
  validatePermissionSubset(
    lwir.permissions,
    "models",
    allowedModels,
    "binding.model_disallowed",
    findings,
  );
  validatePermissionSubset(
    lwir.permissions,
    "tools",
    allowedWorkflowTools,
    "binding.tool_disallowed",
    findings,
  );
  validatePermissionSubset(
    lwir.permissions,
    "secrets",
    allowedSecrets,
    "binding.secret_disallowed",
    findings,
  );
  validatePermissionSubset(
    lwir.permissions,
    "network",
    allowedNetwork,
    "binding.network_disallowed",
    findings,
  );
  const boundAgents = new Map(request.capabilityManifest.agents?.map((agent) => [agent.name, agent]));
  validatePermissionSubset(lwir.permissions, "agents", new Set(boundAgents.keys()), "binding.agent_disallowed", findings);
  const modelSlots = agentModelSlots(request.capabilityManifest.models);
  validateBoundStepReferences(lwir.steps, "$.steps", allowedModels, allowedWorkflowTools, findings);
  validateBoundAgentSteps(lwir.steps, "$.steps", lwir.permissions, modelSlots, boundAgents,
    request.capabilityManifest.stepTypes.includes("agent.run"), findings);

  return findings;
}

/** Harness ids of synthesized fixed-plan planners start with this prefix, followed by the plan hash. */
export const FIXED_PLAN_HARNESS_PREFIX = "little-workflow.fixed-plan@";

/** True for the planner `fixedPlanPlanner` builds. Data-based, so it holds across module copies. */
export function isFixedPlanPlanner(planner: unknown): boolean {
  if (!isRecord(planner) || !isRecord(planner.harness)) return false;
  const harnessId = planner.harness.harnessId;
  return typeof harnessId === "string" && harnessId.startsWith(FIXED_PLAN_HARNESS_PREFIX);
}

/**
 * Complete a hand-written plan (`defineWorkflow({ plan: { steps } })`) into the LWIR document a
 * planner would draft. The name, input schema and output schema come from the workflow definition,
 * so they are written once and always satisfy the request binding; the permissions list exactly
 * the tools and model slots the steps reference.
 */
export function fixedPlanLwir(
  workflow: Pick<CompilableWorkflowDefinition, "id" | "description" | "inputSchema" | "output" | "outputSchema" | "agents" | "models">,
  steps: readonly LwirStep[],
): LwirWorkflow {
  const inputSchema = workflow.inputSchema === undefined ? true : normalizeSchema(workflow.inputSchema);
  const outputSchema = requestedOutputSchema(compileOutputMode(workflow as CompilableWorkflowDefinition));
  const tools = new Set<string>();
  const models = new Set<string>();
  const agents = new Set<string>();
  collectFixedPlanCapabilities(steps, tools, models, agents,
    new Map(workflow.agents?.map((agent) => [agent.name, agent])),
    resolveModelSlots(workflow.models ?? []));
  return {
    apiVersion: "littleworkflow.dev/v0.1",
    kind: "Workflow",
    metadata: stripUndefined({ name: workflow.id, description: workflow.description }),
    input: { schema: inputSchema },
    output: { schema: outputSchema },
    permissions: {
      models: [...models].sort(), tools: [...tools].sort(), secrets: [], network: [],
      ...(agents.size === 0 ? {} : { agents: [...agents].sort() }),
    },
    steps,
  };
}

/**
 * Collect the tools and model slots a fixed plan's steps reference. Only the step structure is
 * walked (each step's own `with.tool`, `with.model` and fixer model, then a parallel body's
 * `steps`); argument values are data, even when they look like steps.
 */
function collectFixedPlanCapabilities(
  steps: unknown,
  tools: Set<string>,
  models: Set<string>,
  agents: Set<string>,
  definitions: ReadonlyMap<string, NamedAgent>,
  slots: Parameters<typeof agentModelSlot>[1],
): void {
  if (!Array.isArray(steps)) return;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    const config = isRecord(step.with) ? step.with : {};
    if (step.uses === "tool.call" && typeof config.tool === "string") tools.add(config.tool);
    if (step.uses === "ai.generate" && typeof config.model === "string") models.add(config.model);
    if (step.uses === "agent.run") {
      const reference = config.agent;
      if (typeof reference === "string") agents.add(reference);
      const spec = typeof reference === "string" ? definitions.get(reference) : reference;
      const agent = isRecord(spec) ? spec : {};
      const slot = typeof config.model === "string" ? config.model
        : agentModelSlot(typeof agent.model === "string" ? agent.model : undefined, slots)?.slotId;
      if (slot !== undefined) models.add(slot);
      for (const tool of Array.isArray(agent.tools) ? agent.tools : []) {
        if (typeof tool === "string") tools.add(tool);
      }
    }
    const onFailure = isRecord(step.onFailure) ? step.onFailure : {};
    if (isRecord(onFailure.fixer) && typeof onFailure.fixer.model === "string") models.add(onFailure.fixer.model);
    collectFixedPlanCapabilities(step.steps, tools, models, agents, definitions, slots);
  }
}

export function requestedOutputSchema(output: CompilerOutputMode): NormalizedSchemaDescriptor {
  switch (output.mode) {
    case "text":
      return { type: "string" };
    case "object":
      return output.schema;
    case "array":
      return output.schema;
    case "choice":
      return { type: "string", enum: [...output.values] };
    case "json":
      return output.schema ?? true;
  }
}

function validatePermissionSubset(
  permissions: unknown,
  key: "models" | "tools" | "agents" | "secrets" | "network",
  allowedValues: ReadonlySet<string>,
  code: string,
  findings: LwirValidationFinding[],
): void {
  if (!isRecord(permissions) || !Array.isArray(permissions[key])) {
    return;
  }
  const values = permissions[key];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (typeof value === "string" && !allowedValues.has(value)) {
      findings.push(
        bindingFinding(
          code,
          `$.permissions.${key}[${index}]`,
          `${key.slice(0, -1)} '${value}' is not available in the orchestration request.`,
        ),
      );
    }
  }
}

function validateBoundStepReferences(
  steps: unknown,
  path: string,
  allowedModels: ReadonlySet<string>,
  allowedWorkflowTools: ReadonlySet<string>,
  findings: LwirValidationFinding[],
): void {
  if (!Array.isArray(steps)) {
    return;
  }
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (!isRecord(step)) {
      continue;
    }
    const stepPath = `${path}[${index}]`;
    if (
      step.uses === "ai.generate" &&
      isRecord(step.with) &&
      typeof step.with.model === "string" &&
      !allowedModels.has(step.with.model)
    ) {
      findings.push(
        bindingFinding(
          "binding.model_disallowed",
          `${stepPath}.with.model`,
          `Model '${step.with.model}' is not available in the orchestration request.`,
        ),
      );
    }
    if (
      step.uses === "tool.call" &&
      isRecord(step.with) &&
      typeof step.with.tool === "string" &&
      !allowedWorkflowTools.has(step.with.tool)
    ) {
      findings.push(
        bindingFinding(
          "binding.tool_disallowed",
          `${stepPath}.with.tool`,
          `Tool '${step.with.tool}' is not available in the orchestration request.`,
        ),
      );
    }
    validateBoundStepReferences(step.steps, `${stepPath}.steps`, allowedModels, allowedWorkflowTools, findings);
  }
}

function validateBoundAgentSteps(
  steps: unknown,
  path: string,
  permissions: unknown,
  slots: Parameters<typeof agentModelSlot>[1],
  definitions: ReadonlyMap<string, NamedAgent>,
  canRunAgents: boolean,
  findings: LwirValidationFinding[],
): void {
  if (!Array.isArray(steps)) return;
  const permissionsShape = isRecord(permissions) ? permissions : {};
  const allowedModels = Array.isArray(permissionsShape.models) ? permissionsShape.models : [];
  const allowedTools = Array.isArray(permissionsShape.tools) ? permissionsShape.tools : [];
  steps.forEach((step: LwirStep, index) => {
    const stepPath = `${path}[${index}]`;
    if (step.uses === "agent.run") {
      if (!canRunAgents) {
        findings.push(bindingFinding("binding.agent_runner_unavailable", `${stepPath}.uses`,
          "agent.run requires a bound worker.agentRunner."));
        return;
      }
      const reference = step.with?.agent;
      const spec = typeof reference === "string" ? definitions.get(reference) : reference as AgentSpec;
      if (spec === undefined) return; // The permissions binding reports missing names.
      const slot = step.with?.model ?? agentModelSlot(spec.model, slots)?.slotId;
      if (typeof slot !== "string" || !allowedModels.includes(slot)) {
        findings.push(bindingFinding("binding.model_disallowed", `${stepPath}.with.model`,
          "The agent's effective model must resolve to an installed slot in permissions.models."));
      }
      for (const tool of spec.tools ?? []) {
        if (!allowedTools.includes(tool)) {
          findings.push(bindingFinding("binding.tool_disallowed", `${stepPath}.with.agent`,
            `Agent tool '${tool}' is not in permissions.tools.`));
        }
      }
    }
    if (step.steps !== undefined) validateBoundAgentSteps(step.steps, `${stepPath}.steps`,
      permissions, slots, definitions, canRunAgents, findings);
  });
}

function bindingFinding(code: string, path: string, message: string): LwirValidationFinding {
  return { severity: "error", code, path, message };
}


function maxWorkflowRevisionsFor(options: OrchestrationRequestOptions): number {
  const value = options.maxWorkflowRevisions ?? options.controls?.maxWorkflowRevisions;
  return Number.isInteger(value) && value !== undefined && value > 0
    ? value
    : DEFAULT_MAX_WORKFLOW_REVISIONS;
}

function requestIdFor(requestHash: string): string {
  const hashHex = requestHash.startsWith("sha256:")
    ? requestHash.slice("sha256:".length)
    : sha256Digest(requestHash).slice("sha256:".length);
  return `orq_${hashHex.slice(0, 16)}`;
}

function snapshotRevisionValue(
  value: unknown,
  findings: readonly LwirValidationFinding[],
): unknown {
  try {
    return deepFreeze(canonicalClone(value));
  } catch (error) {
    const nonHashableFinding = findings.find((finding) => finding.code === "lwir.non_hashable");
    if (nonHashableFinding === undefined) {
      throw error;
    }
    return deepFreeze(canonicalClone(stripUndefined({
      kind: "NonHashablePlannerOutput",
      valueType: typeof value,
      constructorName: constructorNameFor(value),
      finding: nonHashableFinding,
    })));
  }
}

function canonicalClone<T>(value: T): T {
  return JSON.parse(canonicalJson(value)) as T;
}

function constructorNameFor(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const prototype = Object.getPrototypeOf(value) as { readonly constructor?: unknown } | null;
  const constructor = prototype?.constructor;
  return typeof constructor === "function" && typeof constructor.name === "string"
    ? constructor.name
    : undefined;
}

function isModelSlot(value: unknown): value is ModelSlot {
  return isRecord(value) && "aiSdkModel" in value && "metadata" in value;
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as T;
  }

  if (isRecord(value)) {
    const result: JsonRecord = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) {
        result[key] = stripUndefined(item);
      }
    }
    return result as T;
  }

  return value;
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
    return Object.freeze(value) as T;
  }

  if (isRecord(value)) {
    for (const item of Object.values(value)) {
      deepFreeze(item);
    }
    return Object.freeze(value) as T;
  }

  return value;
}

function stringProperty(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const candidate = value[key];
  return typeof candidate === "string" ? candidate : undefined;
}

function propertyValue(value: unknown, key: string): unknown {
  if (!isRecord(value)) {
    return undefined;
  }
  return Object.hasOwn(value, key) ? value[key] : undefined;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEventEnvelope(value: unknown): value is EventEnvelope {
  return isRecord(value) && typeof value.type === "string" && isRecord(value.payload);
}
