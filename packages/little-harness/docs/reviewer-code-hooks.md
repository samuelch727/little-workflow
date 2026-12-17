# Pinned code hooks

Install `createHarnessCodeHooks(registry, options)` with the same
`createHarnessSnapshotRegistry()` instance you pass as `executionRegistry`.
Set `createHarness({ codeHooks, ... })` and pass a format 3
`HarnessCodeExecutionSnapshot` to `generateHarness` or `streamHarness`.
Use `codeHooks.snapshot()` to stamp admitted owner content and a compiled ESM
bundle. Serve immutable artifacts by `bundleHash` and recheck the installation,
revision, deployment and caller's authority in `assertCurrent`. The installation
supplies compiler, ABI, type and policy hashes. The adapter also binds actual
limits and the configured fallback switches into the corresponding policy hashes.

- `afterToolResult` sees only `{ tool, result }` for the selected enabled tool, with
  the result projected by the owner. It may additionally see
  `turn: { userMessage }` when the owner permits the latest user-authored text,
  it fits within 4 KiB, and the host provides fresh isolation for that invocation.
  The owner checks the replacement before delivery to the model.
- `beforeReply` receives only the projected `{ draftReply }`. One active filler can
  choose a name from its own list of distinct owner-declared choices. Return
  `{ output, value }` for a typed selection or `null` for approved ordinary chat.
  The host validates the value with the declaration's schema and authorization
  policy, then returns `{ name, kind, value }`. Pass a trusted `compileSchema` for
  your schema vocabulary. The adapter uses the registry's compiler when installed
  and falls back to Ajv 8.20.0 (JSON Schema draft 7) if the host supplies neither.
- Generate and stream expose the same `declaredOutput` on the completed result
  (`streamHarness().finished` for stream). Stream buffers the draft and emits
  `data-declared-output` for a typed presentation or text chunks for authorized
  chat. A `none` selection requires a null value and produces no UI data part.
- `HarnessCodeHookError.decision` is a `CodeFallbackDecision`. An unshaped result
  requires explicit owner opt-in and the same disclosure decision as normal
  delivery. A required shaper or a policy that would have redacted a value closes
  that path. A reply can fall back to owner-approved chat if typed output is
  optional. The trace records the code hash, duration, outcome and fallback reason.

The current SDK route supports read-only installed tools and the default text
loop, with presentation-only output. Applying a `document_edit` or executing
a `page_ui_tool` is a separate app action that requires live authorization and
a receipt. The pinned tool and hook profiles each qualify their own snapshot.
A hook snapshot uses the installed tool access policy when the same registry has
a code-tool installation. A version cannot combine these code surfaces. Hook turns with protected content
do not stage chat, spool tool results, or record model/tool payloads and hashes.
They require text-only input without durable replay, compaction, connectors,
persistent mounts, inbox or parked continuation. A code snapshot with no active
hook or result policy retains the ordinary loop. A format 1 snapshot remains valid.

Use a qualified `CodeRunner` for actual code. The host lends neither tool authority
nor credentials. Standalone and managed hooks default to a ten-minute ceiling.
An installed shorter wall or the remaining turn can end either invocation
earlier. CPU and memory enforcement depend on the host adapter. On
expiry the hook ignores late results and closes its handle. An adapter that cannot
confirm termination reports unconfirmed cancellation.

## Managed host authority

Signed format 2 hook versions can still rebuild and execute with their original format and pins.
The `runner` and `createFreshRunner` options use the hook ABI, which has no
sub-agent capability.
The hook's execution window includes the authority recheck immediately before
the runner and the full `CodeRunner.run()` call. If that adapter performs its own
authority I/O inside `run()`, that I/O also counts against the window.

A managed registry can opt in with `managedAuthority` in place of `runner` and
`createFreshRunner`. Set its `timeoutMs` to a finite per-operation budget
(1–10,000 ms). The SDK applies this budget to the hook's trusted host checks,
artifact lookup, and runner preparation and confirmation. During the run, the
turn's absolute deadline caps each phase. Admission uses the same per-operation
budget and the caller's cancellation signal.

1. `prepareRun({ bundle, entry, surface, fresh }, io)` checks live authority for
   the exact installation, deployment, version, bundle, principal and session
   before returning a single-use host invocation. Use independent isolation
   when `fresh` is true.
2. The invocation's `run(bundle, entry, input, deniedIO, limits, signal)`
   receives the projected input and its own execution deadline, bounded by the
   installed wall and the turn deadline. Forward this signal and deadline to the
   execution host. Keep slow authorization I/O in the trusted phases. The
   isolate receives only the projected input and the denied tool handle.
3. The invocation's `assertCurrent(io)` rereads live authority and verifies the
   exact binding used at preparation. Throw on refusal, revocation, or
   mismatch. The SDK still rechecks live registry and tool authority and
   applies the result policy before disclosure. Do not reuse a prior positive
   authorization decision.

