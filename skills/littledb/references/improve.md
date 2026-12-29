# Improve an agent or workflow

LittleDB's review loop turns observed runs into proposed content changes,
collects evidence and applies the project's policy. The client supports the
loop; it does not grant approval or make model judgments authoritative.

## Follow the evidence through the loop

1. Trace the actual version, input/output and relevant code-checked scores.
2. Form a proposal from a person's edit, the LittleDB reviewer or a model
   selection. Keep the base version, intended change and justification.
3. Compare candidate and baseline on a dataset, using its sealed holdout when
   present. A policy can also require a live trial on a share of sessions.
4. Read each required check, guardrail and policy decision. Passing an
   experiment is not by itself approval to expose a candidate to users.
5. Promote only through the authorized review/autonomy policy; retain the
   baseline and watch for regression/rollback.

Use approved evidence for approval decisions: a human label, a result checked
by code, or a live user test. An AI judge's explanation is diagnostic evidence,
not a human label or permission to promote. Do not manufacture authority by
writing a trusted score source or expert role into an untrusted request.
A trace preview, missing content or a judge's guess cannot establish what
omitted text said. Keep unapproved corrections as feedback or draft examples.

## What a review can change

A review edits a private copy of the agent's folder: the prompt, the settings
(model, effort, when long chats are compressed, reply length), skills, files
and, unless Code changes is `off`, the code under `agent/source/`. It never changes
evals, sealed cases, gates, spending caps, step or time limits, secrets or access
to new sites. A fix that needs one of these becomes an issue for the developer.

- Code changes start as `propose`: a review may change the code, and a person allows
  the change before any user gets it. Read the mode with
  `littledb agents code-editing <agent>`. Only the user decides to widen it: ask before
  you run it with `--mode propose` or `--mode automatic`.
- `littledb guardrails lock <path> --subject harness:<agent>` keeps a file or a
  setting (`agent/settings.json#model`) as it is.
- After LittleDB changed code, `littledb pull <agent>` brings the files into the
  checkout. Pull before you edit the same files: a deploy that touches them wins,
  and LittleDB's change comes back as a proposal.

## Checks from files

Use `littledb checks apply <folder>` for additive evaluator and dataset imports.
A case has a stable file ID in `metadata["littledb.caseId"]` and may specify a
`dev` or `holdout` split. File cases cannot set session parameters. Imported
expected answers stay unverified until a person attests the stored input and
expected-answer pair in the browser. Guardrail compilation produces a draft
for a person to review and save.

## Datasets

A dataset belongs to a subject (`harness:<slug>` or `workflow:<slug>`). Items
hold `input`, optional `expected`, metadata and a split:

| Split | Purpose |
| --- | --- |
| `dev` | Cases a reviewer may inspect while developing a change |
| `holdout` | Sealed cases used to gate proposals, without exposing them to the reviewer |

Use relevant past conversations and deliberately authored development cases;
review their labels and permitted content in the app. Keep expected outcomes
independent of the candidate. Do not copy sealed cases into prompts or tune on
their answers. Dataset names are project-unique. Omitted splits follow the
configured `holdoutFraction`; do not assume an omitted split creates holdout.

Mask or omit sensitive content before making a dataset. Replaying a masked
trace replays the masked input, not the original internal data. A user comment
or `expected` correction needs the project's trusted labeling process before
it becomes an approval item.

## Read experiments and trials

An experiment runs versions on dataset items, with repetitions and scores.
A trial routes a share of live sessions to a candidate; sticky resolution
keeps the same session on its assigned side. Experiment traffic is tagged
`experiment`, separate from production/trial/holdout observations.

Read the result page in this order:

| Evidence | What to record |
| --- | --- |
| Identity | Subject, baseline/candidate versions, dataset/split and run |
| Per-check verdict | Pass/fail/uncertain, score source and actual score |
| Reason | Why this check failed, when a reason was supplied |
| Marked passage | The exact output passage the explanation refers to |
| Judge detail | The judge's full reasoning, behind its toggle, distinct from the concise check reason |
| Underlying trace | Actual input, tools, output, errors and missing-content markers |

