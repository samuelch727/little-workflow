import * as contract from "../harness-contract-v1/harness.js";
import type {
  CodeEntryPoint, CodeInvocationBroker, CodeInvocationInputs, CodeInvocationOperation, CodeSchema, CodeSpawnDeclarations, CodeToolCallResult,
  Format3CodeExecutionSnapshot, LegacyCodeIO,
} from "../reviewer-code-contract.js";
import type { AgentGenerateRequest, AgentOutputSpec, AgentRunRequest, AgentRunResult, AgentSpec } from "../sub-agents/contract.js";
import type { codeInstallationPins } from "./code-snapshot.js";
import { admitCodeAgentEffort, admitCodeAgentOutput, admitCodeAgentSpec, distinctCodeNames } from "./code-agent-admission.js";
import { checkedCodeInvocationInputs, newCodeInvocationInputs } from "./code-invocation-inputs.js";
import type { SnapshotDigest } from "../execution-snapshot.js";
import type { ReviewerCodeInvocationBinding, ReviewerCodeInvocationStore, ReviewerCodeOperationBinding } from "./code-invocation-store.js";

type Json = contract.Json;
type AgentOperation =
  | { kind: "run"; request: AgentRunRequest }
  | { kind: "generate"; request: AgentGenerateRequest }
  | { kind: "parallel"; cardinality: number }
  | { kind: "callTool" | "tool_refused"; name: string; args: Json }
  | { kind: "budget" | "models" }
  | { kind: "refused"; operation: "run" | "generate"; reason: "not_allowed"; request: Json };

export type ReviewerCodeInvocation = {
  readonly snapshot: Format3CodeExecutionSnapshot;
  readonly sessionId: string;
  readonly turnId: string;
  readonly runId: string;
  readonly invocationId: string;
  readonly toolCallId?: string;
  readonly door: "code_tool" | "code_flow";
  readonly entry: CodeEntryPoint;
  readonly calls: readonly string[];
  readonly binding: ReviewerCodeInvocationBinding;
  readonly inputs: CodeInvocationInputs;
  /** Candidate invocation lifetime, used to fence dispatch and disclosure. */
  readonly signal: AbortSignal;
  /** The enclosing turn's stop signal. The guest wall is separate from the agent's model stream. */
  readonly ownerSignal: AbortSignal | undefined;
  readonly assertCurrent: () => Promise<void>;
};

/** Tool access scoped to one direct operation or to a single admitted child. */
export type ReviewerCodeToolIO = Readonly<Pick<LegacyCodeIO, "callTool">>;

export type ReviewerCodeAgentOperation = AgentOperation & { position: string; phase?: string };
export type ReviewerCodeSettlement = ReviewerCodeOperationBinding & Readonly<{
  status: "settled";
  receiptId: string;
  value: Json;
}>;
export type ReviewerCodeDispatchAbsence = ReviewerCodeOperationBinding & Readonly<{
  status: "absent";
  /** Owner ledger fence to compare against the current empty slot when claiming it. */
  fence: string;
}>;
export type ReviewerCodeDispatchClaim = Readonly<{
  binding: ReviewerCodeOperationBinding;
  /** Required for recovery of an existing SDK reservation. */
  absence?: ReviewerCodeDispatchAbsence;
}>;

/** The owner supplies the live, metered and journaled authority for exactly one pinned entry. */
export type ReviewerCodeAgentAuthority = {
  /** Bind the snapshot to its installed version ID, principal and live policy before dispatch is possible. */
  open(invocation: ReviewerCodeInvocation): Promise<{
    /** Journal, authorize and meter operations for a non-durable invocation. */
    dispatch(operation: ReviewerCodeAgentOperation, tools?: ReviewerCodeToolIO): Promise<Json>;
    /** Digest of installed authority, including principal, scope, effective grants and model binding. */
    authorityHash?: SnapshotDigest;
    /** Atomically claim the exact slot in the owner attempt ledger before any effect or charge.
     * Compare a supplied absence fence, and never execute an already claimed slot.
     * Apply live authorization and budget checks and journal terminal refusals.
     */
    dispatchOnce?(operation: ReviewerCodeAgentOperation, tools: ReviewerCodeToolIO | undefined, claim: ReviewerCodeDispatchClaim): Promise<void>;
    /** Look up recorded terminal evidence or prove slot absence in the independent owner ledger.
     * Return undefined for incomplete, missing or uncertain evidence. This method has no effects.
     */
    settle?(binding: ReviewerCodeOperationBinding, operation: ReviewerCodeAgentOperation):
      Promise<ReviewerCodeSettlement | ReviewerCodeDispatchAbsence | undefined>;
    close(): void;
  }>;
};

