# Experimental context policy

The plain SDK enables compression when you configure a policy object. Use
`contextPolicy: false` to disable an inherited policy.

| Field | Meaning | Default |
| --- | --- | --- |
| `compressAt` | A positive token count or a percentage from `"1%"` through `"100%"` | `"90%"` |
| `keepRecentTokens` | Recent messages to keep verbatim alongside the current request and newest item | The smaller of 20,000 tokens and one quarter of the model window |
| `summaries` | Whether the session model may summarize older messages | `true` |
| `maxSummaryCostUsdPerChat` | Cumulative summary spending cap in USD | Uncapped |

A percentage needs a model context window from the host or a learned limit. When the
window is unknown, use a numeric `compressAt`. A threshold above the model window is
capped at the window. The output limit is optional and does not reduce the input budget.
Set `maxOutputTokens` on `createHarness`, in `turnOptions`, or on the call. The call wins.
The effective value is passed to the provider and context host. Execution snapshots reject
unversioned overrides.

## Model views

Generate and stream check context in each `prepareStep`, after application hooks and
inbox updates. Cold estimates use one token per three UTF-8 bytes. When a matching
provider measurement is available, an unchanged prefix uses its measured token count
and added content uses the cold estimate. Rewritten views use the measured input-to-byte
ratio for that request. Both the compression threshold and the hard window use tokens.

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

The summary runs on the session model with only the provided system instructions and
user prompt. It has a 120-second deadline, an output cap of up to 8,000 tokens, and one
reminder if the first reply omits a required heading. The harness wraps the accepted
summary in a user-role message that identifies it as untrusted historical context.
A reusable checkpoint can supply the previous summary for an incremental update.

The host's `contextCompaction.forSession` supplies the model window, payment metadata,
checkpoint store and optional summary adapter. The adapter receives `system`, `prompt`,
`maxOutputTokens`, `reservedUsd`, an attempt ID and an abort signal. A reminder shares
the attempt ID and reservation, and sets `reminder: true`. Stream the input as one user
message with tools disabled. Return measured input and output tokens and a settled cost
when available. For a priced model, the reservation covers both summary calls. An
unpriced model marked `paidBy: "key"` can summarize with a zero-dollar reservation and
records unknown cost as `null`. Durable hosts should atomically admit one summary
attempt per run. The plain SDK can use the caller's concrete model and an in-memory
store when no host adapter is configured.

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