Each `CodeHookHostIO` carries an absolute `deadlineAtMs` and an `AbortSignal`.
The registry and hook `assertCurrent`, hook `loadModules`, and installed code
tool `assertCurrent`, `authorize`, `mode`, and `classify` callbacks receive it
as their last argument. Managed capability authorization and catalog reads
receive the same fields on their context. Forward both through host I/O,
including through any RPC transport to its remote requests. The SDK closes each
signal at phase completion and discards results that arrive after cancellation
or expiry. The host authority budget is an installation setting and leaves
snapshot pins and runner limits intact.

## Synthetic inventory example

Run this as `inventory-hooks.ts` in a project with the SDK, AI SDK and Zod
installed. It uses a synthetic runner that returns fixture values without
evaluating the module text and a mocked model, so it needs no account or network.

```ts
import { createHash } from "node:crypto";
import { MockLanguageModelV3 } from "ai/test";
import { tool } from "ai";
import { z } from "zod";
import {
  createHarness, createHarnessCodeHooks, createHarnessSnapshotRegistry,
  generateHarness, virtualHost, type CodeRunner,
} from "@little-stack/harness";

const stamp = `sha256:${createHash("sha256").update("synthetic inventory v1").digest("hex")}` as const;
const source = [
  "export const shape = ({ result }) => ({ count: result.count });",
  'export const fill = () => ({ output: "stock_card", value: { count: 3 } });',
].join("\n");
const modules = { "inventory.ts": source };
const runner: CodeRunner = {
  async run(_bundle, entry) {
    return entry.export === "shape"
      ? { status: "ok", value: { count: 3 } }
      : { status: "ok", value: { output: "stock_card", value: { count: 3 } } };
  },
};
const inventory = tool({
  inputSchema: z.object({}),
  execute: async () => ({ count: 3, internalNote: "synthetic stock note" }),
});
const tools = { inventory };
const registry = await createHarnessSnapshotRegistry({
  runtime: stamp,
  tools: { inventory: { tool: inventory, implementationHash: stamp, effect: "read" } },
  envelope: {
    allowedTools: ["inventory"], requiredTools: [], defaultTools: ["inventory"],
    ownerRules: "Summarize only the inventory count.",
  },
});
const codeHooks = createHarnessCodeHooks(registry, {
  runner, loadModules: () => modules, assertCurrent: () => {},
  limits: { cpuMs: 10, memoryBytes: 1_000_000, outputBytes: 1_024 },
  toolchain: { compilerHash: stamp, compilerOptionsHash: stamp, runnerAbiHash: stamp, typesModuleHash: stamp },
  format3Toolchain: { compilerHash: stamp, compilerOptionsHash: stamp, runnerAbiHash: stamp, typesModuleHash: stamp },
  policy: { capabilityPolicyHash: stamp, fallbackPolicyHash: stamp, flowPolicyHash: stamp, limitsPolicyHash: stamp },
  tools: {
    inventory: {
      required: true,
      projectResult: () => ({ count: 3 }),
      authorizeResult: (value) => {
        const parsed = z.object({ count: z.number() }).safeParse(value);
        return parsed.success ? parsed.data : undefined;
      },
    },
  },
  declaredOutputs: {
    stock_card: {
      name: "stock_card", kind: "card",
      schema: { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false },
    },
  },
  reply: {
    requireTyped: true, projectDraft: (draft) => ({ text: draft.text }),
    authorizeChat: () => undefined, authorizeOutput: () => true,
  },
});

let step = 0;
const model = new MockLanguageModelV3({
  modelId: "synthetic-inventory",
  doGenerate: async () => {
    const first = step++ === 0;
    return {
      content: first
        ? [{ type: "tool-call", toolCallId: "lookup_1", toolName: "inventory", input: "{}" }]
        : [{ type: "text", text: "Three items." }],
      finishReason: first ? { unified: "tool-calls", raw: "tool-calls" } : { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 1, text: 1, reasoning: 0 },
      },
      warnings: [],
    };
  },
});
const base = registry.admit({ harnessFormat: 1, files: {}, system: "Check inventory." }).content;
const executionSnapshot = await codeHooks.snapshot({
  ...base, harnessFormat: 3,
  code: {
    files: modules, tools: [],
    shapers: [{ tool: "inventory", file: "inventory.ts", export: "shape" }],
    outputs: [{ file: "inventory.ts", export: "fill", outputs: ["stock_card"] }],
  },
}, { model, toolState: stamp, memorySnapshot: stamp }, modules);
const harness = createHarness({
  host: virtualHost(), model, tools, runtime: { bash: false },
  executionRegistry: registry, codeHooks,
});
const result = await generateHarness({ harness, executionSnapshot, prompt: "How many items?" });
if (result.status === "completed") console.log(result.declaredOutput);
// { name: 'stock_card', kind: 'card', value: { count: 3 } }
```
