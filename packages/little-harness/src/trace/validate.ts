import { z } from "zod";
import { reasoningLevels } from "../reasoning.js";
import { HARNESS_EVENT_TYPES, HARNESS_SIDE_CHANNEL_EVENT_TYPES } from "../events/names.js";
import type { HarnessEvent } from "../types.js";

const TRACE_EVENT_TYPES = [
  ...HARNESS_EVENT_TYPES,
  ...HARNESS_SIDE_CHANNEL_EVENT_TYPES,
  "harness.execute_step.started",
  "harness.execute_step.succeeded",
] as const;

export type HarnessTraceEventType = (typeof TRACE_EVENT_TYPES)[number];

const traceEventSchema = z.object({
  schemaVersion: z.literal("lh.trace.v2"),
  eventId: z.string().min(1),
  sequence: z.number().int().positive(),
  type: z.enum(TRACE_EVENT_TYPES),
  sessionId: z.string().min(1),
  occurrenceId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
  stepId: z.string().min(1).optional(),
  parentEventId: z.string().min(1).optional(),
  timestamp: z.string().datetime({ offset: true }),
  metadata: z.record(z.string(), z.unknown()).default({}),
});

const traceContentRefSchema = z
  .object({
    captured: z.boolean(),
    preview: z.string().optional(),
    truncated: z.boolean().optional(),
    previewTruncated: z.boolean().optional(),
    contentRef: z.string().refine((value) => value.startsWith("/artifacts/trace/") || value.startsWith("/.little-harness/trace/")).optional(),
    bytes: z.number().int().nonnegative().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    mediaType: z.string().min(1).optional(),
    redacted: z.boolean().optional(),
    redactionReason: z.string().min(1).optional(),
    unavailableReason: z.literal("storage_limit").optional(),
    storageLimitBytes: z.number().int().nonnegative().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.unavailableReason === "storage_limit" && (value.captured || value.contentRef !== undefined || value.truncated !== true || value.storageLimitBytes === undefined || value.bytes === undefined || value.bytes <= value.storageLimitBytes)) {
      ctx.addIssue({ code: "custom", message: "Unavailable trace content must describe an over-limit value without a contentRef." });
    }
    if (value.storageLimitBytes !== undefined && value.unavailableReason !== "storage_limit") {
      ctx.addIssue({ code: "custom", message: "storageLimitBytes requires unavailableReason storage_limit." });
    }
  });

