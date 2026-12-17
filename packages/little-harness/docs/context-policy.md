# Experimental context policy

The plain SDK enables compression when you configure a policy object. Use
`contextPolicy: false` to disable an inherited policy.

| Field | Meaning | Default |
| --- | --- | --- |
| `compressAt` | A positive token count or a percentage from `"1%"` through `"100%"` | `"90%"` |
| `prepareAt` | A token count or percentage below compression, or `false` to turn early preparation off | Eight ninths of the effective compression point in tokens, rounded down |
| `keepRecentTokens` | Recent messages to keep verbatim alongside the current request and newest item | The smaller of 20,000 tokens and one quarter of the model window |
| `summaries` | Whether older messages may be summarized | `true` |
| `summaryModel` | `"same"` or a model ID selected by the host | `"same"` |
| `summaryInstructions` | Extra instructions under “Also keep” in both summary prompts, up to 4,000 characters | Omitted |
| `maxSummaryCostUsdPerChat` | Cumulative summary spending cap in USD | Uncapped |

A percentage needs a model context window from the host or a learned limit. When the
window is unknown, use a numeric `compressAt`. A threshold above the model window is
capped at the window. The output limit is optional and does not reduce the input budget.
Set `maxOutputTokens` on `createHarness`, in `turnOptions`, or on the call. The call wins.
The effective value is passed to the provider and context host. Execution snapshots reject
unversioned overrides.

Same-kind thresholds are checked when the policy is validated. When mixed units
convert to a prepare point at or above compression, preparation is disabled for that
request with reason `prepare_point_not_below_compress_point`. The default prepares at
about 80% of the window with the default compression point. The derived value is
computed at runtime, preserving hashes and checkpoints written by earlier SDKs.

## Model views

Generate and stream check context in each `prepareStep`, after application hooks and
inbox updates. Cold estimates use one token per three UTF-8 bytes. When a matching
provider measurement is available, an unchanged prefix uses its measured token count
and added content uses the cold estimate. Rewritten views use the measured input-to-byte
ratio for that request. Early preparation measures the request with its reusable
checkpoint applied. Spooled tool results contribute the file reference and preview
in that request. Both the compression threshold and the hard window use tokens.

The harness first trims older tool text. If more space is needed, it summarizes older
messages or drops them in whole tool rounds. The current user request, the latest
user message or tool round, and recent messages are kept for summarization. Pending
calls, approvals, system instructions, tool schemas and media stay available. When the
required input exceeds the hard window, large text parts keep both edges with a note
pointing to the full trace. The caller's canonical transcript stays intact. Media
is preserved by reference and is excluded from summaries and checkpoints.

Workflow can trim earlier completed results within its current task. Direct
`ai.generate` keeps the rendered task input and repair notes together and checks the
hard window before invoking its adapter.

## Summaries and recovery

The summary call receives a system message and a user prompt. It gets one reminder
if the first reply omits a required heading. Additional instructions are tag-escaped
and the headings stay fixed. An accepted summary is wrapped as untrusted historical
context. A reusable checkpoint can supply a previous summary for an incremental update.

The output bound is the smallest of the summary model's known output limit, room in
its window for the prompt and possible reminder, and half the estimated source
tokens with a 256-token floor on that last bound. The SDK's local path resets a
five-minute inactivity timer on each provider stream part. Host adapters should
apply the same inactivity limit and honor the caller's abort signal. The built-in
summary adapter requests `none` through the same provider mapping as ordinary
turns where supported. Anthropic's between-tools mode on Sonnet 5.5 skips upfront
thinking for these tool-free calls. Adaptive-only models with a shared output cap
can still spend part of that cap on thinking.

The host's `contextCompaction.forSession` supplies the model window, payment metadata,
checkpoint store and optional `summarize` adapter for the turn model. An optional
`summary: { model: ContextModel, summarize: ContextSummarizer }` supplies the
separately admitted model with its own limits and prices. The Harness tries that
model if selected and then the turn's model when the first fails or cannot fit its
request. The existing trim path handles a failed fallback. Each model has its own
attempt and reservation, and both count toward the session cap. The local SDK accepts
a concrete `contextSummaryModel` handle in Harness options or turn options.