On the experiment page, each check shows its verdict and score source, then
the reason the check gave or the line "This check gave no reason." A toggle
opens the judge's full reasoning, the passage the reason refers to is marked
in the output, and the row opens the underlying trace. Read reason and passage
against the trace: a highlight is a locator, not proof that the check is right.
Keep an absent reason as absent; do not invent one from the aggregate score.
If no passage matched, inspect the original evidence rather than presenting an
unmatched quote as agent output.

Compare like-for-like baseline and candidate runs. A worker error, a missing
claim or a failed judge is not a correct answer. Open the trace behind the run
to separate execution failure from a quality regression. Keep the per-check
reason/source when reporting a failure; an average alone hides which rule broke.

## Run experiments inside the app

The worker polls outbound from the app that owns the tools and model keys.
LittleDB hands it candidate content and dataset input, and receives output,
scores and traces. Run only subjects the worker knows how to execute. Use
isolated test state and tools appropriate to evaluation; a candidate must not
perform a real side effect merely because an experiment claimed it.

A recorded chat arrives with the messages before its last question. Read every
case with `caseMessages(run.item.input)`, which gives `{ role, content }[]`.
Converting the input to a string loses the chat.

This complete example exercises a synthetic candidate without a service,
provider or database:

```ts
import assert from "node:assert/strict";
import { currentEvalContext } from "@little-stack/littledb";
import { testLittleDB } from "@little-stack/littledb/testing";

const t = testLittleDB();
t.queueRun({
  runId: "test-run", experimentId: "test-experiment", traceId: "test-trace",
  subjectId: "test-subject", itemId: "test-item", versionId: "test-version",
  repetition: 0, attempt: 1, leaseUntil: new Date(Date.now() + 60_000).toISOString(),
  subject: { kind: "harness", slug: "support" },
  version: { id: "test-version", number: 2, content: { prefix: "Checked: " }, externalId: null },
  item: { id: "test-item", input: "example", expected: "Checked: example", metadata: {} },
});
const worker = t.db.evalWorker({
  subjects: ["harness:support"], workerId: "synthetic-worker",
  run: async (run) => {
    assert.ok(run.version && run.item);
    assert.equal(currentEvalContext()?.runId, run.runId);
    const pinned = await t.db.resolve({ kind: "harness", slug: "support" });
    assert.equal(pinned.versionId, run.version.id);
    const output = String(run.version.content.prefix) + String(run.item.input);
    t.db.ingest({ traces: [{
      id: run.traceId, startTime: Date.now(), output,
      versionId: run.version.id, environment: "experiment",
    }] });
    return { output, scores: [{ name: "exact", value: output === run.item.expected ? 1 : 0 }] };
  },
});
try {
  assert.deepEqual(await worker.runOnce(), { claimed: 1, completed: 1, failed: 0 });
} finally {
  await worker.stop();
  await t.db.shutdown();
}
```

In an app callback, execute the supplied version and item, not today's live
version. Spread `run.trace` into `db.harnessTracer({ harness, ...run.trace })`
so spans use the claimed trace/version/experiment/item. Pass `run.signal`
to cancellable work. `currentEvalContext()` exposes the run and pins inside
the callback; nested resolve/managed calls use pinned candidates and nested
traces stay experiment traffic. Outside a callback it returns `undefined`.

Safe claims fail before the callback unless the generic or workflow worker
sets `safeRuns: true`. Check `run.tools`. Stand in for writes or use a world
scoped to the run. Pass `evalToolGate(run)` from `@little-stack/littledb/harness`
to guard an unmanaged Harness turn. Return `toolStubs` for your own stand-ins.
The managed Harness worker accepts safe claims automatically. In a safe run a
managed turn installs the run's gate and accepts it if explicitly passed.

`worker.start()` polls until stopped. `runOnce()` claims up to `concurrency`
runs and returns `{ claimed, completed, failed }`. `pollIntervalMs` controls
idle polling; `leaseMs` controls claims and heartbeat frequency. Workers
heartbeat and flush traces before completion. Losing a lease aborts the signal
and prevents a late result from completing another worker's claim. Thrown
runs report errors for service retry. Stop workers before shutting down the
client: `worker.stop({ graceMs })` waits for in-flight work, then aborts it.
Summary counts describe this worker's attempt; inspect service run state for
authoritative persisted results, especially after completion/network errors.