const traceFileDiffSchema = z.discriminatedUnion("available", [
  z
    .object({
      available: z.literal(true),
      format: z.literal("unified"),
      preview: z.string().optional(),
      truncated: z.boolean(),
      contentRef: z.string().refine((value) => value.startsWith("/artifacts/trace/") || value.startsWith("/.little-harness/trace/")).optional(),
      bytes: z.number().int().nonnegative().optional(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    })
    .passthrough(),
  z
    .object({
      available: z.literal(false),
      reason: z.enum(["disabled", "non_text", "too_large", "redacted", "content_unavailable", "harness_file", "storage_limit"]),
    })
    .passthrough(),
]);

const traceErrorEnvelopeSchema = z
  .object({
    name: z.string().min(1),
    message: z.string().min(1),
    stack: z.string().optional(),
    cause: z
      .union([
        z.record(z.string(), z.unknown()),
        z.string(),
        z.number(),
        z.boolean(),
        z.null(),
      ])
      .optional(),
  })
  .passthrough();

const stringRecordSchema = z.record(z.string(), z.unknown());
const errorValueSchema = z.union([traceErrorEnvelopeSchema, z.string()]);
const managedRootSchema = z.enum(["session", "artifacts", "persistent", "agents"]);
type ManagedRoot = z.infer<typeof managedRootSchema>;
const managedRootHarnessDirs = {
  session: "/session",
  artifacts: "/artifacts",
  persistent: "/persistent",
  agents: "/.agents",
} as const satisfies Record<ManagedRoot, string>;
const modelSchema = z
  .object({
    provider: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
  })
  .passthrough();
const toolDescriptionSchema = z
  .object({
    toolName: z.string().min(1),
    descriptionHash: z.string().min(1).optional(),
    schemaHash: z.string().min(1).optional(),
  })
  .passthrough();
const fileEntrySchema = z
  .object({
    path: z.string().min(1),
    kind: z.enum(["file", "directory"]),
    bytes: z.number().int().nonnegative().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    mediaType: z.string().min(1).optional(),
  })
  .strict();
const artifactRefSchema = z
  .object({
    id: z.string().min(1),
    path: z.string().min(1),
    bytes: z.number().int().nonnegative().optional(),
    mediaType: z.string().min(1).optional(),
    sha256: z.string().min(1).optional(),
    metadata: stringRecordSchema.optional(),
  })
  .passthrough();
const spooledToolOutputSchema = z
  .object({
    path: z.string().startsWith("/artifacts/"),
    bytes: z.number().int().nonnegative().optional(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
    mediaType: z.string().min(1).optional(),
  })
  .passthrough();

const sessionMetadataSchema = stringRecordSchema;
const modelRequestedMetadataSchema = z
  .object({
    stepNumber: z.number().int().positive(),
    model: modelSchema,
    request: z
      .object({
        promptHash: z.string().min(1),
        system: traceContentRefSchema,
        messages: z.array(
          z
            .object({
              role: z.string().min(1),
              content: traceContentRefSchema,
            })
            .passthrough(),
        ),
        tools: z.array(toolDescriptionSchema),
      })
      .passthrough(),
  })
  .passthrough();
const modelRespondedMetadataSchema = z
  .object({
    stepNumber: z.number().int().positive(),
    model: modelSchema,
    text: traceContentRefSchema,
    finishReason: z.string().min(1).optional(),
    rawFinishReason: z.string().min(1).optional(),
    usage: z.unknown().optional(),
    providerMetadata: z.unknown().optional(),
    warnings: z.array(z.unknown()).optional(),
  })
  .passthrough();
const protectedModelRequestedMetadataSchema = z.strictObject({
  contentProtected: z.literal(true),
  stepNumber: z.number().int().positive(),
  model: modelSchema,
});
const tokenCount = z.number().int().nonnegative().optional();
const protectedModelRespondedMetadataSchema = protectedModelRequestedMetadataSchema.extend({
  finishReason: z.string().min(1).optional(),
  usage: z.strictObject({
    inputTokens: tokenCount,
    outputTokens: tokenCount,
    inputTokenDetails: z.strictObject({ noCacheTokens: tokenCount, cacheReadTokens: tokenCount, cacheWriteTokens: tokenCount }),
    outputTokenDetails: z.strictObject({ reasoningTokens: tokenCount }),
  }),
});
const modelFailedMetadataSchema = z
  .object({
    stepNumber: z.number().int().positive(),
    model: modelSchema,
    durationMs: z.number().nonnegative(),
    error: traceErrorEnvelopeSchema,
    redacted: z.boolean().optional(),
  })
  .passthrough();
const toolBaseMetadataSchema = z
  .object({
    toolName: z.string().min(1),
    toolCallId: z.string().min(1),
    caller: z.enum(["model", "code", "runtime", "host", "workflow"]),
    effect: z.enum(["read", "write", "unknown"]).optional(),
    stubbed: z.literal(true).optional(),
    stubReason: z.string().optional(),
    input: traceContentRefSchema.optional(),
    output: traceContentRefSchema.optional(),
    contentRef: z.string().refine((value) => value.startsWith("/artifacts/trace/") || value.startsWith("/.little-harness/trace/")).optional(),
    spooled: spooledToolOutputSchema.optional(),
    command: z.string().optional(),
    exitCode: z.number().int().optional(),
    durationMs: z.number().nonnegative().optional(),
    error: errorValueSchema.optional(),
  })
  .passthrough();
const toolStartedMetadataSchema = toolBaseMetadataSchema;
const toolSucceededMetadataSchema = toolBaseMetadataSchema;
const toolFailedMetadataSchema = toolBaseMetadataSchema
  .extend({
    error: traceErrorEnvelopeSchema,
  })
  .passthrough();
const runtimeStartedMetadataSchema = z
  .object({
    command: z.string().min(1),
    toolCallId: z.string().min(1).optional(),
    executionId: z.string().min(1).optional(),
  })
  .passthrough();
const runtimeFinishedMetadataSchema = z
  .object({
    command: z.string().min(1),
    toolCallId: z.string().min(1).optional(),
    executionId: z.string().min(1).optional(),
    exitCode: z.number().int(),
    durationMs: z.number().nonnegative(),
    stdout: traceContentRefSchema,
    stderr: traceContentRefSchema,
    error: errorValueSchema.optional(),
  })
  .passthrough();
const runtimeErrorMetadataSchema = z
  .object({
    error: errorValueSchema,
  })
  .passthrough();
// Classification reasons are recorded as the classifier produced them, so a reader can meter
// escalation without re-deriving anything; only `kind` is required of each.
const classificationReasonSchema = z
  .object({
    kind: z.string().min(1),
  })
  .passthrough();
const runtimeCommandDeniedMetadataSchema = z
  .object({
    command: z.string().min(1),
    toolCallId: z.string().min(1).optional(),
    executionId: z.string().min(1).optional(),
    reasons: z.array(classificationReasonSchema),
  })
  .passthrough();
const runtimeTierMetadataSchema = z
  .object({
    from: z.string().min(1),
    to: z.string().min(1),
    trigger: z.enum(["classification", "emulation-gap"]),
    command: z.string().min(1),
    toolCallId: z.string().min(1).optional(),
    executionId: z.string().min(1).optional(),
    decision: z.enum(["run", "escalate", "deny"]).optional(),
    reasons: z.array(classificationReasonSchema).optional(),
    gap: z
      .object({
        kind: z.literal("emulation-gap"),
        signal: z.string().min(1),
        command: z.string().min(1),
        option: z.string().min(1).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
const runtimeTierUnavailableMetadataSchema = runtimeTierMetadataSchema.extend({
  detail: z.string().min(1),
});
// One per turn with a shell sandbox: the tier it reached, the commands per tier and the
// sandbox's own account of the infrastructure it used (see `HarnessRuntimeUsage`).
const runtimeUsageMetadataSchema = z
  .object({
    tier: z.enum(["tier-0", "next-tier"]),
    commands: z.object({
      tier0: z.number().int().nonnegative(),
      nextTier: z.number().int().nonnegative(),
      denied: z.number().int().nonnegative(),
    }),
    escalations: z.number().int().nonnegative(),
    sandbox: z
      .object({
        provider: z.string().min(1),
        instanceType: z.string().min(1).optional(),
        vcpu: z.number().nonnegative().optional(),
        memoryGiB: z.number().nonnegative().optional(),
        diskGB: z.number().nonnegative().optional(),
        activeMs: z.number().nonnegative(),
        awakeMs: z.number().nonnegative().optional(),
        costUsd: z.number().nonnegative().optional(),
      })
      .passthrough(),
  })
  .passthrough();
const fileBinaryMetadataSchema = z
  .object({
    bytes: z.number().int().nonnegative(),
    sha256: z.string().min(1),
  })
  .passthrough();
// File events may come from custom workspace mounts (root = mount label, path = /<root>/…),
// not only the four managed roots — pathBelongsToRoot handles both conventions.
const fileRootSchema = z.string().min(1);
const fileMutationObjectSchema = z
  .object({
    path: z.string().startsWith("/"),
    root: fileRootSchema,
    bytes: z.number().int().nonnegative().optional(),
    mediaType: z.string().min(1).optional(),
    sha256: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    before: fileBinaryMetadataSchema.optional(),
    after: fileBinaryMetadataSchema,
    diff: traceFileDiffSchema,
  })
  .passthrough();
const fileMutationMetadataSchema = fileMutationObjectSchema.refine(
  (metadata) => pathBelongsToRoot(metadata.path, metadata.root),
  { message: "file path must belong to root" },
);
const fileUpdatedMetadataSchema = fileMutationObjectSchema
  .extend({
    before: fileBinaryMetadataSchema,
  })
  .refine((metadata) => pathBelongsToRoot(metadata.path, metadata.root), {
    message: "file path must belong to root",
  });
const fileDeletedMetadataSchema = z
  .object({
    path: z.string().startsWith("/"),
    root: fileRootSchema,
    source: z.string().min(1).optional(),
    before: fileBinaryMetadataSchema,
    diff: traceFileDiffSchema,
  })
  .passthrough()
  .refine((metadata) => pathBelongsToRoot(metadata.path, metadata.root), {
    message: "file path must belong to root",
  });
const fileStagedMetadataSchema = z
  .object({
    path: z.string().startsWith("/"),
    root: managedRootSchema,
    source: z.string().min(1),
    after: fileBinaryMetadataSchema,
  })
  .passthrough()
  .refine((metadata) => pathBelongsToRoot(metadata.path, metadata.root), {
    message: "file path must belong to root",
  });
const filePathMetadataSchema = z
  .object({
    path: z.string().startsWith("/"),
  })
  .passthrough();
const artifactCreatedMetadataSchema = z
  .object({
    path: z.string().startsWith("/artifacts/"),
    artifact: artifactRefSchema,
  })
  .passthrough();
const filesystemMountedMetadataSchema = z
  .object({
    root: managedRootSchema,
    harnessDir: z.string().startsWith("/"),
    source: z.enum(["session", "skill", "persistent_dir", "runtime"]),
    writable: z.boolean(),
    commit: z.enum(["after-turn", "manual", "read-only"]).optional(),
    fileCount: z.number().int().nonnegative(),
    files: z.array(fileEntrySchema),
  })
  .passthrough()
  .refine((metadata) => metadata.harnessDir === managedRootHarnessDirs[metadata.root], {
    message: "harness.filesystem.mounted harnessDir must match root",
  })
  .refine(
    (metadata) =>
      metadata.files.every((entry) => pathBelongsToRoot(entry.path, metadata.root)),
    { message: "harness.filesystem.mounted files must belong to root" },
  );
const persistentDirMetadataSchema = z
  .object({
    harnessDir: z.string().startsWith("/persistent"),
    commit: z.enum(["after-turn", "manual", "read-only"]),
  })
  .passthrough();
const persistentDirChangeCountsSchema = z
  .object({
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    deleted: z.number().int().nonnegative(),
  })
  .strict();
const persistentDirChangesSchema = z
  .object({
    created: z.array(fileEntrySchema),
    updated: z.array(fileEntrySchema),
    deleted: z.array(fileEntrySchema),
  })
  .strict();
const persistentDirLoadedMetadataSchema = persistentDirMetadataSchema
  .extend({
    durationMs: z.number().nonnegative(),
    fileCount: z.number().int().nonnegative(),
    files: z.array(fileEntrySchema),
    /** Set when `canWrite` made the dir read-only for this turn. */
    readOnly: z.literal(true).optional(),
  })
  .passthrough();
const persistentDirCommitMetadataSchema = persistentDirMetadataSchema
  .extend({
    changeCounts: persistentDirChangeCountsSchema,
    changes: persistentDirChangesSchema,
  })
  .passthrough();
const persistentDirCommitCompletedMetadataSchema = persistentDirCommitMetadataSchema
  .extend({
    durationMs: z.number().nonnegative(),
  })
  .passthrough();
const persistentDirFailedMetadataSchema = persistentDirCommitCompletedMetadataSchema
  .extend({
    error: traceErrorEnvelopeSchema,
  })
  .passthrough();
// `outcome.reported` is a side-channel observation, so only the fields a reader must be able
// to trust are required: the verdict and where it came from. Join keys are OPTIONAL because
// an unresolvable one is omitted rather than written as a placeholder.
const outcomeReportedMetadataSchema = z
  .object({
    status: z.enum(["success", "failure", "partial"]),
    source: z.string().min(1),
    retracted: z.boolean().optional(),
    score: z.number().optional(),
    detail: z.string().optional(),
    reporter: z.string().min(1).optional(),
    reportKey: z.string().min(1).optional(),
    stepPath: z.string().min(1).optional(),
    promptHash: z.string().min(1).optional(),
  })
  .passthrough();

const codeRunMetadata = z.object({
  bundleHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  durationMs: z.number().int().nonnegative(),
});
const codeRunMetadataSchema = z.discriminatedUnion("outcome", [
  codeRunMetadata.extend({ outcome: z.literal("ok") }).strict(),
  codeRunMetadata.extend({
    outcome: z.literal("fallback"),
    reason: z.enum([
      "authorization_lost", "cpu_limit", "deadline_exceeded", "execution_failed", "invalid_input",
      "invalid_output", "memory_limit", "resource_limit", "result_too_large", "runner_unavailable", "tool_denied",
    ]),
  }).strict(),
]);

const subAgentDigest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const subAgentCount = z.number().int().nonnegative();
const subAgentMetadataSchema = z.strictObject({
  runId: z.string().min(1), kind: z.enum(["run", "generate"]), agent: z.string().min(1).nullable(),
  specHash: subAgentDigest,
  callSite: z.strictObject({
    door: z.enum(["developer", "code_tool", "code_flow", "workflow_step", "agent_tool"]),
    call: z.string().regex(/^c\d+(?:\/i\d+\/c\d+)*$/u),
    code: z.strictObject({
      file: z.string().min(1), export: z.string().min(1), versionId: z.string().min(1),
      bundleHash: subAgentDigest, executionHash: subAgentDigest,
    }).optional(),
  }),
  label: z.string().optional(), phase: z.string().optional(),
  modelId: z.string().min(1), modelFrom: z.enum(["call", "agent", "inherit", "role"]),
  modelRole: z.string().min(1).optional(), modelSelectedBy: z.enum(["call", "agent"]).optional(),
  effort: z.union([z.enum(reasoningLevels), z.strictObject({ custom: z.string().regex(/^[A-Za-z0-9-]{1,24}$/u) })]),
  effortFrom: z.enum(["call", "agent", "default"]),
  toolsGranted: z.array(z.string().min(1)), toolsUsed: z.array(z.string().min(1)),
  outputMode: z.enum(["text", "object", "array", "json", "choice"]),
  outputSchemaHash: subAgentDigest.nullable(), repairAttempts: z.literal(0),
  usage: z.strictObject({
    inputTokens: subAgentCount, outputTokens: subAgentCount, modelCalls: subAgentCount, toolCalls: subAgentCount,
    costUsd: z.number().nonnegative().nullable(), durationMs: z.number().nonnegative(),
  }),
  status: z.enum(["ok", "stopped", "error"]),
  reason: z.enum(["budget", "cancelled", "watcher", "invalid_output", "refused", "not_allowed", "unavailable"]).optional(),
  instructions: traceContentRefSchema, result: traceContentRefSchema.optional(),
}).refine(meta => {
  const roleFields = meta.modelRole !== undefined && meta.modelSelectedBy !== undefined;
  if (meta.modelFrom === "role" ? !roleFields : meta.modelRole !== undefined || meta.modelSelectedBy !== undefined) return false;
  if ((meta.kind === "generate") !== (meta.agent === null)) return false;
  if ([meta.toolsGranted, meta.toolsUsed].some(names =>
    names.some((name, index) => index > 0 && names[index - 1]! >= name))) return false;
  if (meta.toolsUsed.some(name => !meta.toolsGranted.includes(name))) return false;
  if (meta.outputMode === "text" && meta.outputSchemaHash !== null) return false;
  if (["array", "object", "choice"].includes(meta.outputMode) && meta.outputSchemaHash === null) return false;
  if (meta.status === "ok") return meta.reason === undefined;
  if (meta.result !== undefined || meta.reason === undefined) return false;
  return ["budget", "cancelled", "watcher"].includes(meta.reason) === (meta.status === "stopped");
}, "Invalid sub-agent terminal metadata.");

export function validateTraceEvent(event: unknown): HarnessEvent<HarnessTraceEventType> {
  const parsed = traceEventSchema.parse(event);
  const metadata = metadataSchemaFor(parsed.type).parse(parsed.metadata);
  if (parsed.type === "harness.sub_agent.completed" && ((metadata as { runId: string }).runId !== parsed.occurrenceId || !parsed.parentEventId)) {
    throw new Error("A sub-agent terminal event requires its occurrence and parent event IDs.");
  }
  return { ...parsed, metadata } as HarnessEvent<HarnessTraceEventType>;
}

function metadataSchemaFor(type: HarnessTraceEventType): z.ZodTypeAny {
  switch (type) {
    case "harness.context.learned_limit":
      return z.object({ sessionId: z.string(), modelId: z.string(), providerId: z.string(), tokens: z.number().int().positive() });
    case "harness.context.input_usage":
      return z.object({ requestHash: z.string(), requestBytes: z.number().int().positive(), inputTokens: z.number().int().positive() }).passthrough();
    case "harness.context.attempt":
    case "harness.context.checkpoint":
      return z.object({ attemptId: z.string() }).passthrough();
    case "harness.snapshot.code_run":
      return codeRunMetadataSchema;
    case "harness.snapshot.catalog_presented":
    case "harness.snapshot.file_opened":
    case "harness.snapshot.tool_effect":
    case "harness.snapshot.hook":
    case "harness.snapshot.warning":
      return z.object({ executionHash: z.string().regex(/^sha256:[a-f0-9]{64}$/) }).passthrough();
    case "harness.sub_agent.completed":
      return subAgentMetadataSchema;
    case "harness.code_flow.step":
      return z.object({
        executionHash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        bundleHash: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        step: z.number().int().positive(),
        durationMs: z.number().nonnegative(),
        outcome: z.enum(["ok", "fallback"]),
        reason: z.string().optional(),
        path: z.enum(["default_flow", "fail_closed"]).optional(),
      }).strict();
    case "harness.session.started":
    case "harness.session.completed":
    case "harness.session.failed":
      return sessionMetadataSchema;
    case "harness.turn.continued":
      return z.object({
        step: z.number().int().positive(),
        continuation: z.number().int().positive(),
        reusedCalls: z.number().int().nonnegative(),
        repeatedCalls: z.number().int().nonnegative(),
        unknownCalls: z.number().int().nonnegative(),
      }).strict();
    case "harness.model.called":
      return modelRequestedMetadataSchema.or(protectedModelRequestedMetadataSchema);
    case "harness.model.responded":
      return modelRespondedMetadataSchema.or(protectedModelRespondedMetadataSchema);
    case "harness.model.failed":
      return modelFailedMetadataSchema;
    case "harness.progress_check.completed":
      return z.object({
        lookedAtStep: z.number().int().positive(),
        appliedAtStep: z.number().int().positive().nullable(),
        trigger: z.enum(["schedule", "repeat"]),
        status: z.enum(["answered", "failed", "cancelled", "skipped"]),
        decision: z.enum(["continue", "steer", "stop"]),
        reason: z.string().optional(),
        note: z.string().optional(),
        model: z.string().nullable(),
        usage: z.object({
          inputTokens: z.number().int().nonnegative(),
          outputTokens: z.number().int().nonnegative(),
          inputTokenDetails: z.object({
            noCacheTokens: z.number().int().nonnegative(),
            cacheReadTokens: z.number().int().nonnegative(),
            cacheWriteTokens: z.number().int().nonnegative(),
          }).strict().optional(),
          outputTokenDetails: z.object({ reasoningTokens: z.number().int().nonnegative() }).strict().optional(),
          modelCalls: z.number().int().nonnegative(),
          toolCalls: z.number().int().nonnegative(),
        }).strict(),
        costUsd: z.number().nonnegative().nullable(),
        durationMs: z.number().nonnegative(),
      }).strict();
    case "harness.tool_call.started":
      return toolStartedMetadataSchema;
    case "harness.tool_call.succeeded":
      return toolSucceededMetadataSchema;
    case "harness.tool_call.failed":
      return toolFailedMetadataSchema;
    case "harness.params.refresh":
      return z.discriminatedUnion("outcome", [
        z.object({ outcome: z.literal("refreshed"), source: z.enum(["page", "route"]) }).strict(),
        z.object({ outcome: z.literal("unavailable") }).strict(),
      ]);
    case "harness.mcp.connect_requested":
      return z.object({ server: z.string().min(1), title: z.string().min(1), host: z.string().min(1) }).strict();
    case "harness.mcp.server_unavailable":
      return z.object({ server: z.string().min(1), reason: z.string().min(1) }).strict();
    case "harness.execute_step.started":
    case "harness.execute_step.succeeded":
      return stringRecordSchema;
    case "outcome.reported":
      return outcomeReportedMetadataSchema;
    case "harness.runtime.command.started":
      return runtimeStartedMetadataSchema;
    case "harness.runtime.command.succeeded":
    case "harness.runtime.command.failed":
      return runtimeFinishedMetadataSchema;
    case "harness.runtime.command.denied":
      return runtimeCommandDeniedMetadataSchema;
    case "harness.runtime.tier.escalated":
      return runtimeTierMetadataSchema;
    case "harness.runtime.tier.unavailable":
      return runtimeTierUnavailableMetadataSchema;
    case "harness.runtime.usage":
      return runtimeUsageMetadataSchema;
    case "harness.runtime.error":
    // Turn teardown reports the same envelope shape as any other runtime error.
    case "harness.runtime.dispose.failed":
      return runtimeErrorMetadataSchema;
    case "harness.file.created":
      return fileMutationMetadataSchema;
    case "harness.file.updated":
      return fileUpdatedMetadataSchema;
    case "harness.file.deleted":
      return fileDeletedMetadataSchema;
    case "harness.file.written_by_tool":
      return fileUpdatedMetadataSchema.or(fileMutationMetadataSchema);
    case "harness.file.staged_from_message":
    case "harness.file.staged_from_host":
      return fileStagedMetadataSchema;
    case "harness.artifact.created":
      return artifactCreatedMetadataSchema;
    case "harness.filesystem.mounted":
      return filesystemMountedMetadataSchema;
    case "harness.memory.turn.warning":
      return z.object({ reason: z.string(), harnessDir: z.string().optional() }).strict();
    case "harness.persistent_dir.loaded":
      return persistentDirLoadedMetadataSchema;
    case "harness.persistent_dir.commit.started":
      return persistentDirCommitMetadataSchema;
    case "harness.persistent_dir.commit.succeeded":
      return persistentDirCommitCompletedMetadataSchema;
    case "harness.persistent_dir.commit.failed":
      return persistentDirFailedMetadataSchema;
  }
}

function pathBelongsToRoot(pathname: string, root: string): boolean {
  // Managed roots keep their harness-dir mapping (notably "agents" → "/.agents", the
  // historical wire shape); custom mount labels map to `/<label>` directly.
  const candidates = new Set<string>([`/${root}`]);
  if (isManagedRoot(root)) {
    candidates.add(managedRootHarnessDirs[root]);
  }
  for (const harnessDir of candidates) {
    if (pathname === harnessDir || pathname.startsWith(`${harnessDir}/`)) {
      return true;
    }
  }
  return false;
}

function isManagedRoot(root: string): root is ManagedRoot {
  return Object.hasOwn(managedRootHarnessDirs, root);
}