The adapter receives `system`, `prompt`, `maxOutputTokens`, `reservedUsd`, `modelId`,
`providerId`, `trigger`, an attempt ID and an abort signal. A reminder shares
the attempt ID and reservation, and sets `reminder: true`. Stream the input as one user
message with tools disabled. Return measured input and output tokens and a settled cost
when available. For a priced model, the reservation covers both summary calls. An
unpriced model marked `paidBy: "key"` can summarize with a zero-dollar reservation and
records unknown cost as `null`. Stores should atomically admit one summary attempt
per session, run, trigger and role. Legacy attempts default to `blocking` and
`agent` for admission. The plain SDK can use the caller's concrete model and an
in-memory store when no host adapter is configured.

## Preparing a summary early

An in-turn step at the prepare point starts work when a reusable summary still
leaves enough context to prepare. The step continues while the summary runs. At
the compression point, a step can wait for the active preparation and reuse it.
The host can register the promise with
`background?: (work: Promise<ContextPreparationResult>) => void`.

Between turns, call `prepareContext({ harness, session, messages, reload, ...turnOptions })`
or `harness.prepareContext({ session, messages, reload, ...turnOptions })`.
The SDK builds the first request using the turn's options, system text, tools,
memory and preparation hook. It calls only summary adapters and emits no turn events.
The result is `{ prepared, reason?, beforeTokens, pointTokens, attemptId? }`.
The run ID is `prepare:<sourceRevision>`. The host can choose when to call it.
If preparation is already running, the call joins that work. Calling after a
turn-end save supplies the running in-turn summary with an authoritative reload,
so it can verify and commit against the saved generation.

For preparation, the store supplies `list()` and
`generation(sessionId): Promise<string | number | undefined>`. A between-turn
`reload: () => Promise<{ messages: UIMessage[], generation: string | number } | undefined>`
returns current canonical messages and their generation from one read. Return
`undefined` when the session was erased. Within a turn, the SDK can verify the
latest step view at the generation observed by that turn. A host can also supply
`readSource?: () => Promise<ContextSourceSnapshot | undefined>` on the runtime to
return the authoritative normalized request view and generation together. A host
can supply `inTurnGeneration` to vouch for a newer generation written by the same
turn's suffix saves. The latest live request must still match the summarized prefix,
system and tools, and the store checks the generation at commit.

An in-turn preparation checks the live step before reading canonical storage. If
a different turn reaches the compression point while an authoritative reload waits
for the session lock, the reload uses that waiting turn's mounted request builder.
The paired `reload` reads storage independently of the Harness turn lock.

Immediately before a prepared write the SDK checks the source prefix's hash and
calls `commit(checkpoint, actual, { verifiedGeneration })`. The store checks
that generation inside the write transaction and refuses every commit for an
erased session. If the generation moved, the SDK can repeat the prefix check once.
Attempts and checkpoints include `summaryModelId`, `summaryProviderId` and
`trigger` (`between-turns`, `in-turn` or `blocking`). A prepared checkpoint also
has `prepared: true` and a prefix. Attempts include `summaryRole` (`summary`
or `agent`). A prepared checkpoint keeps the projected prefix only. Each turn
combines that prefix with the live suffix.

LittleDB resolve carries optional `context.summaryModels.agent` and
`context.summaryModels.project` entries of the form
`{ id, paidBy, connection?, price?, limits }`. The host applies policy
precedence and admits the selected model before supplying the summary slot.

## Overflow and checkpoint reuse

On context overflow, Harness generate and stream can compress and retry the rejected
provider call once per turn. Later steps are eligible when the rejected step has emitted
no model output. Completed tool executions stay in the ongoing loop. Stream failures
after output begins are surfaced to the caller. When the provider states a limit, the
harness records it in the trace and through the optional store methods
`recordLearnedLimit` and `learnedLimit`. The learned window is scoped to the chat,
provider and model. An explicitly configured window still takes precedence on future
turns.

Checkpoints retain fingerprints for the canonical prefix, system text, tools, policy and
model. Exact-source replay can restore an existing model view. Progressive reuse requires
the same canonical prefix. Session-log hosts persist checkpoints, input measurements and
learned limits. The supplied store serializes writers in one process and requires the
host to enforce session exclusivity. Default SDK stores are bounded and in memory.
