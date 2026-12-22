import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createHarness } from "../create-harness.js";
import { createHarnessSnapshotRegistry } from "../execution-snapshot.js";
import { digest, type Json } from "../harness-contract-v1/harness.js";
import { createFileDurableStore } from "../local-host/durable-services.js";
import type { CodeInvocationInputs, CodeModuleExport, HarnessCodeVersionRequest } from "../reviewer-code-contract.js";
import { createInProcessCodeRunnerForTests, createSubprocessCodeRunner } from "../sandbox.js";
import { localHost } from "../local-host/index.js";
import { withTempDir } from "../test/temp.js";
import type { HarnessWorkflowBudgets } from "../types.js";
import type { ReviewerCodeAgentAuthority, ReviewerCodeAgentOperation, ReviewerCodeDispatchAbsence, ReviewerCodeDispatchClaim,
  ReviewerCodeToolIO, ReviewerCodeInvocation, ReviewerCodeSettlement } from "./code-agent-broker.js";
import { createReviewerCodeInvocationStore, type ReviewerCodeInvocationBinding, type ReviewerCodeInvocationStore,
  type ReviewerCodeOperationBinding } from "./code-invocation-store.js";
import { generateHarness } from "./generate-harness.js";
import { streamHarness } from "./stream-harness.js";

const hash = digest("synthetic format 3");
const toolchain = { compilerHash: hash, compilerOptionsHash: hash, runnerAbiHash: hash, typesModuleHash: hash };
const policy = { capabilityPolicyHash: hash, fallbackPolicyHash: hash, flowPolicyHash: hash, limitsPolicyHash: hash };
const entry = { file: "review.ts", export: "review" };
const usage = { inputTokens: 0, outputTokens: 0, costUsd: 0, modelCalls: 0, toolCalls: 0, durationMs: 0 };
const inventoryUsage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const reviewer: CodeModuleExport = async (input, io) => {
  io.agents.phase("inventory");
  const direct = await io.callTool("read_inventory", null);
  const refusedTool = await io.callTool("outside", null);
  const results = await io.agents.parallel(["count", "label"], async (prompt, index) => {
    io.agents.phase(prompt);
    const result = await io.agents.run({ agent: "inventory", prompt, budget: { usd: 0 } });
    return [index, result.status === "ok" ? result.output : result.reason];
  });
  const denied = await io.agents.run({ agent: "unlisted", prompt: input });
  const inline = await io.agents.generate({ prompt: input });
  const budget = await io.agents.budget();
  return { text: "Qualified inventory reply.", direct, refusedTool, results, denied, inline, budget };
};
const module = `export ${reviewer.toString().replace(/^async\s*\(input, io\) =>\s*/, "async function review(input, io) ")}`;
const request = {
  harnessFormat: 3,
  files: {},
  code: {
    files: { [entry.file]: module },
    agents: { inventory: { instructions: "Read sample inventory", tools: ["read_inventory"], output: { mode: "text" } } },
    tools: [],
    shapers: [],
    outputs: [],
    flow: { ...entry, calls: ["read_inventory"], spawns: ["inventory"] },
  },
} satisfies HarnessCodeVersionRequest;

type FixtureOptions = {
  subprocess?: boolean;
  tools?: boolean;
  explicit?: { answerAt: number | undefined };
  revoke?: boolean;
  fixtureCode?: CodeModuleExport;
  wallMs?: number;
  deadlineMs?: number;
  budget?: Partial<HarnessWorkflowBudgets>;
  callAgent?: (invocation: ReviewerCodeInvocation, child: ReviewerCodeToolIO | undefined) => Promise<string>;
  needsApproval?: boolean;
  read?: () => Promise<{ count: number }>;
  refusalMs?: number;
  authority?: ReviewerCodeAgentAuthority;
  invocations?: ReviewerCodeInvocationStore;
};
async function fixture(dir: string, options: FixtureOptions = {}) {
  const read = vi.fn(options.read ?? (async () => ({ count: 3 })));
  const raw = tool({
    inputSchema: z.null(), execute: read,
    ...(options.needsApproval ? { needsApproval: true } : {}),
  });
  let allowRead = true;
  const turnLimits = { ...(options.explicit ? {
    accounting: "logical-turn" as const, maxCostUsd: 0.1, price: () => 0, subAgentMaxCostUsd: () => 0.01,
  } : { maxSteps: 20 }), ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }) };
  const outside = tool({ inputSchema: z.null(), execute: async () => "outside" });
  const complete = vi.fn();
  const open = vi.fn<ReviewerCodeAgentAuthority["open"]>(async invocation => ({
    async dispatch(operation, child) {
      complete(operation);
      await invocation.assertCurrent();
      switch (operation.kind) {
        case "callTool": return child!.callTool(operation.name, operation.args);
        case "tool_refused": return null;
        case "parallel": return null;
        case "budget": return { usdLeft: null };
        case "models": return [];
        case "refused":
          if (options.refusalMs) await delay(options.refusalMs, undefined, { signal: invocation.signal });
          return { status: "error", reason: operation.reason, usage, trace: operation.position };
        case "generate":
        case "run": {
          if (options.revoke) live = false;
          const text = await options.callAgent?.(invocation, child) ?? "Reviewed.";
          return { status: "ok", output: text, text, usage, trace: operation.position };
        }
      }
    },
    close,
  }));
  let live = true;
  const close = vi.fn();
  let steps = 0;
  const model = new MockLanguageModelV3({
    modelId: "synthetic-format-3",
    doGenerate: async ({ prompt }) => {
      const step = ++steps;
      const continued = options.explicit ? options.explicit.answerAt === step : prompt.some(message => message.role === "tool");
      if (!options.tools) throw new Error("A format 3 flow must replace the model loop.");
      return {
        content: continued ? [{ type: "text", text: "Done." }]
          : [{ type: "tool-call", toolCallId: `inventory/${step}`, toolName: "review_inventory", input: "{}" }],
        finishReason: { unified: continued ? "stop" : "tool-calls", raw: undefined },
        warnings: [], usage: inventoryUsage,
      };
    },
  });
  const loadArtifacts = vi.fn((files: Readonly<Record<string, string>>) => files);
  const project = vi.fn((_invocation, draft: Json) => draft);
  const registry = await createHarnessSnapshotRegistry({
    runtime: hash, turnLimits,
    ...(options.explicit ? { stepPolicy: "explicit", accounting: hash } : {}),
    tools: {
      read_inventory: { tool: raw, implementationHash: hash, effect: "read" },
      outside: { tool: outside, implementationHash: hash, effect: "read" },
    },
    envelope: { allowedTools: ["read_inventory", "outside"], defaultTools: ["read_inventory", "outside"] },
    code: {
      runner: options.subprocess ? createSubprocessCodeRunner() : createInProcessCodeRunnerForTests(() => options.fixtureCode ?? reviewer),
      toolchain, policy, loadArtifacts,
      format3: {
        toolchain, agents: options.authority ?? { open }, flow: { authorize: () => live, disclose: project },
        ...(options.invocations ? { invocations: options.invocations } : {}),
      },
      limits: { cpuMs: 5_000, memoryBytes: 8 * 1024 * 1024, outputBytes: 16_384, wallMs: options.wallMs ?? 5_000 },
      callableTools: ["read_inventory"],
      assertCurrent() { if (!live) throw new Error("Synthetic grant expired."); },
      authorize: (_scope, use) => use.route !== "code" || use.tool !== "read_inventory" || allowRead,
      classify: () => "read",
      mode: () => "live",
      compileSchema: () => () => true,
    },
  });
  const context = { model, toolState: hash, memorySnapshot: hash };
  const harness = createHarness({
    host: localHost({ dataDir: dir }), runtime: { bash: false }, model, turnLimits,
    ...(options.budget === undefined ? {} : { workflowBudgets: options.budget }),
    tools: { read_inventory: raw, outside }, executionRegistry: registry,
  });
  return { harness, context, registry, open, close, project, read, complete, loadArtifacts, model,
    denyRead() { allowRead = false; }, revoke() { live = false; } };
}

