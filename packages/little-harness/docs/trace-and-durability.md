# Trace and Durability

Little Harness records local trace events and can also write durable model/tool events for replay.

## Trace Files

With `localHost()`, session data is stored under `.little-harness/` by default:

```txt
.little-harness/
  sessions/<session-path-key>/
    session/            -> /session
    artifacts/          -> /artifacts (includes trace/ content refs and tool-results/)
    persistent/         -> /persistent checkout
    .agents/            -> /.agents (staged read-only skills under .agents/skills/)
    turns/
    workflows/          event stores of workflow runs started by this session's turns
    dynamic-workflows/  event stores of one-shot plans (when dynamicWorkflows is on)
    trace.ndjson
    status.json
  persistent/           local Persistent Dir sources
  locks/
```

`localHost()` sets `HarnessSession.dataDir` to the session folder, which is where workflow tools write
their run stores. A custom host that leaves `dataDir` unset gets `<cwd>/<sessionId>/workflows`.

Trace events use schema version `lh.trace.v2`. Disable persisted traces with `trace: false`; `onEvent` still receives callback events.

## HarnessEvent Envelope

`HarnessEvent` is the trace/callback event object emitted by `onEvent` and written to local `trace.ndjson` files.

```ts
type HarnessEvent<TEventType extends string = HarnessEventType> = {
  schemaVersion?: "lh.trace.v2";
  eventId?: string;
  sequence?: number;
  occurrenceId?: string;
  type: TEventType;
  sessionId: string;
  turnId?: string;
  stepId?: string;
  parentEventId?: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
};
```

Most consumers should key off `type`, `sessionId`, `turnId`, and `occurrenceId`, then read type-specific details from `metadata`.

| Field | Meaning |
| --- | --- |
| `schemaVersion` | Trace schema version. Local traces currently use `lh.trace.v2`. |
| `eventId` | Unique id for this emitted trace/callback event. |
| `sequence` | Monotonic sequence number within the local trace file. |
| `occurrenceId` | Correlation id for one model call, tool call, runtime command, or other logical occurrence. |
| `type` | Dotted event name such as `harness.session.started`, `harness.model.called`, or `harness.tool_call.failed`. |
| `sessionId` | Harness session id. |
| `turnId` | Current turn id for a `generateHarness` or `streamHarness` call. |
| `stepId` | Optional model step id for multi-step model/tool loops. |
| `parentEventId` | Optional parent event id for nested event relationships. |
| `timestamp` | ISO timestamp for when the event was emitted. |
| `metadata` | Event-specific details after trace redaction. Defaults to `{}` in validated local traces. |
 
Example trace event:

```json
{
  "schemaVersion": "lh.trace.v2",
  "eventId": "evt_abc123",
  "sequence": 3,
  "type": "harness.model.called",
  "sessionId": "chat_123",
  "turnId": "turn_abc123",
  "occurrenceId": "evt_model_call",
  "stepId": "step_1",
  "timestamp": "2026-06-10T12:00:00.000Z",
  "metadata": {
    "model": { "provider": "openai", "modelId": "gpt-5" }
  }
}
```

`metadata` shape depends on `type`. For example, model events include model/message/tool references, tool events include tool name/input/result references, file events include path and content/diff references, and persistent dir events include mount and commit details. Tool events also include `caller`; Runtime Tool Bridge calls made from `js-exec` use `caller: "runtime"`.

## Event Names

Generic harness events include:

- `harness.session.started`
- `harness.session.completed`
- `harness.session.failed`
- `harness.turn.continued`
- `harness.model.called`
- `harness.model.responded`
- `harness.model.failed`
- `harness.tool_call.started`
- `harness.tool_call.succeeded`
- `harness.tool_call.failed`
- `harness.runtime.command.started`
- `harness.runtime.command.succeeded`
- `harness.runtime.command.failed`
- `harness.runtime.command.denied`
- `harness.runtime.tier.escalated`
- `harness.runtime.tier.unavailable`
- `harness.runtime.usage`
- `harness.runtime.error`
- `harness.runtime.dispose.failed`
- `harness.file.created`
- `harness.file.updated`
- `harness.file.deleted`
- `harness.file.staged_from_message`
- `harness.file.staged_from_host`
- `harness.file.written_by_tool`
- `harness.artifact.created`
- `harness.filesystem.mounted`
- `harness.persistent_dir.loaded`
- `harness.persistent_dir.commit.started`
- `harness.persistent_dir.commit.succeeded`
- `harness.persistent_dir.commit.failed`