export type ReviewerCodeFormat3Installation = {
  toolchain: Parameters<typeof codeInstallationPins>[0];
  agents?: ReviewerCodeAgentAuthority;
  /** Enables durable invocation replay with an authority that supports authoritative settlement. */
  invocations?: ReviewerCodeInvocationStore;
  /** The installed flow switch and reply disclosure policy. Undefined withholds the result. */
  flow?: {
    authorize(invocation: ReviewerCodeInvocation): boolean | Promise<boolean>;
    disclose(invocation: ReviewerCodeInvocation, draft: Json): Json | undefined | Promise<Json | undefined>;
  };
};

export async function prepareCodeInvocation(
  scope: Omit<ReviewerCodeInvocation, "binding" | "inputs">,
  input: Json,
  store: ReviewerCodeInvocationStore | undefined,
): Promise<ReviewerCodeInvocation> {
  const { sessionId, turnId, runId, invocationId, toolCallId, door, entry, calls, snapshot } = scope;
  const invocationKey = contract.digest({ sessionId, turnId, runId, invocationId, door, toolCallId: toolCallId ?? null });
  const binding = Object.freeze({
    invocationKey,
    invocationFingerprint: contract.digest({ invocationKey, executionHash: snapshot.executionHash, entry, calls, inputHash: contract.digest(input) }),
  });
  const proposed = newCodeInvocationInputs();
  const inputs = store ? checkedCodeInvocationInputs(await store.prepare(binding, proposed)) : proposed;
  return Object.freeze({ ...scope, binding, inputs });
}

function validateRequest(
  kind: "run" | "generate",
  request: Json,
  declarations: CodeSpawnDeclarations & { calls: readonly string[] },
  agents: Readonly<Record<string, AgentSpec>>,
  compileSchema: (schema: CodeSchema) => (value: Json) => boolean | Promise<boolean>,
): AgentOperation {
  const path = "/code/agent/request";
  const raw = contract.object(request, path, [
    "prompt", "model", "effort", "output", "budget", "label",
    ...(kind === "run" ? ["agent", "tools"] : ["system"]),
  ]);
  const common = {
    prompt: contract.json(raw.prompt),
    ...(raw.model === undefined ? {} : { model: contract.text(raw.model, path, 256) }),
    ...(raw.effort === undefined ? {} : { effort: admitCodeAgentEffort(raw.effort) }),
    ...(raw.output === undefined ? {} : { output: admitCodeAgentOutput(raw.output, compileSchema) }),
    ...(raw.label === undefined ? {} : { label: contract.text(raw.label, path) }),
  };
  const budget = raw.budget === undefined ? undefined : contract.object(raw.budget, path, ["usd"]).usd;
  if (raw.budget !== undefined && (typeof budget !== "number" || !Number.isFinite(budget) || budget < 0))
    throw new Error("Invalid code agent budget.");
  const options = { ...common, ...(typeof budget === "number" ? { budget: { usd: budget } } : {}) };
  if (kind === "generate") {
    if (!declarations.spawnsInline) throw new Error("Inline agent authority is missing.");
    return { kind, request: { ...options, ...(raw.system === undefined ? {} : { system: contract.text(raw.system, path) }) } };
  }

  const supplied = raw.agent;
  const name = typeof supplied === "string" ? supplied
    : supplied && typeof supplied === "object" && !Array.isArray(supplied) && Object.hasOwn(supplied, "name")
      ? contract.text(contract.object(supplied, path).name, path, 128) : undefined;
  const declared = name !== undefined && Object.hasOwn(agents, name) ? agents[name] : undefined;
  let spec: AgentSpec;
  if (name !== undefined) {
    if (!declarations.spawns?.includes(name) || !declared) throw new Error("Named agent authority is missing.");
    if (typeof supplied !== "string") {
      const { name: _name, ...definition } = contract.object(supplied, path);
      if (contract.digest(admitCodeAgentSpec(definition, compileSchema)) !== contract.digest(declared))
        throw new Error("Named agent definition changed.");
    }
    spec = declared;
  } else {
    if (!declarations.spawnsInline) throw new Error("Inline agent authority is missing.");
    spec = admitCodeAgentSpec(supplied, compileSchema);
  }
  const tools = raw.tools === undefined ? undefined : distinctCodeNames(raw.tools, path);
  if (spec.tools?.some((tool) => !declarations.calls.includes(tool)) ||
      tools?.some((tool) => !spec.tools?.includes(tool))) throw new Error("Code agent tools exceed the grant.");
  return { kind, request: { ...options, agent: name ?? spec, ...(tools === undefined ? {} : { tools }) } };
}