it("rejects legacy writers, mixed shapes, unknown versions and undeclared authority before compilation", () =>
  withTempDir(async dir => {
    const f = await fixture(dir);
    const code = request.code;
    for (const input of [
      { ...request, harnessFormat: 2 },
      { ...request, harnessFormat: 4 },
      { ...request, code: { ...code, flow: { steps: [], agents: {} } } },
      { ...request, code: { ...code, flow: { ...code.flow, agents: {} } } },
      { ...request, code: { ...code, flow: { ...code.flow, file: "../review.ts" } } },
      { ...request, code: { ...code, flow: { ...code.flow, spawns: ["missing"] } } },
      { ...request, code: { ...code, flow: { ...code.flow, spawns: ["inventory", "inventory"] } } },
      { ...request, code: { ...code, flow: { ...code.flow, calls: ["outside"] } } },
      { ...request, code: { ...code, flow: { ...code.flow, calls: [] } } },
      { ...request, code: { ...code, flow: { ...code.flow, spawnsInline: 1 } } },
      { ...request, code: { ...code, agents: { inventory: { instructions: "Sample", spawns: ["nested"] } } } },
      { ...request, code: { ...code, agents: { inventory: { instructions: "Sample", output: { mode: "choice", values: ["one", "one"] } } } } },
      { ...request, code: { ...code, shapers: [{ ...entry, tool: "read_inventory", spawnsInline: true }] } },
      { ...request, code: { ...code, tools: [{ ...entry, name: "other", description: "Sample", inputSchema: {}, calls: [] }] } },
    ]) {
      await expect(f.registry.admitCode(input)).rejects.toThrow();
    }
    expect(f.loadArtifacts).not.toHaveBeenCalled();
    expect(f.open).not.toHaveBeenCalled();
  }));

it("verifies the exact format, bundle, compiler and declaration pins before guest execution", () =>
  withTempDir(async dir => {
    const f = await fixture(dir);
    const content = await f.registry.admitCode(request);
    const snapshot = await f.registry.codeSnapshot(content, f.context);
    const { warnings, executionHash: _executionHash, ...identity } = snapshot;
    expect(snapshot.format).toBe(3);
    expect(snapshot.content).toEqual(content);
    expect(f.loadArtifacts).toHaveBeenCalledWith(request.code.files, [entry], { format: 3, toolchainHash: snapshot.pins.code.toolchainHash });
    expect((await f.registry.verifyCode(snapshot, f.model, "inventory")).snapshot).toEqual(snapshot);
    for (const invalid of [
      { ...identity, format: 2 },
      { ...identity, content: { ...identity.content, harnessFormat: 2 } },
      { ...identity, content: { ...identity.content, code: { ...request.code, flow: { steps: [], agents: {} } } } },
      { ...identity, pins: { ...identity.pins, code: { ...identity.pins.code, toolchainHash: digest("different compiler") } } },
      { ...identity, pins: { ...identity.pins, code: { ...identity.pins.code, artifactHash: digest("different artifact") } } },
    ]) {
      await expect(f.registry.verifyCode({ ...invalid, warnings, executionHash: digest(invalid) }, f.model, "inventory"))
        .rejects.toThrow();
    }
    const changed = { ...snapshot, content: { ...content, code: { ...content.code, agents: { inventory: { instructions: "Changed" } } } } };
    await expect(f.registry.verifyCode(changed, f.model, "inventory")).rejects.toThrow(/identity/);
    expect(f.open).not.toHaveBeenCalled();
  }));