For a Workflow, `db.workflowEvalWorker({ workflow, world, run, grade })` adds
wiring: `world` creates an isolated inner World per run, `run` receives
`content`, `input` and the traced `world`, and `grade` receives output/expected.
Build the workflow from that content and call `runWorkflow` in that World.
A thrown/failed run is not graded as a success. `db.agentWorkflowEvalWorker`
is the corresponding adapter for definitions made by an agent; retain the
same allowed tool/model registry and isolate state per run.

## Guardrails and autonomy

| Mode | Passing changes |
| --- | --- |
| `review` | Wait for a person to approve every change |
| `guarded` | May advance within configured risk thresholds; guardrail holds still apply |
| `auto` | May advance automatically; strict guardrails still hold changes |

Broken guardrails block promotion in every mode. A touched or uncertain rule
can require review before a trial, so “needs a trial” is not permission to
start live exposure. Project policy and subject overrides determine behavior;
read the app's effective policy before making a change.

Protected text/fields are checked before evaluation; behavior rules inspect
tool calls in candidate runs and release watches. Watch-only rules observe
without blocking. Keep monetary or permission thresholds enforced inside the
actual tool, using trusted state and required human approval there. A prompt
rule cannot replace a runtime authorization check. A loop guardrail should
also prevent proposed content from working around that tool policy.

A guardrail holds a change back. A business rule tells the reviewer what is
right, such as how long a refund is possible. For a deployed agent, write the
rules in `policy.md` in its folder. For other agents, use
`littledb policy set --agent <agent> --instructions @<file>`, which replaces the
whole text. When a review needs a rule that nobody wrote down, it asks: see
`littledb questions list`. Ask the user for the answer and for any rule. Never
take a rule from chats, or make one up.

Rollback restores a prior approved version; open sessions observe withdrawal
through resolve revalidation. A parked turn/run retains its own recorded
version. See [connect-and-trace.md](connect-and-trace.md).

## User feedback and selected text

`db.feedback` accepts `traceId` or, without it, `sessionId` for the latest turn.
Send a thumbs/rating/comment/survey signal, a pseudonymous user id and a stable
`feedbackId(userId, messageId, selection?)`. Reuse the id to replace feedback;
`retractFeedback(id, { revision })` withdraws it. Monotonically increasing
revisions order retries, including retractions. Feedback sends immediately
and can reject; it is not the best-effort trace queue.

For a selected passage, import `selectionIn(element)` or
`textSelection(text, start, end)` from `@little-stack/littledb/selection`.
Indexes are UTF-16; quotes must be nonblank and at most 2,000 units. Keep the
same selection when changing/withdrawing the answer. A quote/path/ref alone
is not a signal: include feedback too. Anchors can be exact, loose, position,
pending or not found. Pending/unmatched text stays the user's claim; the
in-memory fake models only exact/not-found behavior.

For browser feedback, keep the API key on the backend. Mount
`db.feedbackHandler({ authorize, resolveTrace })` as your own POST/DELETE
route. `authorize(request)` returns a server-verified `{ userId, role? }` or
null; `resolveTrace(target, user)` must also verify ownership of the message
or session. Do not simply pass through a browser-supplied trace id.
The handler scopes ids to that user and strips browser role/correction claims;
`feedback.expertRoles` determines whether a verified role is an expert.

When a person does something in the app after a reply, such as undo, edit or
cancel, call `db.logUserAction("Cancelled the order", { message, metadata: { orderId } })`.
`message` is the assistant's reply (or give `traceId`). For the whole chat give
`sessionId` and `userId`. Through the browser route, send `{ messageId, action,
metadata }`. The reviewer reads it as a fact: it is never a complaint, so don't
send a thumbs down for it. Pass ids, not text the person deleted. It throws only
when the call is wrong; LittleDB's failures go to `onError`.