function selectedOutput(
  operation: Extract<AgentOperation, { kind: "run" | "generate" }>,
  agents: Readonly<Record<string, AgentSpec>>,
): AgentOutputSpec {
  const agent = operation.kind === "run" ? operation.request.agent : undefined;
  const spec = typeof agent === "string" ? agents[agent] : agent;
  return operation.request.output ?? spec?.output ?? { mode: "text" };
}

async function outputMatches(
  output: AgentOutputSpec, value: Json, compileSchema: (schema: CodeSchema) => (value: Json) => boolean | Promise<boolean>,
) {
  if (output.mode === "text") return typeof value === "string";
  if (output.mode === "choice") return typeof value === "string" && output.values.includes(value);
  if (output.mode === "object" && (value === null || typeof value !== "object" || Array.isArray(value))) return false;
  if (output.mode === "array" && !Array.isArray(value)) return false;
  return typeof output.schema === "boolean" ? output.schema
    : output.schema === undefined || (await compileSchema(output.schema)(value)) === true;
}

/** Stop fallback once an agent or raw tool might have done work. */
export async function openCodeInvocation(
  invocation: ReviewerCodeInvocation,
  declarations: CodeSpawnDeclarations & { calls: readonly string[] },
  compileSchema: (schema: CodeSchema) => (value: Json) => boolean | Promise<boolean>,
  authority: ReviewerCodeAgentAuthority | undefined,
  callGuestTool: LegacyCodeIO["callTool"],
  callChildTool: (name: string, args: Json, signal: AbortSignal) => Promise<CodeToolCallResult>,
  admitAgent: (position: string) => () => void,
  store?: ReviewerCodeInvocationStore,
) {
  await invocation.assertCurrent();
  invocation.signal.throwIfAborted();
  const port = await authority?.open(invocation);
  let closed = false;
  let possibleEffect = false;
  let unsettledTools = 0;
  let pending = 0;
  let invalid = false;
  let authorityHash: SnapshotDigest | undefined;
  const visited = new Set<string>();
  const agents = invocation.snapshot.content.code.agents ?? {};
  const counters = new Map<string, number>();
  const groups = new Map<string, number>();
  const tails = new Map<string, Promise<void>>();
  const close = () => {
    if (closed) return;
    closed = true;
    invocation.signal.removeEventListener("abort", close);
    try { port?.close(); } catch { /* The local invocation is already closed. */ }
  };
  const assertOpen = () => {
    invocation.signal.throwIfAborted();
    if (closed || invalid) throw new Error("Code invocation is closed.");
  };
  const assertCurrent = async () => {
    assertOpen();
    await invocation.assertCurrent();
    assertOpen();
  };
  try {
    if (store) {
      if (!port?.settle || !port.dispatchOnce) throw new Error("Code settlement authority is unavailable.");
      authorityHash = contract.hash(port.authorityHash, "/code/invocation/authority");
      await store.bindAuthority(invocation.binding, authorityHash);
    }
    await assertCurrent();
  } catch (error) {
    close();
    throw error;
  }
  invocation.signal.addEventListener("abort", close, { once: true });
  if (invocation.signal.aborted) close();

  /** The broker asks for the invocation's authority right before and right after this. */
  async function dispatch(
    operation: ReviewerCodeAgentOperation,
    tools?: ReviewerCodeToolIO,
    endDispatch?: () => void,
  ): Promise<Json> {
    if (!port) throw new Error("Code agent authority is unavailable.");
    if (!store) {
      try { return await port.dispatch(operation, tools); }
      finally { endDispatch?.(); }
    }
    const binding = Object.freeze({
      ...invocation.binding,
      position: operation.position,
      fingerprint: contract.digest({ invocation: invocation.binding, inputs: invocation.inputs, authorityHash, operation }),
    });
    const reserved = await store.reserve(binding, visited);
    const matches = (evidence: ReviewerCodeOperationBinding) => evidence.invocationKey === binding.invocationKey &&
      evidence.invocationFingerprint === binding.invocationFingerprint && evidence.position === binding.position &&
      evidence.fingerprint === binding.fingerprint;
    const lookup = async () => {
      assertOpen();
      const evidence = await port.settle!(binding, operation);
      await assertCurrent();
      if (!evidence || !matches(evidence)) throw new Error("Code operation settlement is unavailable.");
      return evidence;
    };
    let receipt = reserved === "reserved" ? undefined : await lookup();
    if (reserved === "reserved" || (reserved === "existing" && receipt?.status === "absent" &&
        typeof receipt.fence === "string" && receipt.fence.length > 0)) {
      // Initial dispatch follows the reservation without another asynchronous check.
      // The owner atomically claims the slot and fences dispatch against live authority.
      assertOpen();
      if (reserved === "reserved") visited.add(binding.position);
      const claim = Object.freeze({ binding, ...(receipt?.status === "absent" ? { absence: Object.freeze({ ...receipt }) } : {}) });
      try {
        await port.dispatchOnce!(operation, tools, claim);
      } catch {
        // Dispatch may have committed even if its return was lost. Settle from the owner ledger.
      } finally {
        endDispatch?.();
      }
      receipt = await lookup();
    }
    if (receipt?.status !== "settled" || typeof receipt.receiptId !== "string" || receipt.receiptId.length === 0)
      throw new Error("Code operation settlement is unavailable.");
    const value = contract.json(receipt.value);
    if (operation.kind === "callTool" && contract.object(value, "/code/tool/result").reason === "effect_uncertain")
      throw new Error("Code tool effect remains uncertain.");
    if (operation.kind === "run" || operation.kind === "generate" || operation.kind === "refused") {
      const child = contract.object(value, "/code/agent/result");
      if (child.status !== "ok" && child.status !== "stopped" && child.status !== "error")
        throw new Error("Code child result remains unsettled.");
    }
    await store.confirm(binding, contract.digest({ receiptId: receipt.receiptId, value }));
    visited.add(binding.position);
    return value;
  }

  const broker: CodeInvocationBroker = async (operation) => {
    const { position } = operation;
    const phase = operation.phase === undefined ? undefined : contract.text(operation.phase, "/code/agent/phase");
    const match = /^(?:(.+)\/i(0|[1-9][0-9]*)\/)?c(0|[1-9][0-9]*)$/.exec(position);
    const branch = match?.[1] === undefined ? "" : `${match[1]}/i${match[2]}`;
    const count = counters.get(branch) ?? 0;
    if (!match || Number(match[3]) !== count ||
        (match[1] !== undefined && Number(match[2]) >= (groups.get(match[1]) ?? 0))) {
      invalid ||= store !== undefined;
      throw new Error("Invalid code invocation position.");
    }
    counters.set(branch, count + 1);
    if (operation.kind === "parallel") groups.set(position, operation.cardinality);
    const previous = tails.get(branch);
    let release!: () => void;
    const tail = new Promise<void>((resolve) => { release = resolve; });
    tails.set(branch, tail);
    pending++;
    try {
      await previous;
      await assertCurrent();
      if (operation.kind === "callTool") {
        let args: Json;
        try { args = contract.json(operation.args); }
        catch { return { status: "error", reason: "invalid_args" }; }
        if (!declarations.calls.includes(operation.name)) {
          if (port) await dispatch({ ...operation, kind: "tool_refused", args });
          await assertCurrent();
          return { status: "error", reason: "denied" };
        }
        unsettledTools++;
        // The journal can replay a direct call or dispatch the one admitted invocation.
        const inputHash = contract.digest(args);
        let available = true;
        const toolIO: ReviewerCodeToolIO = Object.freeze({
          async callTool(name: string, input: Json): Promise<CodeToolCallResult> {
            if (!available || name !== operation.name || contract.digest(input) !== inputHash)
              return { status: "error", reason: "denied" };
            available = false;
            assertOpen();
            // The installed tool route asks right before the tool acts.
            return callGuestTool(name, contract.json(input));
          },
        });
        let result: Json;
        try {
          result = contract.json(port
            ? await dispatch({ kind: "callTool", name: operation.name, args, position, ...(phase === undefined ? {} : { phase }) },
              toolIO, () => { available = false; })
            : await callGuestTool(operation.name, args));
        } finally {
          available = false;
        }
        const value = contract.object(result, "/code/tool/result");
        if (value.status === "ok" || (value.status === "error" && value.reason !== "effect_uncertain"))
          unsettledTools--;
        await assertCurrent();
        return result;
      }
      let admitted: AgentOperation;
      if (operation.kind === "run" || operation.kind === "generate") {
        try {
          admitted = validateRequest(operation.kind, contract.json(operation.request), declarations,
            agents, compileSchema);
        } catch {
          admitted = { kind: "refused", operation: operation.kind, reason: "not_allowed", request: contract.json(operation.request) };
        }
        if (!port) {
          const result: AgentRunResult = {
            status: "error", reason: admitted.kind === "refused" ? "not_allowed" : "unavailable",
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, modelCalls: 0, toolCalls: 0, durationMs: 0 },
            trace: `${invocation.invocationId}/${position}`,
          };
          return result;
        }
        if (admitted.kind !== "refused") possibleEffect = true;
      } else admitted = operation;
      if (!port && operation.kind !== "parallel") throw new Error("Code agent authority is unavailable.");
      let value: Json = null;
      if (port) {
        const operation = { ...admitted, position, ...(phase === undefined ? {} : { phase }) };
        const isAgentWait = admitted.kind === "run" || admitted.kind === "generate" ||
          admitted.kind === "budget" || admitted.kind === "models";
        const done = isAgentWait ? admitAgent(position) : undefined;
        const childLifetime = new AbortController();
        let child: ReviewerCodeToolIO | undefined;
        if (admitted.kind === "run") {
          const { agent, tools } = admitted.request;
          const grant = new Set(tools ?? (typeof agent === "string" ? agents[agent]?.tools : agent.tools) ?? []);
          child = Object.freeze({
            async callTool(name: string, args: Json): Promise<CodeToolCallResult> {
              if (!grant.has(name)) return { status: "error", reason: "denied" };
              try {
                await assertCurrent();
                if (childLifetime.signal.aborted) return { status: "error", reason: "expired" };
                const result = await callChildTool(name, args, childLifetime.signal);
                await assertCurrent();
                return childLifetime.signal.aborted ? { status: "error", reason: "expired" } : result;
              } catch {
                return { status: "error", reason: invocation.signal.aborted ? "expired" : "denied" };
              }
            },
          });
        }
        try {
          invocation.signal.throwIfAborted();
          value = await dispatch(operation, child, () => childLifetime.abort());
        } finally {
          childLifetime.abort();
          done?.();
        }
      }
      const result = contract.json(value);
      await assertCurrent();
      if (admitted.kind === "run" || admitted.kind === "generate" || admitted.kind === "refused") {
        const raw = contract.object(result, "/code/agent/result");
        if (raw.status === "ok") {
          const output = raw.output;
          let allowed = false;
          if (admitted.kind !== "refused" && Object.hasOwn(raw, "output") && typeof raw.text === "string") {
            try {
              allowed = await outputMatches(selectedOutput(admitted, agents), contract.json(output), compileSchema);
            } catch {
              // The output check has failed for this attempt.
            }
          }
          assertOpen();
          if (!allowed) {
            return contract.json({
              status: "error", reason: admitted.kind === "refused" ? "not_allowed" : "invalid_output",
              usage: raw.usage, trace: raw.trace,
            });
          }
        }
      }
      return result;
    } catch (error) {
      invalid ||= store !== undefined;
      throw error;
    } finally {
      pending--;
      if (tails.get(branch) === tail) tails.delete(branch);
      release();
    }
  };
  return {
    broker,
    possibleEffect: () => possibleEffect || unsettledTools !== 0,
    hasPending: () => pending !== 0,
    async seal() {
      if (!store) return;
      await assertCurrent();
      if (pending !== 0) throw new Error("Code invocation has pending operations.");
      await store.seal(invocation.binding, visited);
      await assertCurrent();
    },
    close,
  };
}