The `harness.runtime.tier.*` and `harness.runtime.command.denied` events appear
only under `tieredSandbox`. They record why a turn changed execution
tier (or refused to run a command) and are never part of the model-visible prompt
surface; commands themselves are traced identically whichever tier ran them.
`harness.runtime.dispose.failed` records a sandbox whose teardown
threw (error envelope under `metadata.error`); `little-harness doctor` counts it as
a failure.

Workflow harness runs add workflow-specific execute-step events.

### `outcome.reported`

`outcome.reported` is a **side-channel** trace event: a verdict written onto a run
after the fact by `reportHarnessOutcome`, `createHarnessOutcomeReporter`, or a Chat
SDK reaction. It is a valid trace event (and reaches `readLocalTrace`), but it is
deliberately not a `HarnessEventType` — it never enters the durable session log,
because an outcome is never an input to the run it describes. Its metadata carries
`status` (`"success" | "failure" | "partial"`), `source`, and the optional
`retracted`, `score`, `detail`, `reporter` (pseudonymous), `reportKey`, `stepPath`,
and `promptHash`. Aggregate them with `aggregateLocalOutcomes({ dataDir })` or the
`little-harness outcomes [session-id]` CLI.

## Trace Options

`trace.content.previewBytes` keeps its legacy name and runtime behavior: it bounds
UTF-16 code units (512 by default), with a dangling high surrogate removed at the
boundary. It is not a UTF-8 storage quota. `maxInlineBytes`, file/artifact storage
ceilings, and byte/hash metadata continue to use actual UTF-8 bytes. A preview does
not by itself prove that the full value was captured.

```ts
createHarness({
  host: localHost(),
  model,
  trace: {
    content: {
      previewBytes: 512,
      maxInlineBytes: 16 * 1024,
      captureReasoning: true,
      captureModelMessages: true,
      captureToolInputs: true,
      captureToolOutputs: true,
    },
    fileDiffs: {
      enabled: true,
      maxInlineBytes: 8 * 1024,
      maxBytesToDiff: 256 * 1024,
    },
    redaction: {
      paths: [],
      metadataKeys: ["apiKey", "authorization", "cookie", "token"],
    },
  },
});
```

Default redaction metadata keys include `apiKey`, `authorization`, `cookie`, `set-cookie`, `token`, `password`, and `secret`.

## Continuing A Turn After A Restart

A host with durable services saves a running turn's progress, so that a restart doesn't end the turn.
`unfinishedTurns({ harness })` lists the turns that never ended, and `generateHarness` or `streamHarness`
with `{ harness, session, continueTurn: turnId }` goes on with one from its last finished step: same
`turnId`, `runId`, budget and trace. No session log is needed.

- A saved model answer or tool result is used again. The model is asked again only for an answer that never came.
- An unfinished `read` tool, or one marked `repeatable(tool)`, runs again with the same `toolCallId` and `invocationId`.
- Any other unfinished tool doesn't run. The model reads that the call may or may not have taken effect.
- One run at a time has a turn. `HarnessTurnNotContinuableError` has the `reason`: `not_found`, `running`,
  `no_progress` (three continuations without a finished step or call) or `unsupported`.
- `discardTurn({ harness, sessionId, turnId })` forgets a turn that you don't want to continue.