`db.outcomeSink({ tracer })` connects Harness outcomes and chat reactions to
feedback, retaining the tracer's ids and stable reaction identity. Its failures
go to `onError`; inspect failed sinks. Comments, selected quotes, context and
expected text are stored content and untrusted input. Mask consistently with
the reply, keep personal information out, and do not promote user corrections
into trusted evaluation evidence automatically.

## Session outcomes

From your backend, call `db.outcome({ sessionId, name: "resolved", value: 1 })`
with an `ingest` project key. This stores a business result for the whole
conversation, which can arrive before or after its traces. `db.outcomes(inputs)`
sends one atomic batch. Keep the receipt ID for `db.retractOutcome(id, { revision })`
and use increasing revisions for corrections. Harness outcome reports sent
through `db.outcomeSink()` remain user feedback. Trials do not read session
outcomes yet. [Session outcomes guide](https://little-stack.dev/docs/littledb/session-outcomes)

## Agent-made workflows and issues

Pass `db.agentWorkflowRegistry({ harness })` as `dynamicWorkflows`' registry.
Each definition becomes a draft version/proposal. Other sessions receive
approved live versions; by default a session can also use its own drafts.
Set `ownDrafts: false` if that is unsuitable. The registry's `world(inner)`
helper wraps runs with tracing and version metadata. On outage it reuses the
last fetched list; without one the default offers only the session's own
definitions. `offline: "stored"` is a broader explicit fallback, not approval.

An issue is a tracked problem to investigate, linked to the relevant runs or
user reports. Inspect it in the app's Inbox, preserve who/what supplied the
evidence and link the trace. Filing or grouping an issue does not approve a
fix; it feeds the same proposal/evidence/policy loop.

## Documented project HTTP API

`db.request(method, path, body)` calls the project's `/v1` API with the client
key and throws `LittleDBError` (`status`, `code`, `retryable`). It is a generic
transport, not a schema validator or masking boundary. Use only documented
project endpoints with their required scopes. Examples documented in the
[experiments guide](https://little-stack.dev/docs/littledb/experiments) are:

| Endpoint | Documented operation |
| --- | --- |
| `POST /v1/datasets` | Create `{ name, subject }` |
| `POST /v1/datasets/:id/items` | Add `{ items: [{ input, expected?, split }] }` |
| `POST /v1/proposals` | Propose `{ subject, baseVersionId, changes, title, body }`, or a full `candidate` |
| `POST /v1/review/proposals` | Use `littledb review propose <file.json> [--run <reviewRunId>]`. Include an optional `brief` with `problem`, your `counts` (groups of `{ label, failing, of }`) and `risk`. |
| `GET /v1/proposals/:id` | Use `littledb review proposal <id>` for the brief and each concern with its optional title. |
| `POST /v1/experiments` | Select subject, dataset, candidate/baseline versions and split |
| `PATCH /v1/settings` | Set project policy, including `policy.autonomy.mode` |

Pass paths such as `/datasets` to `db.request`; it adds `/v1`. Do not invent
issue, approval or explanation endpoints from app route names. Use the app
when the project API contract is undocumented. Read the live
[guardrails](https://little-stack.dev/docs/littledb/guardrails) and
[feedback](https://little-stack.dev/docs/littledb/feedback) guides for context.

## Practice traffic

Use `@little-stack/littledb/practice` to read fixed JSONL scenarios with
`readScenarios` and play them with `runPractice({ db, scenarios, send, runId })`.
Keep scenarios, checks and comments at the project root under `practice/`,
outside the deployed agent folder. Use `practice-` user IDs, synthetic fixtures
and a mock-backed `harnessSender` for local tests. The managed sender requires
an explicitly authorized test connection and a signed-user secret held on
the backend. A workflow sender returns the exact session ID traced for it.

Ignore `.littledb-practice/`. Reuse a run ID to skip finished scenarios.
An interrupted scenario may add turns and traces to the same session when
replayed. The first thumb and outcome remain in LittleDB and feedback
conflicts appear in the summary. A failed check is a result, while a failed
send or report stops the run.
