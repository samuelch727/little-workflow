# Connect and trace

Connect an app where its tools already run. LittleDB receives traces and
selects versioned content; the app still owns execution, tools and data access.

## Start a project

```sh
npm create @little-stack@alpha my-app -- --template node --littledb --yes --install --verify
cd my-app
npx @little-stack/littledb@alpha login --project <slug>
```

Login goes to hosted LittleDB; add `--url <origin>` for another one. Setup adds the client and a managed
starter whose `agent.ts` names no model. The verification smoke injects a
keyless demo model; passing it proves local wiring, not service/model access.
A Node starter uses `agents/support`; a Next project with `src/app` can use
`src/agents/support`. Read generated `LITTLE.md` and `little-harness.json`.
Choose an available model and payer in the project before hosted use.

For an existing project:

```sh
pnpm add @little-stack/littledb@alpha
```

Add `@little-stack/harness@alpha ai@^7` for Harness execution/bundling and
`@little-stack/workflow@alpha` for Workflow. These are optional client peers;
plain tracing does not require them. Install the provider SDK your app uses.

## Create and close the client

```ts
import { littleDBFromEnv } from "@little-stack/littledb";

const db = littleDBFromEnv({
  dir: ".little-harness/littledb", // keeps unsent chats on disk; leave out where that is not allowed
  onError(error, context) {
    console.warn(context.operation, error instanceof Error ? error.message : "LittleDB error");
  },
});
try {
  const resolution = await db.resolve({
    kind: "harness", slug: "support", stickyKey: "synthetic-session",
    bootstrap: { system: "Answer clearly." },
  });
  console.log(resolution.mode, resolution.fallback);
} finally {
  await db.shutdown();
}
```

Set `LITTLEDB_URL` and `LITTLEDB_API_KEY` in the app's environment. With no URL,
`littleDBFromEnv()` is offline: resolve returns bootstrap, traces, scores, feedback and
session outcomes are not sent, and the SDK mounts no managed memory. For local folders use
Harness's `memory: { sourceDir }`. A URL with no API key is offline too: it warns
once, and `db.check()` throws `code: "no_key"`. `db.offline` is true in both cases.

For explicit configuration, import `createLittleDB` from the package root and
pass `{ url, apiKey }`; optional `fetch` selects your app's transport. Keep the
API key on the backend. `ingest` permits traces, scores and session outcomes; `resolve` permits
version resolution. The app preset holds both, and reads no chat. Make such a key with
`littledb keys create <name> --save-to .env.local`: it writes both variables to the file and
never prints the key. Next.js loads that file; plain Node needs `--env-file=.env.local`. An app that
doesn't load it runs offline without a warning, so prove the connection with `db.check()`.

For Harness memory, pass `db.memory.layers({ keys })` to
`createHarness` with the `db.managedHarness` turn hook. Supply `subject` for a
harness without that hook. Resolve keys from authorized backend context and
attach layers in LittleDB. Pass every verified key your application knows so new layers can
load on the next new turn. On servers with layer access, use the optional
`roles` callback to look up verified backend roles each turn. Return `[]` for
no roles and throw if the lookup fails. A browser, chat message or model
cannot grant access. For a custom host, call
`db.memory.attached({ subject, session, keys, roles })` with the verified
list when available and mount the returned memory
for one turn. The built-in memory skill carries each
layer's guide. A mounted layer's optional `copy` is an opaque reference for
equality comparisons. Cached files complete a delta only when the fresh
authorized response confirms the snapshot and matches the reference. For
older servers without `copy`, the SDK scopes snapshots to all supplied keys
and still requires fresh confirmation. The SDK requests a full load if it
cannot safely complete a delta. An outage yields no mounts.
For a memory page in the person's own app, call `db.memory.manage({ by })` on the
server with a key that has the `memory` permission: `layers`, `layer`, `notes`,
`personNotes`, `saveNote` (shared layers) and `removeNote`. The key opens every
person's notes, so check on the server who may see and change what, and pass
`user` to `removeNote` when people remove their own.
Use `groups` from authenticated backend state to select copies on `notes`,
`personNotes` and `saveNote`, in `handler` authorization and on `forgetUser`.
Include every separating group and layer key. A copy's `groups` is `{}` when
nothing keeps it apart. A chat's `layers` and `attached` still take `keys`.
To share an agent's layers with people's own coding agents, such as Claude Code
and Codex, serve an MCP server from the app: check who is calling, then
`addMemoryTools(server, db.memory.forPerson({ subject, person, roles, groups }))`,
with `addMemoryTools` and `memoryInstructions` from `@little-stack/littledb/mcp`.
The key needs `ingest` and never leaves the server.
Failed attached loads and stores report a `LittleDBError` through `onError` with
the HTTP `status` when available and a bounded `code`.
LittleDB sends newest-change-first note order when supported. `maxIndexBytes`
defaults to 8,000. The agent can use `search_files` over its mounted files in
either bash mode. Compatible servers let the client reuse text for revisions
it already holds. Loads without a listing use path order.