describe.each(["in-process", "subprocess"] as const)("%s format 3 runner", mode => {
  it("uses the single flow export and the scoped, position-ordered broker", () =>
    withTempDir(async dir => {
      const f = await fixture(dir, { subprocess: mode === "subprocess" });
      const executionSnapshot = await f.registry.codeSnapshot(await f.registry.admitCode(request), f.context);
      const args = { harness: f.harness, executionSnapshot, prompt: "Read inventory." };
      const run = mode === "subprocess" ? streamHarness(args) : undefined;
      let output: unknown;
      if (run) {
        try {
          const [result, text] = await Promise.all([run.output, run.text]);
          expect(text).toBe("Qualified inventory reply.");
          expect((await run.finished).status).toBe("completed");
          output = result;
        } finally {
          await run.finished.catch(() => {});
        }
      } else {
        const result = await generateHarness(args);
        expect(result.status).toBe("completed");
        if (result.status === "completed") output = result.output;
      }
      expect(output).toMatchObject({
        direct: { status: "ok", value: { count: 3 } },
        refusedTool: { status: "error", reason: "denied" },
        results: [[0, "Reviewed."], [1, "Reviewed."]],
        denied: { status: "error", reason: "not_allowed" },
        inline: { status: "error", reason: "not_allowed" },
        budget: { usdLeft: null },
      });
      expect(f.complete.mock.calls.map(([{ kind, position, phase }]) => [kind, position, phase])).toEqual([
        ["callTool", "c0", "inventory"], ["tool_refused", "c1", "inventory"], ["parallel", "c2", "inventory"],
        ["run", "c2/i0/c0", "count"], ["run", "c2/i1/c0", "label"],
        ["refused", "c3", "inventory"], ["refused", "c4", "inventory"], ["budget", "c5", "inventory"],
      ]);
      expect(f.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        snapshot: executionSnapshot, door: "code_flow", entry, calls: ["read_inventory"],
      }));
      expect(f.read).toHaveBeenCalledOnce();
      expect(f.close).toHaveBeenCalledOnce();
    }));
});

it("routes format 3 code tools through the same invocation authority", () =>
  withTempDir(async dir => {
    const f = await fixture(dir, { tools: true });
    const { flow: _flow, ...code } = request.code;
    const content = await f.registry.admitCode({
      ...request,
      code: { ...code, tools: [{ ...request.code.flow, name: "review_inventory", description: "Review fake inventory.", inputSchema: {} }] },
    });
    const executionSnapshot = await f.registry.codeSnapshot(content, f.context);
    const result = await generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." });
    expect(result).toMatchObject({ status: "completed", text: "Done." });
    expect(f.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      snapshot: executionSnapshot, door: "code_tool", invocationId: "inventory/1", entry,
    }));
    expect(f.read).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
  }));

it.each([
  { settings: 2, toolBudget: undefined, answerAt: undefined, expectedInvocations: 2 },
  { settings: 2, toolBudget: undefined, answerAt: 2, expectedInvocations: 1 },
  { settings: undefined, toolBudget: 1, answerAt: undefined, expectedInvocations: 1 },
  { settings: undefined, toolBudget: 1, answerAt: 3, expectedInvocations: 1 },
])("settles explicit Format 3 with Settings $settings, tool budget $toolBudget and natural answer at $answerAt", options =>
  withTempDir(async dir => {
    const read: CodeModuleExport = () => "Synthetic inventory.";
    const f = await fixture(dir, { tools: true, explicit: { answerAt: options.answerAt }, fixtureCode: read,
      ...(options.toolBudget === undefined ? {} : { budget: { maxToolCallsPerTurn: options.toolBudget } }) });
    if (options.settings !== undefined) f.harness.config.host.snapshotSettingsStepLimit = options.settings;
    const executionSnapshot = await admitEntry(f, read, true);
    const result = await generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." });
    expect(result.status).toBe("completed");
    expect(f.open).toHaveBeenCalledTimes(options.expectedInvocations);
    if (options.answerAt !== undefined) expect(result).toMatchObject({ text: "Done." });
    if (options.answerAt !== undefined || options.settings === undefined) expect(result).not.toHaveProperty("snapshotSettingsStepLimit");
    else expect(result).toHaveProperty("snapshotSettingsStepLimit", options.settings);
    if (options.answerAt !== undefined || options.toolBudget === undefined) expect(result).not.toHaveProperty("snapshotToolCallLimit");
    else expect(result).toHaveProperty("snapshotToolCallLimit", options.toolBudget);
  }));

