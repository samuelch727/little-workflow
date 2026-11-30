import { randomUUID } from "node:crypto";
import { InMemoryFs } from "just-bash";
import {
  CodeFlowError, runPinnedCodeFlow, type CodeFlowCaller, type HarnessWorkflow, type PinnedCodeFlow,
} from "@little-stack/harness";
import { defineWorkflow, runWorkflow } from "./authoring.js";
import type { Harness } from "./harness/types.js";
import { output } from "./schema.js";
import { virtualWorld } from "./world.js";

const ADAPTER = "little-workflow/pinned-code-flow-v1";
const WORKFLOW_ID = "pinned_code_flow";
const markerSchema = {
  type: "object", properties: { completed: { type: "boolean" } }, required: ["completed"],
} as const;

/** Execute the installed flow through a fixed, inline Little Workflow worker in a fresh World. */
export async function runPinnedCodeWorkflow(
  flow: PinnedCodeFlow,
  input: unknown,
  options: { readonly signal?: AbortSignal | undefined; readonly runId?: string; readonly caller?: CodeFlowCaller } = {},
): ReturnType<typeof runPinnedCodeFlow> {
  if (flow.policy.flow.workflowAdapter !== ADAPTER ||
      Object.keys(options).some((key) => key !== "signal" && key !== "runId" && key !== "caller")) {
    throw new Error("Pinned code workflow requires the fixed inline workflow adapter.");
  }
  const runId = options.runId ?? randomUUID();
  const executionHash = flow.snapshot.executionHash;
  const signal = options.signal;
  let completion: ReturnType<typeof runPinnedCodeFlow> | undefined;
  let workflowFinished: ReturnType<typeof runWorkflow>;
  let releaseWorker!: () => void;
  const ready = new Promise<void>((resolve) => { releaseWorker = resolve; });
  const worker: Harness = {
    harnessId: `${ADAPTER}/${executionHash}`,
    async run(task, ctx) {
      if (task.kind !== "execute_step" || task.step.uses !== "code.run" ||
          task.step.id !== "flow" || completion) {
        throw new Error("Pinned code workflow cannot schedule another step or retry.");
      }
      completion = runPinnedCodeFlow(flow, input, {
        runId, caller: options.caller, signal: signal ? AbortSignal.any([signal, ctx.abortSignal]) : ctx.abortSignal,
        beforeDelivery: async () => {
          releaseWorker();
          await workflowFinished;
        },
      });
      await Promise.race([ready, completion]);
      // Runtime lifecycle and progress can store this marker. The authorized flow value stays
      // in the invocation and the qualified child result authority.
      return { kind: "execute_step", output: { completed: true }, artifactRefs: [] };
    },
  };
  const definition = defineWorkflow({
    id: WORKFLOW_ID,
    description: "Run one installed application flow inline.",
    input: true,
    output: output.object({ schema: markerSchema }),
    plan: {
      steps: [{
        id: "flow",
        uses: "code.run",
        with: {
          entrypoint: "flow.ts",
          // The worker dispatches the pinned format 2 bundle. LWIR holds only a fixed marker.
          files: { "flow.ts": { content: "", sha256: "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" } },
          sandbox: { network: "deny", env: "deny", fs: "deny" },
        },
        output: { mode: "object", schema: markerSchema },
      }],
    },
    worker: { harness: worker },
  });
  try {
    workflowFinished = runWorkflow(definition, null, {
      world: virtualWorld({ fs: new InMemoryFs() }),
      maxAttempts: 1,
      ...(signal ? { signal } : {}),
    });
    await workflowFinished;
  } catch (error) {
    // Retain the flow's typed refusal instead of the workflow runtime's failure envelope.
    if (completion) await completion;
    throw error;
  }
  if (!completion) throw new Error("Pinned code workflow did not execute its installed step.");
  return completion;
}

/** Construct a one-shot plan from an owner-admitted snapshot. Model-authored plans use the existing factory. */
export function createPinnedCodeFlowPlan(flow: PinnedCodeFlow): HarnessWorkflow {
  const definitionIdentity = flow.snapshot.executionHash;
  return {
    id: WORKFLOW_ID,
    description: "Run one installed application flow inline.",
    inputSchema: { kind: "json-schema", schema: true },
    executionMode: "inline",
    definitionIdentity,
    async runForHarness(input, ctx) {
      const runId = ctx.reservedRunId;
      if (ctx.protocolVersion !== 1 || ctx.disposition !== "await" || ctx.continuationId !== undefined ||
          ctx.definitionIdentity !== definitionIdentity || flow.snapshot.executionHash !== definitionIdentity ||
          ctx.inheritance.mounts?.length || ctx.inheritance.pipelineMemory === "snapshot" ||
          ctx.workflowId !== WORKFLOW_ID) {
        return {
          protocolVersion: 1, status: "failed", runId, causeCode: "unsupported_protocol",
          message: "Pinned code plans require a fresh, exact inline invocation.",
        };
      }
      try {
        const output = await runPinnedCodeWorkflow(flow, input, {
          runId, signal: ctx.abortSignal,
          caller: { sessionId: ctx.parentSessionId, turnId: ctx.parentTurnId, toolCallId: ctx.toolCallId },
        });
        return { protocolVersion: 1, status: "completed", runId, output };
      } catch (error) {
        const reason = error instanceof CodeFlowError ? error.decision.reason : undefined;
        const causeCode = reason === "deadline_exceeded" ? "timeout"
          : reason === "authorization_lost" ? "capability_not_allowed" : "workflow_failed";
        return {
          protocolVersion: 1, status: "failed", runId, causeCode,
          message: reason === undefined ? "Pinned code plan failed." : `Pinned code plan refused: ${reason}.`,
        };
      }
    },
  };
}