The progress is the host's `durable.turnJournal`; `localHost` keeps it in `turn-journals/` in its data dir until
the turn ends. It holds the conversation, also when `trace.content` hides it, and never reaches an event or an
error message. The guide is
[Continuing After A Restart](https://little-stack.dev/docs/harness/v0.1.0-alpha/build-agents/continuing-after-a-restart).

## Durability Replay

Pass a session log (`sessionLog`) to `createHarness`, `generateHarness`, or `streamHarness` when model/tool calls should be replayable. The `HarnessSessionLog` contract and the durable event types come from `@little-stack/harness/events`; the ready-made stores and the remote client and server come from `@little-stack/harness/remote-session`. The root entry re-exports neither.

```ts
import { generateHarness } from "@little-stack/harness";
import type { HarnessSessionLog } from "@little-stack/harness/events";

const sessionLog: HarnessSessionLog = {
  append: async (event) => persistedEvent,
  priorEvents: async (query) => persistedEvents,
};

const result = await generateHarness({
  harness,
  type: "job",
  input,
  runId: "stable-run-id",
  sessionLog,
});
```

`inMemorySessionLog()` and `fileSessionLog({ path })` are ready-made
stores: they satisfy `HarnessSessionLog` directly and also back
`startSessionLogServer({ store })`.

The package ships ready-made sinks so the log can live outside the process:
`startSessionLogServer()` serves the append-only log over HTTP (optional
bearer auth; pass `fileSessionLog({ path })` as its `store` for
durability across server restarts) and `remoteSessionLog({ baseUrl })` is the
matching `HarnessSessionLog` client. A fresh process re-invoked with the
same `runId` resumes from the remote log alone. Appends are awaited before
the turn proceeds, and the client times out stalled requests (`timeoutMs`,
default 30 s) so a dead log service fails the turn instead of hanging it.
The same holds for the model and tool records written from AI SDK step and
tool callbacks, whose errors AI SDK itself ignores: a model tool call runs only
after its `harness.tool_call.started` record is acknowledged, and once such a
record fails the turn runs no further tool or model step and fails
(`generateHarness` rejects, and so does `streamHarness`'s `finished`). A failed
`harness.model.responded` record for the final step is retried once first.
Tool results that cross the remote log must be JSON-safe — they round-trip
through serialization on resume.

> **Not in this release:** Little Compute is not published under `@little-stack`.

`fileSessionLog()` is a single-process reference store. With its default
`sync: true`, an acknowledgement follows file fsync and parent-directory fsync;
a filesystem that cannot provide either operation fails the append closed.
Newline is the record commit marker. Restart tolerates and truncates only one
final unterminated fragment, while malformed complete records and per-run
sequence gaps reject replay. `sync: false` explicitly gives up crash-durable
acknowledgements. Use Little Compute's PostgreSQL store for multiple writers.

Replay matching depends on request hashes for model prompts and tool calls. Do not mutate prior events. Use a stable `runId` when retrying the same run.

Tool replay distinguishes the call origin:

- `caller: "model"` for provider-emitted tool calls.
- `caller: "runtime"` for tools invoked inside the just-bash JavaScript Runtime Tool Bridge.
- `caller: "code"` for workflow code-run tool proxy calls.

Runtime bridge calls include a durable argument envelope such as `{ type: "harness.runtime_tool.args", value: ... }` or `{ type: "harness.runtime_tool.no_args" }`. They also include a replay `scope` tied to the parent `bash` tool call id. This keeps repeated identical bridged calls inside different bash commands replayable without returning the wrong prior result.

Durable events are not the same shape as `HarnessEvent`. Durable replay stores payloads:

```ts
type DurableHarnessEventInput<TEventType extends string = HarnessEventType> = {
  type: TEventType;
  runId: string;
  appendIdempotencyKey: string;
  occurrenceId?: string;
} & (
  | { payload: Record<string, unknown>; payloadArtifactId?: never }
  | { payload?: never; payloadArtifactId: string }
);
```

The logical emitter chooses `appendIdempotencyKey` before transport. An
identical `(runId,key,digest)` retry returns the original persisted event;
different content conflicts. `occurrenceId` remains an optional causal group
and can be shared by several lifecycle phases, each with its own append key.
Persisted events add `canonicalRequestDigest`; use `payloadArtifactId` for
content too large to inline. Little Compute's injected Session-log adapter can
spool oversized payloads before append and resolve them after runner
replacement; Little Harness itself remains independent of that backend.

Built-in file writers allocate a fresh occurrence at each file-mutation call,
including byte-identical repeated writes, and share it across that mutation's
`harness.file.*`, written-by-tool, and Artifact projections. Remote adapters
using `createHarnessFileMutationEvents()` must provide the same stable identity
before transport retry; a content hash is not a mutation identity.