Set `onStore` on `layers()` or `attached()` to receive a `MemoryStoreReceipt` for each
writable store. Status is `saved`, `waiting`, `unchanged`, or `not_saved`.
On servers with layer access, Harness uses the load's `level`, `waits` and
`pinsWait` to explain review before the reply. Describe a change that waits
for a person as a suggestion. An agent's shared pin request still needs
approval even if the file's receipt says `saved`.
Files carry relative paths, `put` or `delete` operations, and revision IDs
when known. Waiting and unsaved changes report null revisions.
Unchanged stores have no files. Callback errors go to `onError`.

Traces and scores enter an in-memory, batched, retried, bounded queue. Delivery
errors go to `onError`, not the turn; invalid caller input can still throw.
`flush()` sends queued work; `shutdown()` flushes and stops the exporter and
plan uploads. It is a best effort, not proof every item arrived: inspect
`stats()` (`queued`, `sent`, `dropped`, and `saved` with a `dir`) and errors. Always
await shutdown in scripts and after stopping workers on service termination.

### When LittleDB is away

- A resolve waits 2 seconds in all, then falls back. `resolveTimeoutMs` changes it.
- `flush()` and `shutdown()` stop waiting once LittleDB has accepted no batch for
  5 seconds (`flushTimeoutMs`). The clock starts again only when LittleDB accepts
  a batch. It is not a limit on the whole wait.
- `dir` is a folder that holds the last live versions, and the runs, scores and
  feedback LittleDB has not taken, with what people wrote in them (after
  `redact`). Ask before you set it in an app that handles private data. Without
  it nothing goes to disk and unsent runs are dropped with a warning.
- Files stay until LittleDB takes or refuses them, and go only to the address and
  key they were saved with.
- `db.chats.deleteUser()` sends what waits, then erases; it throws while something
  still waits. When a person is erased another way or on another machine, empty
  the folder's `unsent` too.
- With a `dir`, `db.feedback()` may answer `waiting: true`: not recorded yet.
- `lastKnownFile` is gone. Passing it throws; use `dir`.

### Check the connection

```ts
import { littleDBFromEnv, LittleDBError } from "@little-stack/littledb";

const db = littleDBFromEnv();
try {
  const result = await db.check({ timeoutMs: 5_000 });
  console.log(result.ok, result.url, result.offline === true);
} catch (error) {
  if (error instanceof LittleDBError) console.error(error.code, error.message);
  else throw error;
} finally {
  await db.shutdown();
}
```

`check()` sends empty `POST /v1/ingest`, then empty `POST /v1/resolve/batch`, proving
`ingest` and `resolve`. It validates the response shapes, does not retry or flush,
and creates no project data; authentication may record key usage. Timeout is
per request. Offline returns `ok` with `offline: true`, proving no connection.
A `401` means wrong credential; a `403` names missing permission;
`unexpected_response` means something answered unlike LittleDB (possibly a
proxy/filter page). Network errors retain status `0`, code and a safe hint.
See [private-network.md](private-network.md) for connection diagnostics.

