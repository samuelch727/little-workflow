import { randomUUID } from "node:crypto";
import { digest, json, type Json } from "../harness-contract-v1/harness.js";
import type { CodeEntryPoint, CodeRunnerResult, CodeRunLimits } from "../reviewer-code-contract.js";
import { canonicalJson } from "../utils/canonical-hash.js";
import { validateCodeFlow, verifyCodeFlowPins } from "./pins.js";
import type {
  CodeFlowCaller, CodeFlowChildBinding, CodeFlowFallback, CodeFlowGrant, CodeFlowTrace, CodeFlowUse, PinnedCodeFlow,
} from "./types.js";

export class CodeFlowError extends Error {
  constructor(readonly decision: CodeFlowFallback) {
    super(`Pinned code flow refused: ${decision.reason}.`);
    this.name = "CodeFlowError";
  }
}

function refused(reason: CodeFlowFallback["reason"]): CodeFlowError {
  return new CodeFlowError({ surface: "flow", path: "fail_closed", reason });
}

function bounded(value: unknown, bytes: number): Json {
  let inert: Json;
  try {
    inert = json(value);
  } catch {
    throw refused("invalid_output");
  }
  if (Buffer.byteLength(canonicalJson(inert)) > bytes) throw refused("result_too_large");
  return inert;
}

/** Clone and freeze host material before an async turn can observe changes to the admission data. */
function fixed<T>(value: T): T {
  const inert = json(value) as T;
  function freeze(item: unknown): void {
    if (item && typeof item === "object") {
      for (const nested of Object.values(item)) freeze(nested);
      Object.freeze(item);
    }
  }
  freeze(inert);
  return inert;
}

type RunOptions = {
  readonly runId?: string;
  readonly signal?: AbortSignal | undefined;
  readonly caller?: CodeFlowCaller | undefined;
  readonly beforeUse?: () => Promise<void>;
  readonly beforeDelivery?: () => Promise<void>;
  readonly trace?: (event: CodeFlowTrace) => void | Promise<void>;
};

const failureReasons = new Set<CodeFlowFallback["reason"]>([
  "authorization_lost", "cpu_limit", "deadline_exceeded", "execution_failed", "invalid_input",
  "invalid_output", "memory_limit", "resource_limit", "result_too_large", "runner_unavailable", "tool_denied",
]);

type ModelSelection = { readonly model: string; readonly prompt: string; readonly tools?: readonly string[] };

