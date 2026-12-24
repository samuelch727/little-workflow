# Execution snapshots

The source branch adds `createHarnessSnapshotRegistry()` and the per-call
`executionSnapshot` option. This is an opt-in, local SDK seam; it does not enable
control-plane admission, promotion, or deployment.
Existing calls without snapshots retain their current behavior. See
[Pinned code hooks](reviewer-code-hooks.md) for format 2 shapers and reply fillers.

Install actual AI SDK tools with canonical validators and fixed hook handlers in
code. The registry derives schema hashes from those validators, binds an owner
capability envelope, and admits JSON-only format-1 content. Candidate data may
select allowed tools and registered hook profiles, edit descriptions, and supply
bounded Markdown/data files. It cannot supply functions, validators or trusted
hash stamps. Use `ownerRules` for protected system text. `runtime` and
`accounting` identify owner-installed code; they are owner declarations, not
cryptographic attestation of arbitrary JavaScript closures. Numeric owner ceilings
are additionally bound into the runtime pin. Pass the same ceilings in
`createHarness`, or let the registry supply them.

```ts
import { createHarness, createHarnessSnapshotRegistry, generateHarness, localHost } from "@little-stack/harness";

const registry = await createHarnessSnapshotRegistry({
  runtime: INSTALLED_BUILD_SHA256, // "sha256:" plus 64 lowercase hex characters
  tools: {
    lookup_order: { tool: lookup_order, implementationHash: LOOKUP_BUILD_SHA256, effect: "read" },
  },
  turnLimits: { maxSteps: 8 },
  envelope: {
    allowedTools: ["lookup_order"], requiredTools: ["lookup_order"],
    defaultTools: ["lookup_order"], ownerRules: "Refunds require authorization.",
  },
  assertCurrent: async (snapshot) => checkCurrentPermissionAndInstallation(snapshot),
});
const admitted = registry.admit({ harnessFormat: 1, system: "Help with returns.", files: {} }).content;
const executionSnapshot = await registry.snapshot(admitted, {
  model, toolState: TOOL_STATE_SHA256, memorySnapshot: EMPTY_MEMORY_SHA256,
});
const harness = createHarness({
  host: localHost({ dataDir: ".little-harness" }), model,
  tools: { lookup_order }, executionRegistry: registry, runtime: { bash: false },
});
await generateHarness({ harness, session: "returns", prompt: "Help", executionSnapshot });
```

The first qualified route requires a concrete model and `bash:false`. Versions
with inline skills offer the immutable `load_skill` tool. Root references open
from exact pinned bundle bytes, without arbitrary filesystem reads or truncation.
On format 1 and 2 model turns, an unknown skill error can repeat names from the
turn's skill catalog, subject to the installed disclosure policy. A parked turn
can continue with any skill lookup results already saved in its conversation.
Generate and stream get independent per-turn tools, descriptions, files and hook
parameters. Selected `prepareStep` and `compaction` handlers may prune an ordered
subset of existing messages and restrict optional tools; they cannot change the
model or protected system text. `stopWhen` adds a stop. `turnLimits` hooks can
tighten step and cost ceilings. Harness ignores a legacy `deadlineMs` in hook
output and uses any deadline in the installed registry's `turnLimits`.
Per-call loop overrides and tool subsets are refused; put those decisions in the
admitted content/registered hooks before calculating the execution hash.

On format 1, 2 and 3 model turns, `triggers: true` and a session-bound
`PreparedTurn.triggerStore` add four host tools to the presented catalog.
The model can call `list_triggers` and `test_trigger` (reads) and, on live
turns, `set_trigger` and `remove_trigger` (writes). A test or shadow host
sets `triggerMode: "test"` to refuse both writes with `test_run`. These tools
stay outside the versioned tool selection and the reviewer code broker.

The managed SDK registry can install three optional capabilities. Pass its
`capabilityPins` as the `toolState` and `memorySnapshot` inputs to
`registry.snapshot` or `registry.codeSnapshot`. Keep `mcp` and `memory` off the
ordinary Harness config for snapshot turns. The existing configuration still
applies on calls without a snapshot.