## Trace an existing AI SDK app

Keep the app's own AI SDK calls, authorization, deadlines, budgets, tool
policy and cancellation. Use its configured client and one turn per reply.
Only pass the returned telemetry to the calls that belong to that reply.

```ts
const support = db.aiSDK({ slug: "support", bootstrap: { system: instructions } });
const turn = await support.turn({ sessionId });
const result = await generateText({ ...options, instructions: turn.content.system, messages, telemetry: turn.telemetry });
```

AI SDK 7 also takes this telemetry on `streamText` and `ToolLoopAgent`.
AI SDK 6 uses `system` and `experimental_telemetry: turn.experimental_telemetry`.
Report errors with `turn.fail(error)` and rethrow them. In both versions pass
`onError: ({ error }) => turn.fail(error)` to `streamText`, because an error in
the middle of a stream reaches only that callback. In 6, use this
telemetry sequentially and never pass it inside tools because it lacks
call IDs. The optional peer does not change Harness or Workflow requirements.

Use opaque session IDs and `hashUserId` for an optional user ID. Store
`turn.traceId` with the reply and authorize feedback on the server. `db.feedback()`
rejects when LittleDB refuses it, and when it is away and the client has no `dir`:
catch that, so a thumb never breaks the app's page.
The words of a chat are sent, because LittleDB reviews them: tell the app's
owner, who tells the users. Mask sensitive data with `redact`. `captureContent:
false` on the agent or client sends structure and usage only, and LittleDB then
can't tell why a reply was bad. The root span holds the latest question and reply. Check the first
model span for history. Flush after the stream ends.

The optional `support.evalWorker({ safeRuns, answer })` tries versions on
recorded chats with the app's own `answer(messages, run)`. Pass `run.signal`
through. Set `safeRuns: true` only when the answer changes nothing outside the
test. Without it, only experiments made with `tools: "live"` run. See `recipes/connect-ai-sdk/worker.ts`.

## Trace a Harness turn without a service

This complete synthetic example uses a mock model and the in-memory client.
It writes only a temporary Harness directory and removes it afterward.

```ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockLanguageModelV3 } from "ai/test";
import { createHarness, generateHarness, localHost } from "@little-stack/harness";
import { testLittleDB } from "@little-stack/littledb/testing";

const t = testLittleDB();
const dataDir = await mkdtemp(join(tmpdir(), "trace-example-"));
const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};
const model = new MockLanguageModelV3({
  doGenerate: async () => ({
    content: [{ type: "text", text: "Synthetic answer." }],
    finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
  }),
});
try {
  const resolution = await t.db.resolve({
    kind: "harness", slug: "support", bootstrap: { system: "Answer clearly." },
  });
  const tracer = t.db.harnessTracer({ harness: "support", resolution, userId: "test-user" });
  const harness = createHarness({
    model, system: "Answer clearly.", host: localHost({ dataDir }), onEvent: tracer.onEvent,
  });
  await generateHarness({ harness, session: "test-session", prompt: "Say hello." });
  const traceId = tracer.traceIdFor("test-session");
  assert.ok(traceId);
  t.db.score({ traceId, name: "task_success", value: 1, source: "code" });
  await t.db.flush();
  assert.ok(t.traces.has(traceId));
} finally {
  await t.db.shutdown();
  await rm(dataDir, { recursive: true, force: true });
}
```

Each turn is a trace with root `turn`, `llm` spans for model calls and `tool`
spans for tool calls, plus timings and usage. Runtime usage events can add
`compute` (tier, provider, execution time and reported infrastructure usage).
A fixed `traceId` groups multiple turns beneath one root, as eval workers do.
`traceIdFor(sessionId)` names the latest turn; `traceIdForTurn(sessionId,
turnId)` names a specific one. Keep the id with each displayed reply for scores
and feedback. A trigger records how it began (`kind`, `source`, optional
`from`/`label`); avoid personal data in these fields.