it("withholds the draft after live authority revokes and closes the invocation", () =>
  withTempDir(async dir => {
    const f = await fixture(dir, { revoke: true });
    const executionSnapshot = await f.registry.codeSnapshot(await f.registry.admitCode(request), f.context);
    await expect(generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." }))
      .rejects.toThrow(/pinned code flow refused/i);
    expect(f.project).not.toHaveBeenCalled();
    expect(f.close).toHaveBeenCalledOnce();
  }));

it("checks inline depth, named definitions, tool narrowing and output after one attempt", () =>
  withTempDir(async dir => {
    const fixtureCode: CodeModuleExport = async (_input, io) => {
      const allowed = await io.agents.run({ agent: { instructions: "Synthetic inline" }, prompt: "Read inventory." });
      const badOutput = await io.agents.generate({ prompt: "Read inventory.", output: { mode: "json", schema: false } });
      const nested = await io.agents.run({ agent: { instructions: "Synthetic inline", spawns: ["inventory"] }, prompt: "" });
      const changed = await io.agents.run({ agent: { name: "inventory", instructions: "Different instructions" }, prompt: "" });
      const expanded = await io.agents.run({ agent: "inventory", prompt: "", tools: ["outside"] });
      return { allowed, badOutput, nested, changed, expanded };
    };
    const f = await fixture(dir, { fixtureCode });
    const content = await f.registry.admitCode({ ...request, code: {
      ...request.code, flow: { ...request.code.flow, spawnsInline: true },
    } });
    const executionSnapshot = await f.registry.codeSnapshot(content, f.context);
    const run = await generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." });
    expect(run).toMatchObject({ status: "completed", output: {
      allowed: { status: "ok", output: "Reviewed." },
      badOutput: { status: "error", reason: "invalid_output" },
      nested: { status: "error", reason: "not_allowed" },
      changed: { status: "error", reason: "not_allowed" },
      expanded: { status: "error", reason: "not_allowed" },
    } });
    expect(f.complete.mock.calls.map(([{ kind }]) => kind)).toEqual(["run", "generate", "refused", "refused", "refused"]);
  }));

it("keeps the existing raw tool limit separate from the number of agent calls", () =>
  withTempDir(async dir => {
    const fixtureCode: CodeModuleExport = async (_input, io) => {
      for (let index = 0; index < 36; index++) {
        const result = await io.agents.generate({ prompt: index, budget: { usd: 0 } });
        if (result.status !== "ok") return result.reason;
      }
      return "Synthetic calls complete.";
    };
    const f = await fixture(dir, { fixtureCode });
    const content = await f.registry.admitCode({
      ...request,
      code: { ...request.code, flow: { ...request.code.flow, spawnsInline: true } },
    });
    const executionSnapshot = await f.registry.codeSnapshot(content, f.context);
    const result = await generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." });
    expect(result).toMatchObject({ status: "completed", text: "Synthetic calls complete." });
    expect(f.complete).toHaveBeenCalledTimes(36);
    expect(f.read).not.toHaveBeenCalled();
  }));

async function admitEntry(f: Awaited<ReturnType<typeof fixture>>, code: CodeModuleExport, toolEntry = false) {
  const { flow, ...block } = request.code;
  const content = await f.registry.admitCode({
    ...request,
    code: {
      ...block,
      files: { [entry.file]: `export const review = ${code.toString()};` },
      ...(toolEntry ? {
        tools: [{ ...flow, name: "review_inventory", description: "Read the synthetic inventory.", inputSchema: {} }],
      } : { flow }),
    },
  });
  return f.registry.codeSnapshot(content, f.context);
}

const awaitInventory: CodeModuleExport = async (_input, io) => {
  const result = await io.agents.run({ agent: "inventory", prompt: "Synthetic inventory.", budget: { usd: 0 } });
  return result.status === "ok" ? result.output : result.reason;
};

const offlineContinuation = `
  const top = [new Date().toISOString(), Date(), Math.random()];
  export async function review(_, io) {
    const results = await io.agents.parallel(["sample"], async () => {
      const before = [Date.now(), new Date().getTime(), Date(), Math.random()];
      const child = await io.agents.run({
        agent: "inventory", prompt: { top, before }, budget: { usd: 0 },
      });
      return { top, before, after: [Date.now(), Math.random()], child };
    });
    return results[0];
  }
`;

type OwnerInvocation = {
  binding: ReviewerCodeInvocationBinding;
  inputs: CodeInvocationInputs;
  authorityHash: typeof hash;
  slots: Record<string, { binding: ReviewerCodeOperationBinding; receipt?: ReviewerCodeSettlement }>;
};
type OwnerLedger = { epoch: string; invocation?: OwnerInvocation };

async function syntheticReceipts(dir: string) {
  const path = join(dir, "synthetic-owner-attempts.json");
  await createFileDurableStore(dir).writeJsonDurable!(path, { epoch: "synthetic-owner" } satisfies OwnerLedger);
  const access = async <T>(work: (ledger: OwnerLedger | undefined, save: (ledger: OwnerLedger) => Promise<void>) => Promise<T>) => {
    const store = createFileDurableStore(dir);
    return store.withLock({ path }, async () => work(
      await store.readJson<OwnerLedger>(path), ledger => store.writeJsonDurable!(path, ledger),
    ));
  };
  let mode: "pending" | "ok" | "budget" | "authority" = "pending";
  const success = { status: "ok", text: "Synthetic terminal.", output: "Synthetic terminal.", usage, trace: "synthetic" };
  const dispatch = vi.fn(async (operation: ReviewerCodeAgentOperation, _tools?: ReviewerCodeToolIO,
    _binding?: ReviewerCodeOperationBinding): Promise<Json | undefined> => {
    if (operation.kind !== "run") return null;
    if (mode === "pending") throw new Error("Synthetic lost dispatch response.");
    return success;
  });
  const opened = vi.fn<(invocation: ReviewerCodeInvocation) => void>();
  let authorityHash = hash;
  let alter = (receipt: ReviewerCodeSettlement) => receipt;
  let observeAbsence: (absence: ReviewerCodeDispatchAbsence) => Promise<ReviewerCodeDispatchAbsence> = async absence => absence;
  function absence(ledger: OwnerLedger, owner: OwnerInvocation, operation: ReviewerCodeAgentOperation): ReviewerCodeDispatchAbsence {
    const binding = {
      ...owner.binding, position: operation.position,
      fingerprint: digest({ invocation: owner.binding, inputs: owner.inputs, authorityHash: owner.authorityHash, operation }),
    };
    return { ...binding, status: "absent", fence: digest({ epoch: ledger.epoch, binding }) };
  }
  const settle = vi.fn(async (binding: ReviewerCodeOperationBinding, operation: ReviewerCodeAgentOperation) => {
    const evidence = await access(async ledger => {
      const owner = ledger?.invocation;
      if (!ledger || !owner || owner.binding.invocationKey !== binding.invocationKey) return undefined;
      const slot = owner.slots[binding.position];
      if (slot) return digest(slot.binding) === digest(binding) ? slot.receipt : undefined;
      return absence(ledger, owner, operation);
    });
    if (evidence?.status === "settled") return alter(evidence);
    if (evidence?.status === "absent") return observeAbsence(evidence);
    return undefined;
  });
  async function finish(position: string, value: Json) {
    await access(async (ledger, save) => {
      const slot = ledger?.invocation?.slots[position];
      if (!ledger || !slot || slot.receipt) throw new Error("Synthetic attempt cannot be settled.");
      slot.receipt = { ...slot.binding, status: "settled", receiptId: `receipt/${position}`, value };
      await save(ledger);
    });
  }
  const dispatchOnce = vi.fn(async (invocation: ReviewerCodeInvocation, operation: ReviewerCodeAgentOperation,
    tools: ReviewerCodeToolIO | undefined, claim: ReviewerCodeDispatchClaim) => {
    const { binding } = claim;
    const won = await access(async (ledger, save) => {
      const owner = ledger?.invocation;
      if (!ledger || !owner || owner.slots[binding.position]) return false;
      const expected = absence(ledger, owner, operation);
      if (expected.fingerprint !== binding.fingerprint || digest(owner.binding) !== digest(invocation.binding) ||
          (claim.absence !== undefined && digest(claim.absence) !== digest(expected))) return false;
      await invocation.assertCurrent();
      invocation.signal.throwIfAborted();
      owner.slots[binding.position] = { binding };
      await save(ledger);
      return true;
    });
    if (!won) return;
    await invocation.assertCurrent();
    invocation.signal.throwIfAborted();
    const refusal = operation.kind === "run" && mode === "budget" ? { status: "stopped", reason: "budget" }
      : operation.kind === "run" && mode === "authority" ? { status: "error", reason: "not_allowed" } : undefined;
    const value = refusal === undefined ? await dispatch(operation, tools, binding) : { ...refusal, usage, trace: "synthetic-refusal" };
    if (value !== undefined) await finish(binding.position, value);
  });
  const authority: ReviewerCodeAgentAuthority = {
    async open(invocation) {
      opened(invocation);
      await access(async (ledger, save) => {
        if (!ledger) throw new Error("Synthetic owner ledger is missing.");
        const { binding, inputs } = invocation;
        if (ledger.invocation === undefined) {
          ledger.invocation = { binding, inputs, authorityHash, slots: {} };
          await save(ledger);
        } else if (digest({ binding, inputs }) !== digest({ binding: ledger.invocation.binding, inputs: ledger.invocation.inputs })) {
          throw new Error("Synthetic owner invocation binding changed.");
        }
      });
      return {
        async dispatch() { throw new Error("Unexpected unjournaled dispatch."); },
        dispatchOnce: (operation, tools, claim) => dispatchOnce(invocation, operation, tools, claim),
        authorityHash, settle, close() {},
      };
    },
  };
  return {
    dispatch, dispatchOnce, settle, opened, authority,
    finishChild() { return finish("c0/i0/c0", success); },
    setMode(next: typeof mode) { mode = next; },
    changeAuthority() { authorityHash = digest("different installed authority"); },
    alterReceipt(change: typeof alter) { alter = change; },
    interceptAbsence(lookup: typeof observeAbsence) { observeAbsence = lookup; },
    async omitChildRecord() {
      await access(async (ledger, save) => {
        if (!ledger?.invocation) throw new Error("Synthetic owner ledger is missing.");
        delete ledger.invocation.slots["c0/i0/c0"];
        await save(ledger);
      });
    },
    removeLedger() { return createFileDurableStore(dir).remove(path); },
  };
}

async function continuationProbe(
  dir: string,
  authority: ReviewerCodeAgentAuthority,
  toolEntry: boolean,
  invocations = createReviewerCodeInvocationStore(createFileDurableStore(dir), dir),
) {
  const f = await fixture(dir, { subprocess: true, tools: toolEntry, authority, invocations });
  const { flow, ...block } = request.code;
  const content = await f.registry.admitCode({
    ...request,
    code: {
      ...block,
      files: { [entry.file]: offlineContinuation },
      ...(toolEntry
        ? { tools: [{ ...flow, name: "review_inventory", description: "Synthetic continuation.", inputSchema: {} }] }
        : { flow }),
    },
  });
  const snapshot = await f.registry.codeSnapshot(content, f.context);
  const parent = { turnId: "original-turn", runId: "original-run" };
  const verified = await f.registry.verifyCode(snapshot, f.model, "synthetic-session");
  const catalog = await f.registry.codeTools(verified, async () => {}, f.harness.config.tools, () => undefined,
    undefined, undefined, () => parent);
  const run = (input: Json = null, abortSignal?: AbortSignal) => toolEntry
    ? catalog.tools.review_inventory!.execute!(input, {
      toolCallId: "original-call", context: undefined, messages: [], ...(abortSignal ? { abortSignal } : {}),
    })
    : catalog.runFlow!(parent, input, abortSignal, async () => {}, {}).then(result => result.output);
  return { ...f, run };
}

it.each([false, true])("restarts the same invocation and settles its pending child without redispatch (tool %s)", toolEntry =>
  withTempDir(async dir => {
    const receipts = await syntheticReceipts(dir);
    const first = await continuationProbe(dir, receipts.authority, toolEntry);
    if (toolEntry) {
      await expect(first.run()).resolves.toMatchObject({ status: "fallback", decision: { path: "fail_closed" } });
    } else {
      await expect(first.run()).rejects.toMatchObject({ decision: { reason: "execution_failed", path: "fail_closed" } });
    }
    expect(first.project).not.toHaveBeenCalled();
    const firstChild = receipts.dispatch.mock.calls[1]!;
    expect(firstChild[0]).toMatchObject({ kind: "run", position: "c0/i0/c0" });
    expect(receipts.dispatch).toHaveBeenCalledTimes(2);

    await receipts.finishChild();
    // Reopen the installation and the on-disk journal using fresh adapter instances.
    const second = await continuationProbe(dir, receipts.authority, toolEntry);
    const output = await second.run();
    expect(output).toMatchObject({
      ...(firstChild[0].kind === "run" ? firstChild[0].request.prompt as object : {}),
      after: [receipts.opened.mock.calls[0]![0].inputs.clockMs, expect.any(Number)],
      child: { status: "ok", output: "Synthetic terminal." },
    });
    expect(receipts.opened.mock.calls[1]![0].inputs).toEqual(receipts.opened.mock.calls[0]![0].inputs);
    expect(receipts.dispatch).toHaveBeenCalledTimes(2);
    expect(receipts.settle.mock.lastCall?.[0]).toEqual(firstChild[2]);
  }));

it("fences missing and mismatched evidence, changed invocation inputs and altered live authority", () =>
  withTempDir(async dir => {
    const receipts = await syntheticReceipts(dir);
    const first = await continuationProbe(dir, receipts.authority, false);
    const refused = { decision: { path: "fail_closed" } };
    await expect(first.run()).rejects.toMatchObject(refused);
    const retry = await continuationProbe(dir, receipts.authority, false);
    await expect(retry.run()).rejects.toMatchObject(refused);
    await receipts.finishChild();

    for (const change of [
      { invocationKey: digest("other invocation") },
      { invocationFingerprint: digest("other parent inputs") },
      { position: "c0/i1/c0" },
      { fingerprint: digest("other child") },
      { receiptId: "" },
      { value: { status: "pending" } },
    ]) {
      receipts.alterReceipt(receipt => receipt.position === "c0/i0/c0" ? { ...receipt, ...change } : receipt);
      await expect(retry.run()).rejects.toMatchObject(refused);
    }
    receipts.alterReceipt(receipt => receipt);
    await expect(retry.run("different parent input")).rejects.toMatchObject(refused);

    const store = createReviewerCodeInvocationStore(createFileDurableStore(dir), dir);
    for (const change of [{ branchSeed: "1".repeat(32) }, { clockMs: 0 }]) {
      const changed = await continuationProbe(dir, receipts.authority, false, {
        ...store,
        async prepare(binding, proposed) { return { ...await store.prepare(binding, proposed), ...change }; },
      });
      await expect(changed.run()).rejects.toMatchObject(refused);
    }

    receipts.alterReceipt(receipt => {
      if (receipt.position === "c0/i0/c0") retry.revoke();
      return receipt;
    });
    await expect(retry.run()).rejects.toMatchObject(refused);
    expect(retry.project).not.toHaveBeenCalled();
    receipts.alterReceipt(receipt => receipt);

    receipts.changeAuthority();
    const altered = await continuationProbe(dir, receipts.authority, false);
    await expect(altered.run()).rejects.toMatchObject(refused);
    expect(altered.project).not.toHaveBeenCalled();
    expect(receipts.dispatch).toHaveBeenCalledTimes(2);
  }));

it("recovers an aborted reservation only with exact absence and an atomic owner claim across concurrent resumes", () =>
  withTempDir(async dir => {
    const receipts = await syntheticReceipts(dir);
    receipts.setMode("ok");
    const controller = new AbortController();
    const store = createReviewerCodeInvocationStore(createFileDurableStore(dir), dir);
    const first = await continuationProbe(dir, receipts.authority, false, {
      ...store,
      async reserve(binding, visited) {
        const state = await store.reserve(binding, visited);
        if (binding.position === "c0/i0/c0") {
          expect(state).toBe("reserved");
          controller.abort();
        }
        return state;
      },
    });
    await expect(first.run(null, controller.signal)).rejects.toMatchObject({ decision: { reason: "deadline_exceeded" } });
    expect(receipts.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(receipts.dispatch).toHaveBeenCalledTimes(1);
    expect(receipts.dispatch.mock.calls[0]?.[0].kind).toBe("parallel");

    const a = await continuationProbe(dir, receipts.authority, false);
    receipts.interceptAbsence(async absent => ({ ...absent, fingerprint: digest("other slot") }));
    await expect(a.run()).rejects.toMatchObject({ decision: { path: "fail_closed" } });
    expect(receipts.dispatchOnce).toHaveBeenCalledTimes(1);

    receipts.interceptAbsence(async absent => ({ ...absent, fence: "stale-fence" }));
    await expect(a.run()).rejects.toMatchObject({ decision: { path: "fail_closed" } });
    expect(receipts.dispatchOnce).toHaveBeenCalledTimes(2);
    expect(receipts.dispatch).toHaveBeenCalledTimes(1);

    const b = await continuationProbe(dir, receipts.authority, false);
    let releaseAbsence!: () => void;
    const bothReadAbsence = new Promise<void>(resolve => { releaseAbsence = resolve; });
    let reads = 0;
    receipts.interceptAbsence(async absent => {
      if (++reads === 2) releaseAbsence();
      await bothReadAbsence;
      return absent;
    });
    const outcomes = await Promise.allSettled([a.run(), b.run()]);
    expect(outcomes.some(result => result.status === "fulfilled")).toBe(true);
    expect(reads).toBe(2);
    expect(receipts.dispatchOnce.mock.calls.slice(2).map(([, op, , claim]) => [op.kind, claim.absence?.status]))
      .toEqual([["run", "absent"], ["run", "absent"]]);
    expect(receipts.dispatch.mock.calls.map(([op]) => op.kind)).toEqual(["parallel", "run"]);
    await expect(a.run()).resolves.toMatchObject({ child: { status: "ok", output: "Synthetic terminal." } });
    expect(receipts.dispatch).toHaveBeenCalledTimes(2);
  }));

it("does not dispatch on missing storage or an absence for an already confirmed position", () =>
  withTempDir(async dir => {
    const receipts = await syntheticReceipts(dir);
    receipts.setMode("ok");
    const first = await continuationProbe(dir, receipts.authority, false);
    await expect(first.run()).resolves.toMatchObject({ child: { status: "ok" } });
    const empty = createReviewerCodeInvocationStore(createFileDurableStore(dir), join(dir, "empty-sdk-store"));
    const lostSdkJournal = await continuationProbe(dir, receipts.authority, false, empty);
    await expect(lostSdkJournal.run()).rejects.toMatchObject({ decision: { path: "fail_closed" } });
    await receipts.omitChildRecord();
    const retry = await continuationProbe(dir, receipts.authority, false);
    await expect(retry.run()).rejects.toMatchObject({ decision: { path: "fail_closed" } });
    await receipts.removeLedger();
    await expect(retry.run()).rejects.toMatchObject({ decision: { path: "fail_closed" } });
    expect(receipts.dispatchOnce).toHaveBeenCalledTimes(2);
    expect(receipts.dispatch).toHaveBeenCalledTimes(2);
    expect(retry.project).not.toHaveBeenCalled();
  }));

it.each([
  { mode: "budget", status: "stopped", reason: "budget" },
  { mode: "authority", status: "error", reason: "not_allowed" },
] as const)("replays terminal $mode refusals without another attempt or charge", ({ mode, status, reason }) =>
  withTempDir(async dir => {
    const receipts = await syntheticReceipts(dir);
    receipts.setMode(mode);
    const first = await continuationProbe(dir, receipts.authority, false);
    const result = await first.run();
    expect(result).toMatchObject({ child: { status, reason, usage } });
    const retry = await continuationProbe(dir, receipts.authority, false);
    await expect(retry.run()).resolves.toEqual(result);
    expect(receipts.dispatchOnce.mock.calls.map(([, op]) => op.kind)).toEqual(["parallel", "run"]);
    expect(receipts.dispatch.mock.calls.map(([op]) => op.kind)).toEqual(["parallel"]);
  }));

it("reserves a branch only once across store instances and pins its confirmed receipt", () =>
  withTempDir(async dir => {
    const a = createReviewerCodeInvocationStore(createFileDurableStore(dir), dir);
    const b = createReviewerCodeInvocationStore(createFileDurableStore(dir), dir);
    const binding = { invocationKey: digest("stable invocation"), invocationFingerprint: digest("stable input") };
    const inputs = { clockMs: 42, branchSeed: "ab".repeat(16) };
    await a.prepare(binding, inputs);
    await expect(b.prepare(binding, { clockMs: 43, branchSeed: "cd".repeat(16) })).resolves.toEqual(inputs);
    await a.bindAuthority(binding, hash);
    const operation = { ...binding, position: "c0/i0/c0", fingerprint: digest("stable child") };
    const claims = await Promise.all([a.reserve(operation, new Set()), b.reserve(operation, new Set())]);
    expect(claims.sort()).toEqual(["existing", "reserved"]);
    await expect(b.reserve({ ...operation, position: "c0/i1/c0" }, new Set())).rejects.toThrow(/unvisited/);
    await expect(b.seal(binding, new Set([operation.position]))).rejects.toThrow(/unvisited/);
    await a.confirm(operation, digest("stable receipt"));
    await expect(b.confirm(operation, digest("changed receipt"))).rejects.toThrow(/settlement changed/);
    await b.seal(binding, new Set([operation.position]));
    await expect(a.reserve({ ...operation, position: "c0/i1/c0" }, new Set([operation.position]))).rejects.toThrow();
  }));

describe.each(["in-process", "subprocess"] as const)("%s agent wait timing", mode => {
  it.each([false, true])("pauses the guest wall for an admitted host wait (code tool %s)", toolEntry =>
    withTempDir(async dir => {
      const f = await fixture(dir, {
        subprocess: mode === "subprocess", fixtureCode: awaitInventory, tools: toolEntry, wallMs: 750,
        async callAgent(invocation) {
          await delay(900, undefined, { signal: invocation.signal });
          return "Synthetic wait complete.";
        },
      });
      const executionSnapshot = await admitEntry(f, awaitInventory, toolEntry);
      const result = await generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." });
      expect(result).toMatchObject({ status: "completed", text: toolEntry ? "Done." : "Synthetic wait complete." });
      if (toolEntry) {
        const last = f.model.doGenerateCalls.at(-1);
        expect(JSON.stringify(last?.prompt)).toContain("Synthetic wait complete.");
      }
      expect(f.close).toHaveBeenCalledOnce();
    }));

  it("continues charging unrelated guest work with an admitted request pending", () =>
    withTempDir(async dir => {
      const fixtureCode: CodeModuleExport = mode === "subprocess" ? async (_input, io) => {
        const agent = io.agents.run({ agent: "inventory", prompt: "Synthetic inventory." });
        void agent.catch(() => {});
        const until = Date.now() + 1_100;
        await Promise.resolve();
        while (Date.now() < until) { /* The frozen guest clock leaves the work to the runner limits. */ }
        await agent;
        return "Late reply.";
      } : async (_input, io) => {
        const agent = io.agents.run({ agent: "inventory", prompt: "Synthetic inventory." });
        await Promise.all([agent, new Promise<void>(resolve => setTimeout(resolve, 950))]);
        return "Late reply.";
      };
      const f = await fixture(dir, {
        subprocess: mode === "subprocess", fixtureCode, wallMs: 750,
        async callAgent(invocation) {
          await delay(1_250, undefined, { signal: invocation.signal });
          return "Synthetic wait complete.";
        },
      });
      const executionSnapshot = await admitEntry(f, fixtureCode);
      await expect(generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." }))
        .rejects.toMatchObject({ decision: { reason: "deadline_exceeded" } });
      expect(f.complete).toHaveBeenCalledOnce();
      expect(f.project).not.toHaveBeenCalled();
    }));

  it("keeps charging wall time when the agent request was refused", () =>
    withTempDir(async dir => {
      const fixtureCode: CodeModuleExport = async (_input, io) => {
        const denied = await io.agents.run({ agent: "unlisted", prompt: "Synthetic inventory." });
        return denied.status;
      };
      const f = await fixture(dir, { subprocess: mode === "subprocess", fixtureCode, wallMs: 750, refusalMs: 950 });
      const executionSnapshot = await admitEntry(f, fixtureCode);
      await expect(generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." }))
        .rejects.toMatchObject({ decision: { reason: "deadline_exceeded" } });
      expect(f.complete.mock.calls[0]?.[0]).toMatchObject({ kind: "refused" });
      expect(f.project).not.toHaveBeenCalled();
    }));

  it("honors explicit cancellation during an agent wait", () =>
    withTempDir(async dir => {
      const controller = new AbortController();
      const f = await fixture(dir, {
        subprocess: mode === "subprocess", fixtureCode: awaitInventory, wallMs: 750,
        async callAgent(invocation) {
          setTimeout(() => controller.abort(new Error("Synthetic owner stop.")), 120);
          await delay(1_200, undefined, { signal: invocation.ownerSignal });
          return "Late reply.";
        },
      });
      const executionSnapshot = await admitEntry(f, awaitInventory);
      await expect(generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory.", abortSignal: controller.signal }))
        .rejects.toThrow();
      expect(controller.signal.aborted).toBe(true);
      expect(f.complete).toHaveBeenCalledOnce();
      expect(f.close).toHaveBeenCalledOnce();
      expect(f.project).not.toHaveBeenCalled();
    }));
});

it("honors an explicit turn deadline even after the guest wall pauses", () =>
  withTempDir(async dir => {
    const f = await fixture(dir, {
      fixtureCode: awaitInventory, wallMs: 350, deadlineMs: 650,
      async callAgent(invocation) {
        await delay(1_000, undefined, { signal: invocation.ownerSignal });
        return "Late reply.";
      },
    });
    const executionSnapshot = await admitEntry(f, awaitInventory);
    await expect(generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." })).rejects.toThrow();
    expect(f.open.mock.calls[0]?.[0].ownerSignal?.aborted).toBe(true);
    expect(f.close).toHaveBeenCalledOnce();
    expect(f.project).not.toHaveBeenCalled();
  }));

describe.each([false, true])("child tool budgets (code tool %s)", toolEntry => {
  it.each([undefined, 4])("keeps the broker cap separate from the developer's host budget %s", maxToolCallsPerTurn =>
    withTempDir(async dir => {
      const fixtureCode: CodeModuleExport = async (_input, io) => {
        const child = await io.agents.run({ agent: "inventory", prompt: "Synthetic inventory." });
        const direct = await io.callTool("read_inventory", null);
        return { child, direct };
      };
      const childResults: string[] = [];
      const f = await fixture(dir, {
        fixtureCode, tools: toolEntry, ...(maxToolCallsPerTurn === undefined ? {} : { budget: { maxToolCallsPerTurn } }),
        async callAgent(_invocation, child) {
          for (let index = 0; index < 36; index++) childResults.push((await child!.callTool("read_inventory", null)).status);
          return "Synthetic child complete.";
        },
      });
      const executionSnapshot = await admitEntry(f, fixtureCode, toolEntry);
      const result = await generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." });
      expect(result.status).toBe("completed");
      const allowed = maxToolCallsPerTurn === undefined ? 36 : maxToolCallsPerTurn - Number(toolEntry);
      expect(childResults.filter(status => status === "ok")).toHaveLength(allowed);
      expect(f.read).toHaveBeenCalledTimes(allowed + Number(maxToolCallsPerTurn === undefined));
    }));
});

it("checks a child's narrowed grant, current tool policy and approval before dispatch", () =>
  withTempDir(async dir => {
    for (const needsApproval of [true, false]) {
      const results: string[] = [];
      const f: Awaited<ReturnType<typeof fixture>> = await fixture(dir, {
        needsApproval, fixtureCode: awaitInventory,
        async callAgent(_invocation, child) {
          results.push((await child!.callTool("outside", null)).status);
          results.push((await child!.callTool("read_inventory", null)).status);
          f.denyRead();
          results.push((await child!.callTool("read_inventory", null)).status);
          return "Synthetic checks complete.";
        },
      });
      const executionSnapshot = await admitEntry(f, awaitInventory);
      expect(await generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." }))
        .toMatchObject({ status: "completed", text: "Synthetic checks complete." });
      expect(results).toEqual(["error", needsApproval ? "error" : "ok", "error"]);
      expect(f.read).toHaveBeenCalledTimes(needsApproval ? 0 : 1);
    }
  }));

it("applies a developer-set tool deadline to a child inside a flow", () =>
  withTempDir(async dir => {
    const results: string[] = [];
    const f = await fixture(dir, {
      fixtureCode: awaitInventory,
      budget: { toolDeadlineMs: 35 },
      async read() {
        await delay(120);
        return { count: 3 };
      },
      async callAgent(_invocation, child) {
        results.push((await child!.callTool("read_inventory", null)).status);
        return "Child tool finished.";
      },
    });
    const executionSnapshot = await admitEntry(f, awaitInventory);
    expect(await generateHarness({ harness: f.harness, executionSnapshot, prompt: "Read inventory." }))
      .toMatchObject({ status: "completed", text: "Child tool finished." });
    expect(results).toEqual(["error"]);
    expect(f.read).toHaveBeenCalledOnce();
  }));