- **MCP.** Install exact HTTPS operations, their canonical input and output
  schemas, read-only policy, alias and managed binding. The `schema` digest is
  over the canonical `{ inputSchema, outputSchema }` projection. Equip the host
  with the current policy catalog and the raw deployment-scoped managed gateway
  fetch. Snapshot turns require the gateway's preflight and response marker.
  They compare the catalog and invoke only a selected named read, with the
  gateway's existing sign-in and redaction policy.
  Runtime discovery, generic dispatch, unsupported sign-in, and writes or
  unknown effects remain refused.
- **Memory.** Use `db.memory.snapshotAttached()` to install an exact set of
  read-only attached layer definitions. Authorized data is fetched online and
  mounted in a private view for that turn. The selected `list_files`,
  `read_file` and `search_files` tools read that view. The ordinary session
  filesystem and commit path receive no memory bytes. File contents and
  revision receipts are separate from the execution pins.
- **Installed-tool human input.** Set `humanInput: { tool: false }` on the
  harness and register the same delivery binding and the authorized
  write-effect tools. Those tools can use durable `ask`/answer with current
  authorization. The model receives neither `ask_person` nor implicit task
  controls. The effective tool catalog must match the admitted selections.
  Existing installed-tool snapshots with a current installation guard can
  continue to use in-session `ask` without a delivery adapter.

The capability authorizer verifies the authenticated session, current
installation and operation-specific grants at use. The SDK calls
`authorize(context, uses)` once at each boundary of a turn: before memory is
opened and before what it holds is kept, right before a model call, before an
installed tool acts, before an MCP call is sent, before a tool's result is shown,
and before a continued turn shows an answer it had saved. `uses` lists everything that question covers: the turn,
each mounted memory layer, each enabled MCP operation and the use about to happen.
Answer all of them on one read made for that call, refuse if any is refused, and
never answer from a cache. The SDK keeps no answer and sets no time during which
one stays valid. An MCP session's opening messages carry nothing of the turn, so
the managed gateway checks the turn and the operation on each request itself.
MCP dispatch and result uses carry validated arguments as runtime data. The
disclosure uses must also cover previously visible results, including on resume.
On success the authorizer returns the same opaque scope identifier throughout that
logical turn. This identifier carries no credential and grants no access by itself. On cold continuation the
runtime checks the original scope and memory receipts before opening the model.
A missing or changed required binding or withdrawn grant fails closed.
Capability turns keep tool results out of ordinary session spools.

Bash, configured and dynamic workflows, task and workflow inspection tools,
Agent Groups, checkpoints, configured skills, typed input, arbitrary
persistent directories and late-bound connector catalogs remain refused.
Snapshot tools require a single JSON output with a preserving validator.

The saved logical-turn pin retains the exact snapshot across a promotion or a
client/host restart. A missing installation, changed state identity, modified pin,
or current permission/deletion/revocation veto fails closed. Supply current
checks through `assertCurrent` and the existing `beforeInvocation`; the snapshot
is not a durable grant. A successful owner hook runs only after its output is
checked. Catalog/file/tool/hook/warning events bind the execution identity and
hashes, never file bodies or argument/output bodies in their new metadata. A
parked tool has an uncertain effect receipt until it actually finishes. Existing
trace content and redaction options continue to govern the normal model/tool
events. Replayed effects are not dispatched again by this seam.