The `userId` field is opt-in. `db.harnessTracer` accepts a static `userId` or
`userIdFor(sessionId)` for individually identified turns. A configured callback
takes precedence over the static value. Use the managed turn hook below when
the same session can run turns with different authenticated contexts.

## Managed prompt and model

Use `db.managedHarness({ slug, bootstrap, schema, models, resolveModel })` and
pass its `turnOptions` to `createHarness`. It resolves, applies the content,
traces the turn and supplies version metadata. Tools and data access stay in
code. A Zod `schema` bounds accepted content; incompatible content falls back
to bootstrap and reports an error. Bootstrap edits become proposals once a
version is live.

Return your app's own opaque ID for the person, the same value you give memory
as `person`. Read it from your server's authenticated session. Keep emails,
names, and browser-provided IDs out of the trace field. The backend decides
who each turn is for and authorizes access to the Harness session and any
parked continuation.

```ts
import { createHarness, generateHarness, resumeParked } from "@little-stack/harness";
import type { ManagedTurnLike } from "@little-stack/littledb";

type SupportContext = { userId: string };
const support = db.managedHarness({
  slug: "support",
  bootstrap: { system: "Answer clearly." },
  trace: { userId: ({ extraBody }: ManagedTurnLike<SupportContext>) => extraBody?.userId },
});
const harness = createHarness({ host, model, turnOptions: support.turnOptions });

async function runSupport(request: Request, prompt: string) {
  const session = await requireAuthorizedSupportSession(request);
  return generateHarness({
    harness, session: session.harnessSessionId, prompt,
    extraBody: { userId: session.user.id },
  });
}

async function continueSupport(request: Request, resumeId: string) {
  const session = await requireAuthorizedSupportContinuation(request, resumeId);
  return resumeParked({
    harness, resumeId,
    extraBody: { userId: session.user.id },
  });
}
```

The SDK trims callback values, caps them at 200 characters, and omits empty
values. A nonblank callback answer applies to the continuation's new trace,
including after a restart. The original trace keeps its original attribution.
A continuation without `extraBody` can reuse the parked turn's ID only when
the callback returns no ID without throwing and the same managed instance can
verify its saved continuation.

```ts
import { createHarness, localHost } from "@little-stack/harness";
import { testLittleDB } from "@little-stack/littledb/testing";
import { createModelResolver } from "@little-stack/littledb/models";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

const t = testLittleDB();
const resolveModel = createModelResolver({
  providers: { deepseek: () => () => new MockLanguageModelV3() },
  keys: { DEEPSEEK_API_KEY: "invented-test-placeholder" },
});
const managed = t.db.managedHarness({
  slug: "support", bootstrap: { system: "Answer clearly." },
  schema: z.object({ system: z.string().min(1) }), resolveModel,
});
const harness = createHarness({ host: localHost(), turnOptions: managed.turnOptions });
// No model call here; the resolver uses only the mock factory above.
await managed.turnOptions({ sessionId: "test-session" });
await t.db.shutdown();
```

In an app, replace the mock factory with an installed provider factory, such as
`createDeepSeek` from `@ai-sdk/deepseek`. `models` maps named code slots and wins
when content selects a slot. `resolveModel` handles a returned `provider/model`
and payer; see [models-and-provider-keys.md](models-and-provider-keys.md).

Default resolution caches a non-sticky answer for about 30 seconds and keeps a
sticky session's version up to an hour. Open sessions revalidate about every
30 seconds on a turn: promotions preserve the conversation; a withdrawn trial
or rollback can move it at that check. “Next turn” is subject to revalidation,
not an unconditional immediate push. Parked turns keep their recorded decision.

## Trace and resolve a Workflow