export async function runPinnedCodeFlow(flow: PinnedCodeFlow, input: unknown, options: RunOptions = {}): Promise<Json> {
  const { host, childRunner, resultAuthority, runner, deadlineAtMs } = flow;
  // The SDK verifies the immutable bytes. Current installation and grant authority still come
  // from the trusted host for every use, including for a historical snapshot with a valid digest.
  const admission = {
    ...flow,
    snapshot: fixed(flow.snapshot),
    policy: fixed(flow.policy),
    bundle: fixed(flow.bundle),
    scope: fixed(flow.scope),
  };
  verifyCodeFlowPins(admission);
  validateCodeFlow(admission);
  const { snapshot, policy, bundle, scope } = admission;
  const { executionHash } = snapshot;
  const { steps, agents } = snapshot.content.code.flow!;
  const runId = options.runId ?? randomUUID();
  const caller = options.caller ? fixed(options.caller) : undefined;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const remaining = deadlineAtMs - Date.now();
  if (remaining <= 0) throw refused("deadline_exceeded");
  const deadline = setTimeout(() => controller.abort(refused("deadline_exceeded")), Math.min(remaining, 2_147_483_647));
  const joinedChildren: {
    binding: CodeFlowChildBinding; agent: string; profile: ModelSelection;
  }[] = [];
  let codeTrace: { step: number; start: number } | undefined;

  function checkTime() {
    if (Date.now() >= deadlineAtMs) throw refused("deadline_exceeded");
    signal.throwIfAborted();
  }

  async function currentGrant(use: CodeFlowUse): Promise<CodeFlowGrant> {
    checkTime();
    let grant;
    try {
      if (options.beforeUse) await untilStopped(options.beforeUse(), signal);
      grant = await untilStopped(host.authorize({ runId, executionHash, scope, use, ...(caller ? { caller } : {}) }), signal);
    } catch {
      checkTime();
      throw refused("authorization_lost");
    }
    checkTime();
    if (!grant || grant.binding !== scope.binding || grant.grant !== scope.grant || grant.revision !== scope.revision) {
      throw refused("authorization_lost");
    }
    return grant;
  }

  async function grantFor(use: CodeFlowUse): Promise<CodeFlowGrant> {
    for (const { binding, agent, profile } of joinedChildren) {
      const current = await currentGrant({ kind: "continue", name: agent, child: binding });
      modelGrant(profile.model, current);
      if (profile.tools?.some((tool) => !current.tools.includes(tool))) throw refused("authorization_lost");
    }
    return currentGrant(use);
  }

  async function trace(event: CodeFlowTrace): Promise<void> {
    await host.trace(event);
    await options.trace?.(event);
  }

  async function project(value: unknown, use: "input" | "step" | "reply"): Promise<Json> {
    const kind = use === "reply" ? "reply" : use === "input" ? "open" : "continue";
    await grantFor({ kind });
    const projected = await untilStopped(host.project(bounded(value, policy.limits.outputBytes), use), signal);
    await grantFor({ kind });
    return bounded(projected, policy.limits.outputBytes);
  }

  function modelGrant(model: string, grant: CodeFlowGrant): string {
    const identity = policy.flow.models[model];
    if (!identity || !Object.hasOwn(grant.models, model) || grant.models[model] !== identity) {
      throw refused("authorization_lost");
    }
    return identity;
  }

  async function model(selection: ModelSelection, previous: Json, child?: CodeFlowChildBinding): Promise<Json> {
    const use = { kind: "model", name: selection.model, ...(child ? { child } : {}) } as const;
    const grant = await grantFor(use);
    const modelIdentity = modelGrant(selection.model, grant);
    const tools = Object.freeze(selection.tools === undefined
      ? policy.flow.readTools.filter((tool) => grant.tools.includes(tool))
      : [...selection.tools]);
    if (tools.some((tool) => !grant.tools.includes(tool)) || (tools.length > 0 && !host.readTool)) {
      throw refused("authorization_lost");
    }
    let active = true;
    const assertCurrent = async () => {
      if (!active) throw refused("authorization_lost");
      const current = await grantFor(use);
      modelGrant(selection.model, current);
      if (!active || tools.some((tool) => !current.tools.includes(tool))) throw refused("authorization_lost");
    };
    try {
      await assertCurrent();
      const value = await untilStopped(host.generate!({
        slot: selection.model, modelIdentity, prompt: selection.prompt, previous, tools, signal, assertCurrent,
        async readTool(name, input) {
          if (!tools.includes(name)) throw refused("tool_denied");
          const read = async () => {
            await assertCurrent();
            const current = await grantFor({ ...use, kind: "read", name });
            if (!active || !current.tools.includes(name)) throw refused("authorization_lost");
          };
          let readActive = true;
          const assertRead = async () => {
            if (!readActive) throw refused("authorization_lost");
            await read();
            if (!readActive) throw refused("authorization_lost");
          };
          try {
            await assertRead();
            const value = await untilStopped(host.readTool!({
              name, input: bounded(input, policy.limits.outputBytes), signal, assertCurrent: assertRead,
            }), signal);
            await assertRead();
            const output = await project(value, "step");
            await assertRead();
            return output;
          } finally {
            readActive = false;
          }
        },
      }), signal);
      await assertCurrent();
      return bounded(value, policy.limits.outputBytes);
    } finally {
      active = false;
    }
  }

  async function child(agent: string, previous: Json, step: number): Promise<Json> {
    const profile = agents[agent]!;
    const parent = await grantFor({ kind: "launch", name: agent });
    const modelIdentity = modelGrant(profile.model, parent);
    if (profile.tools.some((tool) => !parent.tools.includes(tool))) throw refused("authorization_lost");
    const binding: CodeFlowChildBinding = fixed({
      runId, step, depth: 1, scope, executionHash, deadlineAtMs, profileHash: digest(profile),
      ...(caller ? { caller } : {}),
      grantHash: digest({ scope, model: { [profile.model]: modelIdentity }, tools: profile.tools }),
      runner: childRunner!.identity, resultAuthority: resultAuthority!.identity,
    });
    const assertChild = async (kind: "launch" | "join" | "result") => {
      const current = await grantFor({ kind, name: agent, child: binding });
      modelGrant(profile.model, current);
      if (profile.tools.some((tool) => !current.tools.includes(tool))) throw refused("authorization_lost");
    };
    await assertChild("launch");
    if (!await untilStopped(resultAuthority!.reserve({
      binding, assertCurrent: () => assertChild("launch"),
    }), signal)) throw refused("authorization_lost");
    await assertChild("launch");
    let accepting = true;
    let generated: Promise<Json> | undefined;
    let receipt;
    try {
      receipt = await untilStopped(childRunner!.run({
        binding, previous, signal,
        assertCurrent: async () => {
          if (!accepting) throw refused("authorization_lost");
          await assertChild("launch");
          if (!accepting) throw refused("authorization_lost");
        },
        generate() {
          if (!accepting || generated) throw refused("authorization_lost");
          generated = (async () => {
            const value = await model(profile, previous, binding);
            await assertChild("launch");
            const output = await project(value, "step");
            await assertChild("launch");
            return output;
          })();
          void generated.catch(() => {});
          return generated;
        },
      }), signal);
    } finally {
      accepting = false;
    }
    await assertChild("join");
    if (!generated || receipt?.runId !== runId || typeof receipt.receipt !== "string" || !receipt.receipt) {
      throw refused("invalid_output");
    }
    const generatedValue = await generated;
    const verified = await untilStopped(resultAuthority!.read({
      binding, receipt: receipt.receipt, assertCurrent: () => assertChild("result"),
    }), signal);
    await assertChild("result");
    if (!verified || verified.receipt !== receipt.receipt || digest(verified.binding) !== digest(binding)) {
      throw refused("invalid_output");
    }
    const value = bounded(verified.value, policy.limits.outputBytes);
    if (digest(value) !== digest(generatedValue)) throw refused("invalid_output");
    joinedChildren.push({ binding, agent, profile });
    return value;
  }

  async function runCode(entry: CodeEntryPoint, previous: Json): Promise<CodeRunnerResult> {
    await grantFor({ kind: "code" });
    const { wallMs, ...resourceLimits } = policy.limits;
    const limits: Readonly<CodeRunLimits> = Object.freeze({
      ...resourceLimits, deadlineAtMs: Math.min(Date.now() + wallMs, deadlineAtMs),
    });
    const call = new AbortController();
    const callSignal = AbortSignal.any([signal, call.signal]);
    const timer = setTimeout(() => call.abort(), Math.max(0, limits.deadlineAtMs - Date.now()));
    try {
      const result = await untilStopped(Promise.resolve().then(() => {
        callSignal.throwIfAborted();
        return runner.run(
          bundle, entry, { previous }, { callTool: async () => ({ status: "error", reason: "denied" }) }, limits,
        );
      }), callSignal);
      if (Date.now() >= limits.deadlineAtMs && !(result.status === "fallback" && result.reason === "deadline_exceeded")) {
        return { status: "fallback", reason: "deadline_exceeded", cancellation: "unconfirmed" };
      }
      await grantFor({ kind: "code" });
      if (result.status === "ok") return { status: "ok", value: bounded(result.value, limits.outputBytes) };
      if (result.status !== "fallback" || !failureReasons.has(result.reason)) throw refused("invalid_output");
      return result.reason === "deadline_exceeded"
        ? { status: "fallback", reason: result.reason, cancellation: result.cancellation === "confirmed" ? "confirmed" : "unconfirmed" }
        : { status: "fallback", reason: result.reason };
    } catch (error) {
      if (call.signal.aborted || Date.now() >= limits.deadlineAtMs) {
        return { status: "fallback", reason: "deadline_exceeded", cancellation: "unconfirmed" };
      }
      const reason = error instanceof CodeFlowError ? error.decision.reason : "execution_failed";
      return reason === "deadline_exceeded"
        ? { status: "fallback", reason, cancellation: "unconfirmed" }
        : { status: "fallback", reason };
    } finally {
      clearTimeout(timer);
    }
  }

  async function reply(draftReply: Json): Promise<Json> {
    await grantFor({ kind: "reply" });
    const value = host.beforeReply
      ? await untilStopped(host.beforeReply({ draftReply }, async () => { await grantFor({ kind: "reply" }); }), signal)
      : draftReply;
    const projected = await project(value, "reply");
    if (options.beforeDelivery) await untilStopped(options.beforeDelivery(), signal);
    await grantFor({ kind: "reply" });
    return projected;
  }

  try {
    const current = await grantFor({ kind: "open" });
    for (const step of steps) {
      if (step.kind === "code") continue;
      const selection = step.kind === "agent" ? agents[step.agent]! : step;
      modelGrant(selection.model, current);
      if (selection.tools?.some((tool) => !current.tools.includes(tool))) throw refused("authorization_lost");
    }
    let original: Json;
    try {
      original = bounded(input, policy.limits.outputBytes);
    } catch {
      throw refused("invalid_input");
    }
    original = await project(original, "input");
    let previous = original;
    let dispatched = false;
    for (const [index, step] of steps.entries()) {
      const position = index + 1;
      if (step.kind === "code") {
        codeTrace = { step: position, start: performance.now() };
        const outcome = await runCode({ file: step.file, export: step.export }, previous);
        let path: CodeFlowFallback["path"] = "fail_closed";
        if (outcome.status === "fallback" && outcome.reason !== "authorization_lost" &&
            !dispatched && policy.fallback.defaultFlow && host.defaultFlow && !signal.aborted) {
          await grantFor({ kind: "fallback" });
          path = "default_flow";
        }
        const event = {
          executionHash, bundleHash: bundle.hash, step: position, durationMs: performance.now() - codeTrace.start,
        };
        codeTrace = undefined;
        if (outcome.status === "ok") {
          await trace({ ...event, outcome: "ok" });
          previous = await project(outcome.value, "step");
          continue;
        }
        await trace({ ...event, outcome: "fallback", reason: outcome.reason, path });
        if (path === "fail_closed") throw refused(outcome.reason);
        const assertCurrent = async () => { await grantFor({ kind: "fallback" }); };
        await assertCurrent();
        const draft = await untilStopped(host.defaultFlow!({
          input: original, decision: { surface: "flow", path, reason: outcome.reason }, signal, assertCurrent,
        }), signal);
        await assertCurrent();
        return await reply(bounded(draft, policy.limits.outputBytes));
      }
      dispatched = true;
      previous = step.kind === "model"
        ? await project(await model(step, previous), "step")
        : await child(step.agent, previous, position);
    }
    return await reply(previous);
  } catch (error) {
    if (codeTrace) {
      await trace({
        executionHash, bundleHash: bundle.hash, step: codeTrace.step, durationMs: performance.now() - codeTrace.start,
        outcome: "fallback", path: "fail_closed",
        reason: error instanceof CodeFlowError ? error.decision.reason : "execution_failed",
      });
    }
    if (error instanceof CodeFlowError) throw error;
    throw refused("execution_failed");
  } finally {
    clearTimeout(deadline);
    controller.abort();
  }
}

async function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop!: () => void;
  try {
    return await Promise.race([work, new Promise<never>((_resolve, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    })]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