> `@little-stack/littledb` needs a LittleDB account. The LittleDB server is not open source. See [release status](https://little-stack.dev/docs/releases).

The portable contract is mechanically prepared from the approved standalone
artifact at source `3688a27d865e765e80bbd2807fb650d3974d6c0c`, manifest SHA-256
`99158a3a8fafb0c48de7c8ebb9d9154d4214082bbe7b1f4171e81b382198dc55`.
It contains no LittleDB runtime/service import. Build/typecheck/test verify the
reviewable vendored manifest and every text payload hash before generation; changed generated files are
refused rather than silently overwritten. Both packages run the same conformance
vectors. Updating the pin requires an explicit reviewed artifact update.

## Reviewer code in format 3

Install a `CodeToolInstallation` with `createHarnessSnapshotRegistry({ code, ... })`.
Supply the format 3 declaration and ABI pins in `code.format3.toolchain`
and a runner with `runFormat3`.
An owner can install the same managed MCP, memory and human-input bindings for
code-tool snapshots. The managed pins are part of the code installation policy.
Call `registry.admitCode(request)` to validate a `HarnessCodeVersionRequest` and
stamp the existing owner tool and hook definitions. `registry.codeSnapshot(content,
context)` pins the result. Pass that format 3 `executionSnapshot` to either
`generateHarness` or `streamHarness`. Format 1 uses `admit` and `snapshot`.

The request's `code.files` contains version-relative TypeScript sources. Its
`code.tools` entries name a file and export, JSON schemas, a finite list of raw
`calls`, and optional `hides`. Hidden raw tools leave the model catalog. The
broker still requires an enabled, installed tool, an owner grant, current
operation authority and a permitted effect. Required tools stay visible. Managed
MCP and memory reads also apply the capability authorizer at use. An
owner-approved visible read tool can serve as a raw fallback if its result
passes the code tool's output schema and current disclosure policy. Otherwise the
tool returns `CodeToolFailure` with a `CodeFallbackDecision` and no protected result.

The host supplies a `CodeRunner`, schema compiler and reviewed artifact loader.
The loader enforces the fixed import rules and checks that each requested entry is
exported from the matching compiled ESM. Source and artifact bytes are pinned
separately. Verification also checks the exact current installation and the host's
policy, model, toolchain and state pins. The host's `assertCurrent` and `authorize`
callbacks bind these checks to the authenticated principal, tenant/project,
deployment and session or evaluation claim and attempt. Each invocation gets an
expiring handle and an absolute deadline capped by the enclosing turn. Standalone
and managed code tools default to a ten-minute ceiling. The installer can set a
shorter wall. An authorized raw read fallback uses the remaining turn time and
the installed wall. The local format 3 runners pause the code wall during an
admitted agent wait once the guest has no runnable work. The owner’s turn
deadline and cancellation still apply. A turn without an absolute deadline retains a one-second
raw fallback ceiling. The host classifies the operation and destination. Live
broker dispatch is read-only.

Code policy pins commit to the effective wall. Fresh standalone code snapshots
pin the current default or the installer's explicit wall. Signed format 2
snapshots retain the legacy rebuild path, reader and ABI. With the
same standalone installation, a historical snapshot using the omitted
one-second default can still verify with its original exact policy pin and
runs with a one-second wall, subject to the earlier turn deadline. The same
rule applies to standalone hooks and their attached tool policy. Verification
reconstructs the historical policy from the current owner configuration and
checks the full identity and current authority. The digest identifies the
policy and carries no admission timestamp.

For a native-only managed format 2 snapshot, an installation can supply
`managedToolAuthority` when the capability authorizer checks the same live scope
as `assertCurrent`. The host prepares the exact code tool and confirms delivery in
separately bounded, cancelable phases. The prepared host checks current authority immediately before each
brokered read and after the read before returning its result to the runner. The
SDK applies the installed route policy and keeps its checks at model dispatch and
tool-result delivery. Installations with MCP, memory, human input, approvals,
registered hooks, logical-turn accounting or raw fallbacks prepare in one phase.
A direct model call can use a named installed human-input tool when the host
grants the call and classifies it as write. Its `ask` request, delivery and answer
use the managed capability authorizer. A parked `ask` reuses the snapshot
continuation and verifies its original scope and attached memory receipts.
Replay, shadow and workshop dispatch mutating or unknown operations only through
the host's synthetic or recorded stub. Durable session-log replay of a code snapshot
requires a qualified result and effect receipt adapter. The hook installation
handles shapers and fillers under its separate result and reply policy.

A format 3 tool or flow entry may list named `spawns` from `code.agents`.
The agent's tools must fit the entry's `calls` and the installed owner grant.
Declare `spawnsInline: true` to allow inline specs and tool-free `agents.generate`.
A format 3 `flow` names a single export with explicit `calls`. It receives the
turn's JSON input or latest user text and returns a draft reply. The installed
format 3 flow policy checks the live invocation and screens the reply before delivery.
The flow and tool brokers use the installed `ReviewerCodeAgentAuthority` for
scoped, metered agent dispatch and its journal. The host receives a separate
tool handle for each admitted child. Child tool calls use the turn’s tool
budget and the child’s live grant. The local code runner schedules parallel
branches in input order. The legacy format 2 step-list flow keeps its original
reader, executor and signed snapshot bytes.

For durable format 3 invocation continuation, set `code.format3.invocations`.
`createReviewerCodeInvocationStore(store, rootDir)` from
`@little-stack/harness/host` supplies this port for a durable JSON store with
atomic locking and durable writes. Both code tools and flows prepare the trusted
clock and branch seed before module evaluation. They pass the same inputs to
`ReviewerCodeInvocation.inputs` and `runFormat3`. Reopening requires the same
session, turn, origin run, invocation and tool-call identity, verified snapshot,
entry and checked input. If omitted, the invocation uses fresh, in-memory clock
and seed values.

The installed `ReviewerCodeAgentAuthority.open` returns an `authorityHash`
binding the principal, scope, effective grants and model binding. For a durable
invocation it also returns `dispatchOnce(operation, tools, claim)` and
`settle(binding, operation)`. The SDK checks current authority, reserves the
branch position and then calls the owner. The claim binds the invocation and
its exact operation fingerprint. Before any effect or charge, the owner
atomically claims the exact slot in its independent attempt ledger, keyed by
invocation and branch position. The owner compares the fingerprint and any
supplied absence fence, checks live authority and applies the parent monetary
limit, child budget and scoped tool grants. It records terminal evidence for
both results and dispatch refusals, including budget and authorization
refusals. An existing owner claim bars a second dispatch or charge.

`settle` checks current authorization and disclosure, then reads the matching
receipt from the owner ledger. It returns the ledger's
`ReviewerCodeSettlement` with its stable receipt ID and authorized value. The
lookup derives the receipt binding from its persisted record. The SDK invocation
store keeps fingerprints and receipt digests.

A prior SDK reservation starts with settlement lookup. If the independent owner
ledger can prove the exact slot was never claimed, `settle` can return
`ReviewerCodeDispatchAbsence` with an owner fence. The SDK may then call
`dispatchOnce` with that absence proof. The owner's atomic claim compares the
fence against the current empty slot, so concurrent resumes can dispatch at
most once. A confirmed SDK receipt always requires matching terminal evidence.
Missing or incomplete owner storage, a pending owner claim, a mismatched record,
and uncertainty about an effect all fail closed. The lookup performs no effects
or charges. Keep owner invocation identity and clock/seed binding across
restarts and use a durable ledger that distinguishes confirmed empty slots from
missing records or an unavailable ledger. A lost dispatch response alone never
proves absence.

After authoritative settlement, replay reuses the recorded child result and
continues with the same branch positions. The SDK checks that all recorded
positions were visited before releasing the draft.
The existing session-log replay gate still applies to `generateHarness` and
`streamHarness`. A managed host must supply its continuation and receipt producer
before enabling format 3 for those turns.

Use `import type` from `@little-stack/harness/code-types` in TypeScript modules.
The `harness.snapshot.code_run` trace event records the bundle hash, duration,
outcome and fallback reason when applicable. The normal Harness trace policy
still controls model and tool events.

Run the [synthetic stock tool example](examples/code-tool.mjs) from the source
checkout. It uses a model fixture and a runner stub that recognizes one reviewed
entry. The stub illustrates the `CodeRunner` port. A qualified isolation adapter
is required to execute candidate source.

```sh
pnpm --filter @little-stack/harness build
node packages/little-harness/docs/examples/code-tool.mjs
```

The example prints `There are 3 sample items.`