Wrap the app's World using `db.tracingWorld(localWorld({ dataDir }), {
workflow: slug, versionId })`, then pass it to `runWorkflow`. `resolution` can
replace `versionId` so version and trial/holdout tags stay aligned. The inner
World remains the authority for storage, recovery and replay.

For a keyless fixture, `virtualWorld` can use `InMemoryFs` from `just-bash`
(a test dependency). This example resolves content, runs a fixed tool-only
plan and verifies the trace without a database or native storage binding:

```ts
import assert from "node:assert/strict";
import { InMemoryFs } from "just-bash";
import { tool } from "ai";
import { z } from "zod";
import { defineWorkflow, runWorkflow, virtualWorld } from "@little-stack/workflow";
import { runTraceId } from "@little-stack/littledb";
import { testLittleDB } from "@little-stack/littledb/testing";

const t = testLittleDB();
const managed = t.db.managedWorkflow({
  slug: "test.echo", bootstrap: { prefix: "Checked: " },
  schema: z.object({ prefix: z.string() }),
});
try {
  const run = await managed.prepare({ stickyKey: "test-session" });
  const workflow = defineWorkflow({
    id: "test.echo", input: z.object({ value: z.string() }),
    tools: { echo: tool({
      description: "Return synthetic text.", inputSchema: z.object({ text: z.string() }),
      execute: async ({ text }) => ({ text }),
    }) },
    plan: { steps: [{ id: "echo", uses: "tool.call",
      with: { tool: "echo", args: { text: `${run.content.prefix}{{ input.value }}` } },
      output: { mode: "json", schema: true },
    }] },
  });
  const world = run.world(virtualWorld({ fs: new InMemoryFs() }));
  const result = await runWorkflow(workflow, { value: "example" }, {
    world, trigger: { kind: "api", source: "synthetic-test" },
  });
  await t.db.flush();
  assert.ok(t.traces.has(runTraceId(result.runId)));
} finally {
  await t.db.shutdown();
}
```

A run has a root span, child step-attempt spans and model/tool spans under the
step. Plans upload in the background by workflow slug and hash; `flush()` and
`shutdown()` wait for them too. A custom World lacking `readWorkflowVersion`
cannot recover a stored plan for upload when its draft event is unavailable.
`runWorkflow(..., { world, trigger: { kind: "api", source: "synthetic-test" } })`
records the entry point. Reuse one client for Harness and World wrappers to
retain parent trace/tool links for nested runs.

For versioned content, call `db.managedWorkflow({ slug, bootstrap, schema })`,
then `prepare({ stickyKey })`; build the workflow from `run.content` and execute
with `run.world(innerWorld)`. For a workflow exposed as a Harness tool, import
`versionedHarnessWorkflow` from `@little-stack/workflow` and pass the managed
source and content-to-workflow builder. It builds per version, persists the
run's content/version pin and resumes that version. A missing required pin
fails instead of substituting today's live version.

## Capture and masking

Harness `trace.redaction.metadataKeys` masks matching fields; content switches
can omit tool inputs/outputs, model messages and reasoning. `captureContent:
false` on a tracer, managed trace option or tracing World sends structure and
numbers. It is not anonymization: ids, errors and existing Workflow step paths
can still identify data. Choose pseudonymous ids and nonsensitive item keys.
Storage-limited Harness copies are marked unavailable, not complete evidence.

`createLittleDB({ redact })` and `redactStrings` provide synchronous
content masking after Harness redaction, before queueing/sending. It withholds
an item on failure; it cannot alter structural ids, usage or score values.
It does not cover resolve, plan uploads, workflow definitions, managed memory
or `db.request`. See [private-network.md](private-network.md) for boundaries.

Test version changes, trials and outages with `testLittleDB()` using `setLive`,
`startTrial`, `rollback`, `setDown` and a fresh `connect()` client. Inspect its
`requests`, `traces`, `spansOf` and `scores`. Each score ID returned by
`db.feedback()` identifies a stored score in that test server's `scores` map.
These in-memory checks do not certify a hosted service.
See the live [Harness](https://little-stack.dev/docs/littledb/harness) and
[Workflow](https://little-stack.dev/docs/littledb/workflow) guides.
