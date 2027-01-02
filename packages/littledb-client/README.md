# LittleDB client

LittleDB records what your agent does, scores its replies, and helps you test a better version
before people get it. This package connects your app to it. It has two parts:

- **The client**, `createLittleDB()`, that your server calls.
- **The `littledb` command**, for your terminal and your CI.

> You need a LittleDB account. The LittleDB server is not open source, and this package does not
> install it. See the [release status](https://little-stack.dev/docs/releases).

## Install

You need Node.js 22 or newer.

```sh
pnpm add @little-stack/littledb@alpha
npx @little-stack/littledb@alpha login
```

To deploy agent folders, also install `@little-stack/harness@alpha` and `ai@^7`. To deploy
workflows, add `@little-stack/workflow@alpha`.

## Connect an agent

This records each reply of an AI SDK agent and runs the instructions that are live in LittleDB:

```ts
import { createLittleDB } from "@little-stack/littledb";
import { anthropic } from "@ai-sdk/anthropic";
import { streamText } from "ai";

const db = createLittleDB({ url: process.env.LITTLEDB_URL!, apiKey: process.env.LITTLEDB_API_KEY! });
const support = db.aiSDK({ slug: "support", bootstrap: { system: "Answer briefly." } });

// For each reply. Your app makes sessionId: it is the ID of the chat.
const turn = await support.turn({ sessionId });
const result = streamText({
  model: anthropic("claude-sonnet-5-5"),
  messages,
  instructions: turn.content.system,
  telemetry: turn.telemetry,
});
```

The guides on little-stack.dev explain each step:

| Your agent uses | Guide |
|---|---|
| The AI SDK | [Connect an agent you have](https://little-stack.dev/docs/littledb/connect-existing-agent) |
| Little Harness | [Connect a Harness agent](https://little-stack.dev/docs/littledb/harness) |
| Little Workflow | [Connect a workflow](https://little-stack.dev/docs/littledb/workflow) |
| Another framework | [Connect other frameworks](https://little-stack.dev/docs/littledb/connect-other-frameworks) |

New to the words? Read [Messages, chats and IDs](https://little-stack.dev/docs/littledb/messages-and-ids).

## When LittleDB is away

Your app keeps working when LittleDB does not answer. Runs and scores are sent in the background and
never throw. `resolve` gives the last answer it had, and then the version in your code. Call
`await db.shutdown()` before the process exits, so that what is waiting gets sent.

A resolve answers after 2 seconds in all (`resolveTimeoutMs`). `flush()` and
`shutdown()` stop waiting once LittleDB has accepted no batch for 5 seconds (`flushTimeoutMs`). The
clock starts again only when LittleDB accepts a batch, so this is not a limit on the whole wait.
What is left is dropped, unless you set `dir`:

```ts
const db = createLittleDB({ url, apiKey, dir: ".little-harness/littledb" });
```

The folder holds the last live versions, and the runs, scores and feedback LittleDB has not taken,
with what people wrote in them (after `redact`). They stay there until LittleDB takes or refuses them, and go
only to the address and key they were saved with. When you erase someone, empty the folder's
`unsent` too.

The rest of this page is the reference for the package.

## Use the command behind a proxy

The `littledb` CLI automatically uses `HTTPS_PROXY` / `HTTP_PROXY` (or
`https_proxy` / `http_proxy`), including URL credentials, and honors `NO_PROXY` /
`no_proxy` for internal hosts. This requires Node.js **22.21.0+ or 24.5.0+**.
An explicit `NODE_USE_ENV_PROXY` value is preserved; otherwise the CLI restarts
once with it enabled, preserving piped chat input. Percent-encode reserved
`@`, `:` and `/` characters in proxy usernames and passwords. `--verbose` prints
the safe request cause chain.

For company HTTPS inspection, trust your company CA with
`NODE_EXTRA_CA_CERTS=/path/company-ca.pem`, or use
`NODE_OPTIONS=--use-system-ca` on a Node version that supports system CAs.
See Node's [enterprise network configuration](https://nodejs.org/learn/http/enterprise-network-configuration).
This automatic startup applies to the CLI; apps using `createLittleDB` configure
their own transport or Node proxy environment.

## Use the client behind a proxy

Set these variables **before starting Node** when the app uses the built-in `fetch`:

```sh
export NODE_USE_ENV_PROXY=1
export HTTPS_PROXY=http://synthetic-user:password@proxy.example:8080
export NO_PROXY=localhost,.internal.example
export NODE_EXTRA_CA_CERTS=/path/company-ca.pem
node app.mjs
```

Environment-proxy support requires **Node 22.21.0+ on the 22 line, or 24.5.0+**.
Percent-encode `@`, `:`, `/` and spaces in proxy credentials. `NO_PROXY` deliberately
bypasses the proxy for listed hosts. `NODE_EXTRA_CA_CERTS` adds the company CA when
HTTPS is inspected; `NODE_OPTIONS=--use-system-ca` uses the system trust store on
supported Node versions. Expired or mismatched certificates need their dates or
names corrected. On older Node, pass a proxy-aware `fetch` to `createLittleDB({ fetch })`.
The app controls its transport; the library does not restart it or replace its dispatcher.

Check the connection at startup when you want an explicit failure:

```ts
const result = await db.check({ timeoutMs: 5_000 }); // optional AbortSignal: signal
console.log(result.url); // API base ending in /v1
```

`check()` sends `POST /v1/ingest` with `{}`, then `POST /v1/resolve/batch` with no items.
It proves that the key can send runs (`ingest`) and ask which version to run (`resolve`)
from a JSON object for ingest and a JSON object with an `items` array for resolve. A key
made "For an app" holds both, and reads no chat. An intercepted page or
an unexpected response shape rejects with `code: "unexpected_response"`, preserving
the HTTP status and giving URL/proxy/filter guidance without printing the body.
A wrong key rejects with HTTP 401; LittleDB's `forbidden` error names the missing permission. Without `resolve`, the
app runs its own prompt. It creates or changes no project data;
authentication can update the key's usage records and last-used time.
The timeout applies to each request. Checks never retry, flush queued items or affect
the resolve breaker. The offline client returns `{ ok: true, offline: true, url }`
without a request; with a URL but no key it rejects with `code: "no_key"`.

Connection failures keep `LittleDBError.status === 0`, `code` (`network` or `timeout`),
and the original `cause`. The new readonly `problem` and `hint` give safe diagnostics:
`proxy_unused`, `proxy_auth` (407), `proxy_refused` (other CONNECT status),
`proxy_unreachable`, `tls`, `unreachable` or `unknown`. Messages include the deepest
bounded cause and an actionable hint when known; timeouts include the duration.
A custom `fetch` or an intentional `NO_PROXY` bypass is never called `proxy_unused`.
If proxy opt-in is set but DNS still fails for the LittleDB hostname itself, the
hint explains that Node reads proxy variables only at startup. Set them before
starting Node, rather than in an application-loaded `.env` file or a runtime assignment;
use Node 22.21+ on the 22 line, or 24.5+.
Messages and hints strip URL credentials and the API key. The original `cause` is
retained for inspection; use the safe message/hint for logging.

## Resolve: which version to run

```ts
const resolution = await db.resolve({
  kind: "harness",
  slug: "support-desk",
  stickyKey: sessionId, // the same session always gets the same side of a trial
  bootstrap: { system: SYSTEM_PROMPT, model: "fast" }, // becomes version 1 when nothing is live
});
// resolution.content is what to run; resolution.versionId goes on the traces.
```

`resolution.mode` is `live`, `trial` (this key is in a trial of a candidate) or `none`.
`resolution.fallback` is set when LittleDB could not answer: `last_known` or `bootstrap`.

### Let LittleDB hold the model

A harness's model can live in LittleDB instead of your code: each version may name one as
`provider/model` (`deepseek/deepseek-flash`), and `resolution.model` says which runs (the
version's, the agent's setting, or the project's default) and who pays (`key`: your provider key,
no fee; `credits`: LittleDB credits through its model gateway). Switching models is then a new
version, tested like any fix, with no redeploy.

```ts
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createModelResolver } from "@little-stack/littledb/models";

const support = db.managedHarness({
  slug: "support-desk",
  bootstrap: { system: SYSTEM_PROMPT }, // no model in code
  resolveModel: createModelResolver({ providers: { deepseek: createDeepSeek } }), // keys from process.env
});
const harness = createHarness({ host, turnOptions: support.turnOptions }); // no model here either
```

A model paid with your key and no key set fails the turn naming the variable (`DEEPSEEK_API_KEY`);
it never falls back to credits. A slot from `models` still wins over LittleDB's model.

A parked turn keeps the model decision it started with, including the `provider/model` id,
`paidBy` and source. On continuation, `resolveModel` reconstructs that model from the saved
decision without asking LittleDB for the latest version or project model. Promotions, fresh
clients and another park do not change it. Keep `resolveModel` configured when resuming a turn
that used it; a missing resolver or invalid saved descriptor fails the turn. A new pin also
records when no resolved model was used, so adding a resolver later does not replace its code
model or named slot. Older named-slot pins remain usable; an older prompt-only pin without a
saved model decision cannot safely resume through `resolveModel` and is refused.

## Trace a harness

When Harness marks an optional copy `captured: false` because of a declared storage limit,
the tracer emits `{ unavailable: true, reason: "storage_limit", ... }` instead of its preview.
Only metadata attributes carry that preview. A later known segment cannot make the omitted
part of the same turn complete. This covers known storage-limit omissions; it does not load
ordinary captured artifact references or qualify partial captured previews as full evidence.
Evidence consumers must apply their own missing-content admission rules.

```ts
const tracer = db.harnessTracer({ harness: "support-desk", resolution, userId });
const agent = createHarness({
  model,
  system: resolution.content.system,
  onEvent: tracer.onEvent,
  // Harness previews default to 512 UTF-16 code units; previewBytes is the legacy option name.
  trace: { content: { previewBytes: 65_536 } },
});
await generateHarness({ harness: agent, session: sessionId, prompt });
db.score({ traceId: tracer.traceIdFor(sessionId)!, name: "task_success", value: 1 });
```

Each turn is a trace: a root `turn` span with the user message and the answer, an `llm` span
per model call (prompt, response, token usage with cache reads and writes split out, so
LittleDB can price it) and a `tool` span per tool call. The trace also carries `compute`: the
execution tier the turn reached (`tier-0`, the emulated shell over the session folder, or
`next-tier`, a real execution environment), the provider, the time commands were running and
what the sandbox said it cost, from the harness's `harness.runtime.usage` event; LittleDB
measures the Tier 0 share and the infrastructure cost per turn from it. Pass `traceId` to put
every turn of a session in one trace instead, each turn a child of a root span; an eval worker
does this. `captureContent: false` sends only structure and numbers.

The tracer queues a running root span as a standalone turn
starts and updates it once the user's input is known. Model and tool spans are
queued as running with any captured input, then updated with their result,
usage or error. Refused model tool calls produce one error span. Steps that
finish within the same ingest batch can appear already complete.

### A session, start to finish

The turn's trace says how the turn started: `trigger` (`{ kind, source?, from?, label? }`) comes
from the harness's `trigger` option, which the schedules runner, the chat and email connectors,
the agent server and the REPL set for you (`{ kind: "message", source: "whatsapp", from }`,
`{ kind: "schedule", source: "<schedule id>" }`). A workflow run that a tool call started (an
`asHarnessWorkflow` tool, or an agent-made workflow or one-shot plan) is its own trace with
`trigger: { kind: "harness", sessionId, turnId, toolCallId }`, the turn's session, and
`parentTraceId` / `parentSpanId` pointing at the turn's trace and that tool call's span. A sub-run
points at its parent run's trace (`trigger: { kind: "workflow", runId }`). Use one `createLittleDB`
client for the tracer and the tracing World, so the run finds a turn trace id you set with
`traceIdFor`.

## Choose a memory environment

On a LittleDB server with memory environments, your backend can load attached
layers from a test environment using a project key with `ingest`:

```ts
const db = littleDBFromEnv();
const memory = db.memory.layers({ subject: "support", environment: "staging" });
```

The explicit `environment` overrides `LITTLEDB_MEMORY_ENV` read by
`littleDBFromEnv()`. Omitting both selects production. Names must match
`[a-z0-9][a-z0-9._-]{0,62}`. Invalid values fail when the client starts or
when the layers are declared, respectively. The trace environment tag and
hosted agent branch assignments remain independent.

## Select a memory copy

Use a server that supports memory groups. Pass `groups` from your backend to
`db.memory.manage()` methods `notes`, `personNotes` and `saveNote`, to
`db.memory.forgetUser` and in the handler's `authorize` result. Copy metadata
uses `groups` too. Include every group that keeps the copy apart. Use `{}`
only when there are none. A layer's `keys` still describe the layer.

## Work with memory documents from the CLI

On a server with memory document routes, use `littledb memory documents list <layer>`
to find document IDs and `littledb memory documents show <file>` for the current
metadata. `<file>` is the memory file ID (`mfile_…`). For a specific copy, repeat
`--group name=value` on `list`, `pull` and `add`, for example
`--group customer=acme --group team=sales`. The document commands accept `--env <name>` and `--project <slug>`.
The default environment is production.

`littledb memory documents get <file> --out <path>` saves one verified original.
Omit `--out` to save it in the current directory using the memory ID and the original's
extension, when available. `littledb memory documents pull <layer> --out <folder>`
saves the selected shared copy's originals in a new folder. Its `manifest.json` records
each original name, memory path and ID, listed revision, SHA-256, and local filename.

The read commands use the selected credential throughout. They require project read
access and honor the layer's opening restrictions. LittleDB audits admins-only opens. The cell
binds each ticket to the current revision when it issues the ticket and rechecks access
and that revision during download. The CLI validates the size and SHA-256 against the
metadata it read. A denied request, expired ticket, or mismatched original fails the
command. Run it again to read current metadata.

Use `littledb memory documents add <layer> <path>` to keep a local original in a
shared copy. The default memory path matches the web app's naming rule.
For example, `Rate sheet Dec 2026.pdf` becomes `rate-sheet-dec-2026.md`, and
`價目表 2026.xlsx` becomes `價目表-2026.md`. An empty normalized stem becomes `document.md`.
Use `--memory-path <path>` for a different relative path and `--summary <text>`
for a one-line description. Select a copy with `--group` as for `list`.
`littledb memory documents replace <file> <path>` keeps the memory path and text
and replaces its original. LittleDB binds the current revision when the request
starts, or uses the exact ID passed through `--revision <id>`.

Both writes require a saved terminal sign-in with project write access. The browser
shows the exact layer, copy, environment, path, filename, media type, byte count,
SHA-256, and current revision or vacancy. One approval lets the requesting terminal
upload that file once. With `--no-wait`, a ready approval uploads immediately and
a pending approval prints the browser link and exits. Repeat the same command
with the same sign-in and file to resume or retrieve a result that is still live.
The normal approval lifetime applies.

The existing upload limit is 25,000,000 bytes. The CLI recognizes common filename
extensions and defaults to `application/octet-stream`. Use `--content-type <type>`
to set the media type.

To save a waiting Review original, use `littledb memory changes document <change>
--path <path>` with `LITTLEDB_SESSION_TOKEN` from a person who can decide the change.
Use `--suggestion <id>` to select a specific current suggestion and `--out <path>`
to choose a new local file. The CLI checks the reported byte count. Waiting edit
metadata has no SHA-256, so the receipt returns `sha256Verified: false`.

## Send memory roles from your backend

With a server that supports layer access, pass `roles` to
`db.memory.layers({ subject, keys, roles })`. Like `keys`, this is a callback
that runs each turn. Look up roles from your authenticated session, return
`[]` for no roles and throw on a failed lookup. A custom host can pass the
verified list to `db.memory.attached()`. For a managed agent, sign the list
with `signUserToken` from `@little-stack/littledb/agents/server`.

Never accept a role from browser context, chat or model output. Role names
match `[a-z0-9][a-z0-9._-]{0,62}` and are readable by the token holder.
Omitting roles preserves the previous wire format. See
[Roles and layer access](https://little-stack.dev/docs/littledb/memory#roles-and-layer-access).

## List a project's groups

Run `littledb groups` with project read access to see the names sent in signed
user tokens, in project order. A name appears with the first production chat
that carries it. Each line shows whether the group keeps things apart or only
sorts, what it is inside and the last value seen.

Admins can use `littledb groups add <name>`, `littledb groups set <name>` and
`littledb groups order <name> <name> ...`. For example, `littledb groups set team
--keeps-apart --inside customer` describes a team within a customer. These
settings don't change memory, spending or access. A terminal sign-in can't
run `littledb groups delete <name>` successfully. Delete in the browser.
`littledb groups open customer our-own` asks an owner in the browser to let
reviews of the shared agent read your own company's chats. `close` ends it.
`littledb groups adopt company acme` gives what an app saved before it signed
`company` to that one company, after an admin says yes in the browser.
Use `--project <slug>` to select a project, `--json` for the original response
and `littledb groups --help` for all options.

## See what each customer costs

Sign what a person belongs to as `groups`, and LittleDB keeps them on every charge. The names are yours:

```ts
const token = await signUserToken(secret, { user, connection, groups: { org: "acme", plan: "pro" } });

const spend = await db.spend({ by: ["org", "user"], from: "2026-12-01", to: "2026-12-31" });
// spend.rows[0]: { key: "org=acme&user=amelia", groups: { org: "acme", user: "amelia" }, usd: 5.71, ... }
```

`littledb spend --by org --csv` does the same in a terminal. See
[Spend by group](https://little-stack.dev/docs/littledb/managed-agents/spend).

## Share memory with coding agents

`db.memory.forPerson({ subject, person, roles, groups })` opens an agent's memory layers for one
signed-in person of your app: `list`, `read`, `save` and `remove`. A save is refused when somebody
else changed the note in between. `addMemoryTools(server, notes)` from `@little-stack/littledb/mcp`
puts them on your own MCP server, so people's own coding agents, such as Claude Code and Codex, share
what they learn. Your server checks who is calling, and keeps the key. See
[Share memory with coding agents](https://little-stack.dev/docs/littledb/memory#share-memory-with-coding-agents).

## User feedback

What users say about a turn (a thumbs up or down on a message, a rating, a comment, a survey)
goes to LittleDB as scores with source `user`, next to your judges' scores. LittleDB's reviewer
reads the complaints, and trials and the release watch hold back or roll back a version users
are clearly less happy with (`policy.feedback`). There are three ways in.

**From your backend**, with the turn's trace id:

```ts
import { feedbackId } from "@little-stack/littledb";

await db.feedback({
  traceId, // the turn the message came from (below)
  userId: hashedUserId, // pseudonymous, never an email
  id: feedbackId(hashedUserId, messageId), // send again to change the answer
  thumbs: "down",
  comment: "Didn't say when I'd get my money",
});

// An end-of-conversation survey: no trace id, the session's latest turn.
await db.feedback({
  sessionId,
  userId: hashedUserId,
  id: feedbackId(hashedUserId, `survey:${sessionId}`),
  survey: "csat-v1",
  answers: [
    { question: "resolved", value: true },
    { question: "ease", value: 4, scale: 5 },
    { question: "reason", choice: "too slow" },
    { question: "anything_else", text: "..." },
  ],
});

await db.retractFeedback(feedbackId(hashedUserId, messageId)); // the user took it back
```

`feedback` is sent at once, not queued, and throws `LittleDBError` (or `TypeError` for feedback
it can tell is invalid: it needs `traceId` or `sessionId`, and thumbs, a rating, a comment or
answers). A rating runs from 1 to `scale` (2..10, default 5); a comment is at most 4000
characters. The key needs the `feedback` scope (least privilege) or `ingest`.

**What people did.** An undo or a cancelled order says a lot about a reply, but it isn't an
opinion. Log it, with any JSON that helps, and LittleDB's reviewer sees it apart from complaints:

```ts
// `message` is the assistant's reply as your app has it. LittleDB finds the turn and the person.
await db.logUserAction("Undid a saved memory", { message, metadata: { memoryId } });

// About the whole chat. Two people can have a chat with the same id, so say whose it is.
await db.logUserAction("Exported the chat", { sessionId, userId: hashedUserId });
```

It never fails your app's own work: when LittleDB can't take it, `onError` hears about it.

**The turn's trace id.** Right after a turn, `tracer.traceIdFor(sessionId)` is its trace; keep it
with the message you show (in the AI SDK, in the message's `metadata`). From a turn id, which
every harness event carries, `tracer.traceIdForTurn(sessionId, turnId)` gives the same id
(`turnTraceId(sessionId, turnId)` unless you gave the tracer `traceIdFor` or `traceId`). With
neither, send `sessionId`.

**From the browser**, through a route on your own backend, so the browser never sees the key:

```ts
// app/api/feedback/route.ts (Next.js); any framework that speaks Request/Response works.
const handler = db.feedbackHandler({
  // Your session check. null answers 401. This userId is stored; one in the body is ignored.
  authorize: async (request) => {
    const user = await currentUser(request);
    return user === undefined ? null : { userId: hash(user.id) };
  },
  // Optional: the browser sends your message id; you name the turn (and check it is theirs).
  resolveTrace: async ({ messageId, sessionId }, { userId }) =>
    messageId !== undefined ? await traceOfMessage(messageId, userId) : sessionId === undefined ? null : { sessionId },
});
export { handler as POST, handler as DELETE };
```

```ts
// In the browser:
await fetch("/api/feedback", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ messageId: message.id, thumbs: "up" }),
});
await fetch(`/api/feedback?id=${encodeURIComponent(message.id)}`, { method: "DELETE" });
```

The handler takes the same fields as `db.feedback` plus `messageId`. To log what the person did, send
`{ messageId, action: "Undid a saved memory", metadata: { memoryId } }`. It answers 401 without a
user, 415 without a JSON content type, 413 over 16 KiB (`maxBodyBytes`), 400 for invalid
feedback and 404 when `resolveTrace` returns nothing. Ids are scoped to the user: an `id` (which
defaults to `messageId`) is sent as `feedbackId(userId, id)`, so one user cannot replace or
withdraw another's answers, and your backend can rebuild the same id. LittleDB's own errors are
answered with a short message of the handler's own (details go to `onError`).

**Chat reactions and harness outcomes**, with no code of your own: give the outcome sink to a
Chat SDK connector's reactions, or to `reportHarnessOutcome` / `createHarnessOutcomeReporter`:

```ts
chatSdkConnector({ /* ... */ reactions: { sinks: [db.outcomeSink({ tracer })] } });
await reportHarnessOutcome({ session, status: "failure", detail: "Wrong refund amount.", sinks: [db.outcomeSink({ tracer })] });
```

| Outcome | Feedback |
| --- | --- |
| `success` / `failure` | thumbs up / down |
| `partial` | a rating of 3 out of 5 (0.5) |
| `score` between 0 and 1 | a rating on 1..5 instead (the exact score stays in `metadata.outcome.score`) |
| `detail` | the comment |
| `reporter` | the user id (reactions use `anon_<16 hex>`) |
| `reportKey` | the stable id: a changed reaction replaces the earlier one |
| `retracted: true` | withdraws it, unless the same person has since reacted the other way |
| `turnId` | the trace the tracer wrote for that turn; with no turn, the session's latest trace |

Every outcome goes under one score name, `thumbs` (`feedbackName` to change it), so a stream of
outcomes is one signal. Pass the `tracer` that traced the sessions so its trace ids are used. The
sink never throws: a failure goes to `onError` and is counted by the harness as a failed sink.

User ids should be pseudonymous (LittleDB stores them with each score). Comments are stored as
text and shown to LittleDB's reviewer as untrusted data, never as instructions.

### Feedback on part of a reply

Import the browser helper separately; it has no Node dependencies. Keep the same `selection`
when changing or withdrawing an answer:

```ts
import { selectionIn } from "@little-stack/littledb/selection";

const selection = selectionIn(replyElement);
if (selection !== null) {
  const response = await fetch("/api/feedback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messageId, selection, thumbs: "down", tags: ["factual"] }),
  });
  const result = await response.json(); // result.selection?.anchor
}
```

To withdraw it later, reuse the saved `selection`:

```ts
if (selection !== null) {
  await fetch("/api/feedback", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messageId, selection }),
  });
}
```

The helper reads text nodes in document order, skips `data-feedback-ignore` subtrees, and trims
padding while adjusting its UTF-16 `start`/`end` indexes. Collapsed, blank and outside ranges,
and quotes over 2,000 UTF-16 units after trimming, return `null`. Pass a `Range` as the second
argument to use a saved selection.
`textSelection(text, start, end)` works without a DOM; invalid indexes, blank passages and
quotes over 2,000 UTF-16 units throw `RangeError`.

From your server, send the same first-class fields:

```ts
import { feedbackId } from "@little-stack/littledb";

await db.feedback({
  traceId, userId: hashedUserId,
  id: feedbackId(hashedUserId, messageId, selection),
  selection, thumbs: "down", tags: ["factual"], expected: "The corrected passage.",
  role: signedInUser.role, // from your server's session
});
```

Each highlight has a stable id based on `quote`, `start`, `path` and `ref`; an omitted selection
keeps the existing whole-reply id. `selection` needs a `quote`, JSON-pointer `path`, or app-defined
`ref`; quote context (`prefix`/`suffix`) and offsets are optional. A selection alone is not a
feedback signal: include thumbs, a rating, a comment or survey answers too. Tags are up to 10
reason codes of 1–50 characters, trimmed and deduplicated; `expected` is up to 4,000 characters.

**Role comes from your server.** Return `{ userId, role }` from `authorize()`; the handler ignores
body `role` and always strips browser `metadata.role` and `metadata.correction`, even if the
server returns no role. Other metadata is kept. The project's `feedback.expertRoles` decides
which roles are experts; other users' `expected` remains feedback, not an automatic test item.

The result's `selection.anchor.status` is `exact` for a literal match, `loose` for a normalized
match, `position` for an offset match, `pending` while the target is incomplete, or terminal
`not_found` when a finished target has no match. Pending/unmatched quotes remain the user's
words, never verified agent output. Path/ref-only selections have no anchor. The local fakes
simulate only `exact` and `not_found`, not the engine's pending lifecycle or normalized matching.

The handler forwards `selection.anchor`, `stale` and `revision`: a stale POST is `200`, an applied
one `201`, and a conflicting revision `409`. Send `revision` on DELETE too, in its JSON body or
with `?id=...&revision=...`, to keep retries ordered. The browser sends its original message/id
and selection; the handler scopes them to the authorized user.

Selected quotes, context and expected text are stored content, like comments; treat them as
untrusted user data and avoid putting personal information in them.

## Mask what is sent

After Harness `trace.redaction` and content switches run, the client’s optional
synchronous `redact` hook sees each trace, span, score, feedback request and
eval completion before queueing or sending. It also works
with `littleDBFromEnv({ redact })` and `testLittleDB({ redact })`. Offline never calls it.

```ts
import { littleDBFromEnv, redactStrings } from "@little-stack/littledb";

const db = littleDBFromEnv({
  redact: redactStrings((text) => text.replace(/[A-Z][12]\d{8}/g, "[id]")),
});
```

The hook receives `{ kind, value }`, may edit its owned `value` or return a new value,
and must return that value synchronously, even after an in-place edit. Returning nothing
withholds the item (`redaction not_json`). Keep it fast: it runs on the app’s path. With redaction
enabled, the client projects known contract fields, materializes incoming JSON once
(as normal serialization does, including `Date`/`toJSON`), and copies before and after
the hook. The hook sees the resulting text. A separate comparison snapshot stays
untouched. Only independently owned admitted JSON is queued, merged, sent and retried;
later caller or hook mutations cannot change it. Without `redact`, existing copy and
serialization behavior is unchanged.

Only the following fields are content and may change:

| Kind | Content fields |
| --- | --- |
| Trace | `input`, `output`, `metadata`, `trigger.from`, `trigger.label` |
| Span | `input`, `output`, `attributes`, `error.message` |
| Score | `comment`, `metadata` |
| Feedback | `comment`, `expected`, `metadata`, `answers[].text`, `selection.quote`, `selection.prefix`, `selection.suffix` |
| Eval completion | `output`, `error`, `scores[].comment` |

Every other field is structure and must retain its presence and value. This includes
ids and parent links, `sessionId`, `userId`, slugs, names, kinds, types, statuses,
sources, labels, tags, roles, `survey`, model/provider, timestamps, usage/cost/compute,
the other trigger fields, `error.type`, ratings, answer `question`/`value`/`scale`/`choice`,
selection `start`/`end`/`path`/`ref`, and completion worker/attempt/trace identities and
score names/values/labels. Answer and score entry counts and order stay fixed.

`redactStrings(fn)` visits every string value **and object key** inside content, at any
depth. Its context is `{ kind, path, key }`; `path` is an array of the original property
names and array indexes, and `key` is true for an object key. For example, to leave keys
alone, use `redactStrings((text, { key }) => key ? text : mask(text))`. If you mask keys,
keep replacements distinct, such as `redactStrings(text => text.replaceAll("A123456789",
"[person-1]").replaceAll("B223456789", "[person-2]"))`. Colliding keys withhold the item.

Numbers and booleans are not strings, so the helper leaves them as given. Use Harness
`trace.redaction.metadataKeys` to remove entire fields such as numeric salaries. Structure
is not masked: use pseudonymous ids and avoid putting personal data in structural fields.
Unknown contract fields are not sent with redaction enabled. Returned data must be plain
JSON: no getters, functions, serializers, class instances, cycles or non-finite numbers.
An object property with `undefined` is omitted.

Caller input is validated before the hook: invalid traces, spans and scores keep their
existing `Error` and `operation: "ingest"`; invalid feedback keeps its `TypeError` and
validation message. The hook is not called for these items.

A throwing/async hook, invalid returned JSON/schema, key collision or structural change
withholds the item. Replacements must still meet field limits: an empty `comment` or a
`selection.prefix` longer than 64 characters withholds the item (`redaction invalid`). Queued items increment `stats().dropped` and report `onError` with
`operation: "redact"`; other batch items can still send. Feedback rejects before any flush
or request. A worker reports only its original claim identities and the fixed error
“LittleDB withheld this run because redaction failed.” and counts the run as failed.
Errors identify the kind and the item’s structural `id` when present, with fixed diagnostics (`threw`, `async`, `not_json`, `invalid`, `changed`,
`key_collision`) and known structural field names, with no content payload, hook message or cause.
Catch inside your hook to debug its own exception. Promises/thenables are never awaited;
rejections from native promises returned by an async hook are suppressed.

Mask both output and selection text consistently. A selection that cuts through a masked
value may not anchor. If masking renames a content key named by `selection.path`, the
selection reports not found: the path is structural and is not rewritten. Offsets are
also unchanged. A masked input replays as the masked text in experiments.

This boundary does not cover `resolve` (bootstrap, schema and session id/sticky key),
workflow plan uploads, agent-made workflow definitions, managed memory, or `db.request`.
`sessionId` and `userId` are sent as given,
and numbers and other structural fields are outside string masking.

```ts
import { testLittleDB } from "@little-stack/littledb/testing";

const t = testLittleDB({
  redact: redactStrings(text => text.replaceAll("A123456789", "[id]")),
});
t.db.ingest({ traces: [{ id: "test-turn", startTime: Date.now(), input: "A123456789" }] });
await t.db.shutdown();
if (JSON.stringify(t.requests).includes("A123456789")) throw new Error("Unmasked test ID");
```

## Trace a workflow

```ts
import { localWorld, runWorkflow } from "@little-stack/workflow";

const world = db.tracingWorld(localWorld({ dataDir }), { workflow: "lending.preapproval", versionId });
await runWorkflow(preapproval, input, { world });
```

The wrapper is still the inner World (reads, artifacts and recovery go to it); it also sends
each run as a trace: the run is the root span, each step attempt a child, and model and tool
calls sit under the step that made them. A model call's span holds the step's resolved prompt.
Pass `runWorkflow(..., { trigger: { kind: "webhook", source: "stripe" } })` to record how a run
started; `sessionId` on the World is only an override of the session a harness tool call gives.

### Let LittleDB improve a workflow

Keep each step's prompt and model slot in the version's content and build the plan from it.
LittleDB's reviewer can then change one step's prompt or model, and the change is judged as a
prompt or model change (medium or low risk) rather than a new workflow:

```ts
const bootstrap = {
  steps: {
    classify: { model: "fast", prompt: "Classify this message: {{ input.message }}" },
    reply: { model: "fast", prompt: "Reply to the customer. Category: {{ steps.classify.output }}" },
  },
};
const resolution = await db.resolve({ kind: "workflow", slug: "support.triage", bootstrap });
const config = resolution.content as typeof bootstrap;
const triage = defineWorkflow({
  id: "support.triage",
  models: [model(haiku, { id: "fast" })],
  plan: {
    steps: [
      { id: "classify", uses: "ai.generate", with: config.steps.classify, output: { mode: "choice", values: ["refund", "other"] } },
      { id: "reply", uses: "ai.generate", needs: ["classify"], with: config.steps.reply, output: { mode: "text" } },
    ],
  },
  // input, output...
});
const world = db.tracingWorld(localWorld({ dataDir }), { workflow: "support.triage", resolution });
const result = await runWorkflow(triage, input, { world });
db.score({ traceId: runTraceId(result.runId), name: "resolved", value: 1 });
```

Adding, removing or rewiring steps, or changing a schema or tool, stays a workflow change (high
risk), which waits for a person by default.

## Declared input and output shapes

Declare an `output` on a Harness input type, or an output on a Workflow. LittleDB
uses that JSON Schema to compare revisions and check the value your code returns.
For example, `Output.array` describes the returned array, with the provider's
`elements` wrapper removed. When the code declares an input schema, that travels
with the output shape.

The Harness turn span and Workflow run span include the schema hashes on every
traced execution. A one-turn output override uses its own hash and is identified
as an override. Shape hashes are sent even with `captureContent: false`.
The SDK uploads schemas over the same LittleDB connection in the background.
Clients using the same URL and project key share uploads within the process.
If an upload fails, the next sighting retries it. `flush()` and `shutdown()`
wait for queued uploads.

Managed Harness turns and managed Workflows send declaration hashes at resolve.
`versionedHarnessWorkflow` supplies the workflow declaration from the bootstrap.
For direct calls to `managedWorkflow.prepare()`, pass the authored definition as
`workflow` on `managedWorkflow` or on the `prepare` call. The workflow you
actually run supplies the hashes for its run span. The CLI includes declarations
from the local Harness and its workflows in a deployment's manifest.

Use `littledb check [folder]` to compare those declarations with production.
The command reports each input and output as same, compatible, breaking, or
unknown and lists field paths and any affected tests or evals. Pass the same
`--name` you use with `deploy` if your agent's deployed name differs from its
folder name. In CI, add `--fail-on-breaking` to exit with status 1 when a
comparison is breaking.

## Agent-made workflows behind review

With `dynamicWorkflows`, an agent can turn recurring work into a workflow with
`define_workflow`. Give it a LittleDB registry and every definition becomes a draft version
with a proposal in LittleDB. A turn offers only approved (live) versions, plus the drafts the
session made itself (`ownDrafts: false` turns that off).

```ts
import { dynamicWorkflows, localWorld } from "@little-stack/workflow";

createHarness({
  // ...
  dynamicWorkflows: dynamicWorkflows({
    registry: db.agentWorkflowRegistry({ harness: "support-desk" }),
    world: (run) =>
      db.tracingWorld(localWorld({ dataDir: run.dataDir }), {
        workflow: run.handle,
        origin: run.kind === "defined" ? "agent" : "planner",
        harness: "support-desk",
        versionId: (run.metadata?.littledb as { versionId?: string } | undefined)?.versionId,
      }),
  }),
});
```

When LittleDB cannot be reached, the registry offers the last list it fetched; with none,
only the session's own definitions (`offline: "stored"` offers every stored one instead).

## Run experiments in your app

LittleDB plans experiments (a candidate version against a dataset); your app runs them, since
it owns the tools and the model keys:

```ts
const worker = db.evalWorker({
  subjects: ["harness:support-desk"],
  concurrency: 2,
  run: async (run) => {
    const tracer = db.harnessTracer({ harness: "support-desk", ...run.trace });
    const answer = await runMyAgent(run.version!.content, run.item!.input, tracer.onEvent);
    return { output: answer, scores: [{ name: "task_success", value: grade(answer, run.item!.expected) }] };
  },
});
await worker.start(); // until worker.stop(); or worker.runOnce() in a script
```

A worker heartbeats its claims, flushes each run's trace before completing it, and completes a
run that threw with its error so LittleDB can retry it.

`run.tools` is `"safe"` or `"live"`. Set `safeRuns: true` on a generic or
workflow worker only after replacing writes with stand-ins or using a world
scoped to the run. Pass `evalToolGate(run)` from `@little-stack/littledb/harness`
to guard a turn on an unmanaged Harness. Managed Harness turns install the gate
automatically in safe runs and reject a caller gate other than `evalToolGate(run)`.
Return `toolStubs` for stand-ins supplied by your callback.

For a workflow, `workflowEvalWorker` does the wiring: it claims that workflow's runs, wraps your
World with the tracing World (tagged with the run's trace, version, experiment and item), and
grades what your `run` returns:

```ts
const worker = db.workflowEvalWorker({
  workflow: "support.triage",
  world: () => localWorld({ dataDir }),
  run: ({ content, input, world }) => runWorkflow(buildTriage(content), input, { world }),
  grade: ({ output, expected }) => [{ name: "correct", value: sameDecision(output, expected) ? 1 : 0 }],
});
await worker.start();
```

A run that throws (a failed workflow throws `RunFailedError`) is completed with its error and
not graded.

## Everything else

`db.request(method, path, body)` calls any other `/v1` endpoint (datasets, experiments,
proposals) and throws `LittleDBError` (`status`, `code`, `retryable`). `db.ingest(batch)` queues
raw traces, spans and scores; `db.flush()` sends the queue now; `db.stats()` counts what was
queued, sent and dropped, and with a `dir` what was saved to disk instead. `onError` hears about problems off the app's path (by default a
`console.warn`, once a minute per operation and problem; a changed machine-readable cause
code is shown immediately). HTTP failures are grouped by operation, status and code,
so different run IDs or paths do not multiply warnings. Items withheld by `redact` are grouped
by redaction reason, so a new reason is shown immediately. For a failed ingest batch the context also includes `dropped` and `attempts`,
and the default warning says, for example, `dropped 37 items after 5 attempts`.
Non-retryable rejections report the actual attempt count.

Prefer OpenTelemetry? LittleDB also takes OTLP/HTTP traces (JSON or protobuf) at `POST /v1/otlp/v1/traces` with the
same API key.

## Entry points

- `.` — `createLittleDB`, `feedbackId` and their types.
- `./harness` — `createHarnessTracer`, `createAgentWorkflowRegistry` and `createOutcomeSink`, for hosts that wire the transport themselves.
- `./workflow` — `createTracingWorld` and `createWorkflowEvalWorker`.
- `./models` — `createModelResolver`: LittleDB's model for a harness as a model object, on your key or on credits.
- `./contract` — the `/v1` wire contract as Zod schemas.

The package has no runtime dependency on the harness or workflow packages: it reads their
events and Worlds structurally.

## Tests

`pnpm test` runs against an in-memory LittleDB. `src/live.test.ts` runs against a real server
when one answers at `LITTLEDB_TEST_URL` (default `http://127.0.0.1:7340`, key
`LITTLEDB_TEST_API_KEY`, default `ldb_dev_local_key`).


## The `littledb` command

The scoped package name must be typed in full with `npx`; the unscoped name belongs to a different package.

```sh
npm create @little-stack@alpha my-app -- --template node --littledb --yes --install --verify
cd my-app
npx @little-stack/littledb@alpha login --project <slug>
npx @little-stack/littledb@alpha deploy agents --all --branch dev
echo "Say hello in one sentence." | npx @little-stack/littledb@alpha chat support --branch dev
```

`login` opens browser approval and saves the terminal key with mode 0600. It signs in to hosted LittleDB at `https://app.littledb.dev`; name another LittleDB with `--url <origin>` or `LITTLEDB_URL`. A saved sign-in keeps its own address. Interrupted polling resumes with the same command. `login --key <management-key> --url <origin> [--project <slug>]` supports scripts, and a key is never sent to an address you didn't name; prefer `LITTLEDB_MANAGEMENT_KEY` for CI so secrets do not enter shell history. `logout` removes `config.json` and `login-pending.json` in `~/.config/littledb`, and names those deletions in its output. It does not revoke keys; revoke them in LittleDB Settings. `whoami` shows the address, organization, project and scopes, never the key.

Commands retain the agent tool's arguments:

- `build [folder] [--out file]`, `deploy [folder] [--all --branch name] [--dry-run] [--no-source] [--exact]`.
- When LittleDB's reviewer changed files of an agent's code, a deploy to production keeps that change on your new code and says so. If you edited one of the same files, your version goes live and LittleDB offers its change again as a proposal. `deploy --exact` drops LittleDB's change to the code.
- `pull <agent> [dir] [--force]` writes the production deployment's retained source to the named directory, which defaults to the agent name. With a LittleDB management key with read and deploy scopes, pull also writes the published version’s instructions and original knowledge files, and the files of your code that LittleDB changed in it. Agents created with the New agent form include an `agent.ts` that keeps using the managed instructions, model, and knowledge when you add a tool and redeploy to the same agent.
- `agents`, `history <agent>`.
- `status <agent>` shows the production code deployment, the LittleDB prompt version live on production, any running trial, and the agent's branches and schedules.
- `versions <agent> [--branch name]` lists code deployments and recent LittleDB versions in separate sections. `--branch` filters code deployments only. The LittleDB list marks the production live and trial versions. Both commands use LittleDB read access for prompt versions and show `none yet` for an unregistered subject or empty history. An agents-only key shows code deployments and a short availability message.
- `agents code-editing <agent> [--project <slug>]` shows whether reviews may change the agent's code, as JSON. It uses a LittleDB control API key with project read access.
- `agents code-editing <agent> --mode off|propose|automatic [--project <slug>]` sets it. With `propose` a person allows each code change before any user gets it. With `automatic` the improvement policy decides, as for every other change. Only an owner can widen it, and a deploy keeps it.
- `promote <agent> <branch|vN> [--to branch]`, `rollback <agent> [--branch name] [--to vN]`, `production <agent> <branch>`, `branch delete <agent> <branch>`, `url <agent> [--branch name]`.
- `chat <agent|url> [--branch name]` reads a piped message or opens an interactive terminal. An agent name uses existing deploy access for a renewable tester credential on the selected connection. Raw URL chat uses an anonymous identity.
- `secrets set|list|rm` accepts an agent and name, or a name with `--all-agents`; secret values are read from stdin only.
- `users` configures access or lists, exports and deletes end-user data; `origins` configures allowed website origins.
- `models` lists, adds, removes and selects models.
- `schedules`, `triggers`, `credits`, `limits`, `retention`, `webhooks`, `email` and `user-secret` manage developer settings.

`--url`, `LITTLEDB_URL`, or the saved `~/.config/littledb/config.json` names LittleDB, not its agents service. The service address is discovered automatically; `LITTLEDB_AGENTS_URL` overrides it. CI may use `LITTLEDB_URL`, `LITTLEDB_MANAGEMENT_KEY` and `LITTLEDB_PROJECT` with no file. Without an agents service, the client library can still send runs.

Deployment output names the reporting organization/project and next chat/promote commands. `deploy --rotate-tracing-key` explicitly replaces the project's tracing key and invalidates its previous copy, potentially affecting another service. No rotation happens automatically. Demo-model starters warn that replies are canned.

New agents require signed users and start with an empty allowed-origin list. To explicitly allow anonymous access for a site using project write permission, run `littledb settings set support --users anonymous --allowed-origins '["https://app.example.com"]'` with the site's exact origin.

Deploy retains source by default. It skips environment files, common credential files, generated directories, `.little-harness/` and `.little-workflow/` at any depth, symbolic links and the top-level `knowledge/` directory. Use `--no-source` to skip retaining the folder. Pull uses a deploy-capable key and includes live instructions for a managed agent when signed in with a LittleDB management key. Review the listed changes before using `--force` to overwrite edited files. Pull leaves unrelated local files in place. If pull reports `.little-workflow` state from an older deployment, redeploy the production branch from the original agent folder with the updated CLI and retry pull.

The browser client and protocol are available as `@little-stack/littledb/agents/client` and `/agents/protocol`; Node bundling is `/agents/bundle`. The package root does not load esbuild or TypeScript. Operator commands `dev`, `admin`, `init` and `link` remain in the private `littledb-agents` executable.

## Practice traffic

The Node subpath `@little-stack/littledb/practice` exports `readScenarios`,
`runPractice`, `harnessSender` and `managedAgentSender`. Play fixed JSONL
scenarios, check the result and leave thumbs and session outcomes in a
dedicated LittleDB test project. Start with a mock-backed harness and
`littleDBFromEnv()` offline. Use a managed sender only with an explicitly
authorized test connection. Keep scenario files outside bundled agent source.

Ignore `.littledb-practice/` in the project. Reuse a run ID to skip completed
scenarios and resume an interrupted run. An interrupted scenario may replay
turns in the same session. LittleDB retains the first report for that run and
scenario. See the [practice traffic documentation](https://little-stack.dev/docs/littledb/feedback#practice-traffic).

The extra subpaths `/agents/cli`, `/agents/cli/git`, `/agents/bundle/compiler`, `/agents/bundle/plugins`,
`/agents/bundle/provenance` and `/agents/bundle/workspace` are internal integration
points for LittleDB’s own tool and may change without notice.

### Inspect improvements and author agents

Run `littledb login` first. Project commands use the saved LittleDB origin and the current role of the person who approved the sign-in. Select a project with `--project <slug>`. Responses are JSON except for the default memory request summary.

| Command | Effect |
| --- | --- |
| `littledb queue --subject harness:desk` | Inspect bundles, trial, waiting, combining, rebasing and conflict details. |
| `littledb queue --proposal <id>` or `littledb proposals comments <id>` | Show bundle membership or just the proposal comments. |
| `littledb reviews start desk [--group customer=acme \| --shared] [--focus <text>] [--max-cost <usd>]` | Start a review, which costs money. Where groups keep things apart, it reads the chats of one group, or none for the shared agent. |
| `littledb reviews list [desk]`, `reviews show <id>` or `reviews stop <id>` | List reviews, read what one found, or stop it. |
| `littledb settings set personal-additions live\|ask` | Use a rule or skill that a review writes for one person at once, or wait for a yes. |
| `littledb reviews coverage` or `littledb reviews traces --subject harness:desk --limit 10` | Inspect reviewer coverage or search reviewer-visible traces. Search defaults to production. Use `--environment any` for all environments and `--offset` set to `nextOffset` to continue. |
| `littledb org memory requests [--json]` | List waiting requests visible to the approver across the saved organization. Decisions stay in the browser. |
| `littledb guardrails draft "Keep the greeting." --subject harness:desk` | Ask the reviewer model for an unsaved draft. Model charges can apply. |
| `littledb guardrails list [--subject harness:desk]` | List the project's rules, or one agent's, with the locks among them. |
| `littledb guardrails lock agent/settings.json#model --subject harness:desk` | Lock a file, a folder or a setting of an agent, so LittleDB can't change it. People still can. Without `--subject` it holds for every agent of the project. |
| `littledb access show desk` | List what code that LittleDB changed in the agent may use beyond your own code, and what proposals wait for. |
| `littledb access allow desk --proposal <id>` | Allow the sites, servers or machine that a proposal's code asks for. Its tests start then. Allow something in advance with `--access '[{"kind":"site","host":"api.example.com","auth":{"bearer":"API_KEY"}}]'`. Requires project `write` access. |
| `littledb access remove desk <access-id>` | Take it back. Access that a live version, a trial or a test uses is refused. |
| `littledb lab list desk` | List the scripts and notes that LittleDB's reviews of an agent keep for its next review. |
| `littledb lab show desk <file>` | Print one of them. |
| `littledb lab set desk <file> @notes.md` | Write or correct one. The next review reads it, the agent never does. |
| `littledb lab remove desk <file>` | Delete one. |
| `littledb lab off desk` | Reviews of this agent start without the files and keep nothing, until `lab on`. |
| `littledb cases list desk` | List runs worth adding as test cases, such as a wrong answer with the right one that a review suggests. |
| `littledb cases add desk <run> "<answer>"` | Make one a test case with the right answer. It joins the newest dataset of the agent, or `--dataset <id>`. |
| `littledb cases dismiss desk <run>` | Say that it is no test case. It isn't suggested again. |
| `littledb questions list [--status open\|answered\|dismissed]` | List the business rules that LittleDB's reviews ask you for, one per issue. |
| `littledb questions answer <issue> "<answer>" [--every-agent]` | Add the rule to the agent's business rules, or to the project's. The next review follows it. |
| `littledb questions dismiss <issue>` | Say that there is no such rule. The agent stays as it is. |
| `littledb triggers [--failing] [--project <slug>] [--json]` | List every production schedule and trigger in the project, or only the failing ones. Needs a terminal sign-in. |
| `littledb datasets import <file> [--name <dataset>] [--input <column>] [--expected <column>] [--tags <column>] [--project <slug>]` | Create a dataset from a CSV or JSONL file. Columns are guessed when you leave the options out. Running the same import again adds nothing twice. Works with a terminal sign-in, a project key with `write` or a management key with `manage`. |
| `littledb datasets export <datasetId> [--format jsonl\|csv] [--out <path>] [--project <slug>]` | Save every test case, archived ones too. An existing file is never overwritten. |
| `littledb traces export [filters] [--session <id>] [--since <time>] [--until <time>] [--out <path>] [--project <slug>]` | Save the matching runs as JSONL, with the same filters as `traces list`. A time is a date or a stretch until now, such as `90m`, `24h` or `7d`. Hidden text stays hidden. An existing file is never overwritten. |
| `littledb traces export --full [filters] [--whole-sessions] [--leave-out words,instructions] [--real-ids] [--out <path>] [--project <slug>]` | Save one JSON file to debug from, to give to a colleague or a coding agent: each run with all its steps, the agent's settings and the versions that ran. Needs `--session`, `--ids` or `--since`. Keys and sign-ins are replaced with `[hidden key 1]`, people's ids and email addresses with `person 1` or `email 1`. |
| `littledb traces rerun <trace> [--instructions <text\|@file\|->] [--model <provider/model>] [--reasoning <level>] [--json]` | Send a run's saved message to its agent again with a change, and print both answers with their evals. Only tools that read run, and nothing goes live. |
| `littledb traces rerun <trace> --list\|--stop` | List the tries on a run, or stop the one that is going. |
| `littledb alerts` | Show which project alerts are sent and where. `alerts add email`, `alerts add slack <url\|@file\|-> --channel "#channel"` and `alerts add webhook <url>` add a destination, `alerts set <email\|slack\|webhook> <alert> on\|off` chooses what it gets, and `alerts test\|retry\|remove <destination>` manages it. Needs the saved sign-in of a project admin. |
| `littledb traces flag <id> --span <span-id> --comment "Check color"` | Attach a flag. Optionally include `--expected <text>` and `--selection '{"quote":"blue","path":"text"}'`. |
| `littledb installations show harness:desk` | Read the verified installation and its ID. `littledb installations revoke harness:desk <installation-id>` revokes that installation and requires settings write access. |
| `littledb agents create desk --model <provider/model> --instructions @instructions.md` | Create a managed agent and its first published content version. |
| `littledb settings show desk` | Print connection memory settings and the agent's users, allowed origins and limits when reported. |
| `littledb settings set <agent> --save-automatic-requests on\|off [--project <slug>]` | Save what automatic runs were asked, so they can become test cases. Off by default. Answers are never saved by this setting. A terminal sign-in needs the owner or admin role. |
| `littledb settings set desk --users signed` | Require signed users. You can also set `--allowed-origins <json>` and `--limits <json>`. These flags use the production settings route and require project `write` permission. |
| `littledb agents knowledge desk --expected-version <version-id> --files @files.json` | Replace the knowledge list and publish a new version. Supply an array of stored file references. An empty list clears knowledge. |
| `littledb test-user desk --memory-env qa --branch preview` | Start a tester identity for an existing non-production memory environment, pinned to the selected deployment. Keep the returned chat credential private. |

Creation, knowledge, flags, tester memory and draft compilation require project write permission. Knowledge saves preserve the rest of the current content and reject stale versions. Use the existing `deploy` command for an agent folder.

### Inspect sub-agents

These commands use the LittleDB control API with project read access. Sign in to the project or set `LITTLEDB_URL` and `LITTLEDB_API_KEY` for a project key. For an organization management key, select the project with `--project` or `LITTLEDB_PROJECT`. Use a harness slug, `harness:<slug>`, or its public subject ID for `<agent>`. Add `--json` to print the JSON response.

| Command | Result |
| --- | --- |
| `littledb agents sub-agents <agent> [--window 1\|7\|30] [--sort recent\|count]` | Overview with the window summary, named sub-agents and their metrics, workflows, and retained one-offs. The default window is 7 days and the default sort is recent. |
| `littledb agents sub-agent-runs <agent> <name>` | Named run history and its effort and model/effort selection counts across versions. |
| `littledb agents sub-agent-runs <agent> --one-off <specHash>` | Retained runs for one exact spec hash. |
| `littledb traces sub-agents <traceId>` | Child runs and `childCostUsd` and `childCostComplete` for the trace. The parent's total already includes child costs. |
| `littledb traces sub-agent <traceId> <runId>` | An occurrence and its retained instructions, prompt, output and output schema, subject to capture policy. |

The overview and the run lists accept `--limit <n>` and `--cursor <cursor>`. To fetch the next page, quote the returned `nextCursor` and keep the same filters. A 409 on a continuation means you should reopen the first page.

To fetch all one-off pages and keep the first page's summary, named metrics and workflow metrics, run `littledb agents sub-agents <agent> --all --json`. When paging manually, save the first page's metrics and append the continuation's `inline` groups.

### Set when reviews run

Use `littledb settings set reviewer-schedule off|runs|daily|weekly [--project <slug>]` with a saved project admin sign-in on a server that supports run-based reviews. `runs` enables production run thresholds without a timer. `daily` and `weekly` also check for a timed review, which needs at least one new production run. `off` disables both triggers. Changing the schedule keeps the reviewer's cost and request size limits.

By default, 50 new production runs or 5 failed runs can trigger a review after a 6-hour cooldown. Use `littledb policy set --review-after-runs 50 --review-after-failed-runs 5 --review-cooldown-hours 6` to set these values. Supply only the flags you want to change. Counts must be whole numbers and hours can be fractional. Set any value to `0` to disable just that threshold or cooldown. For example, `littledb policy set --agent support --review-after-failed-runs 0` disables the failure trigger for `support` alone.

Use `littledb policy show` for the project's effective improvement policy. Add `--agent <agent>` to see where each effective policy value comes from, or `--json` for structured output.

Use `littledb policy keep [--project <slug>]` to confirm the project's current rules and complete the “Choose what ships by itself” step. Use a saved sign-in with project settings write access on a server that supports this confirmation. The project keeps its current policy and gates.

Use `littledb policy set` with `--goal <text>`, `--deciding-score <name>`, or `--instructions <text>`. Read instructions from a file with `--instructions @file` or from standard input with `--instructions -`. The instructions are your business rules, and the new text replaces the old one. When the old text had answers to the reviewer's questions that the new one lacks, the command prints them, so you can add them to your file. Use `--clear-goal`, `--clear-deciding-score`, or `--clear-instructions` to restore inheritance for a field.

- Repeat `--outcome-gate <name>=<margin>` to add or update gates by outcome name. Use `--outcome-gate <name>` for the default margin on a success outcome. Repeat `--clear-outcome-gate <name>` to remove specific gates. An agent edit starts from the inherited list if the agent has no list of its own and saves the resulting list as an override.
- Use `--goal-outcome <name>` to set the deciding outcome and `--clear-goal-outcome` to clear that setting at the selected scope. The deciding outcome must have a gate, and policies that name outcomes require a live trial.
- Use `--trial on` or `--trial off` to set live trials, and `--trial-min-runs <n>` to set the minimum number of runs per side. The minimum is a whole number of at least 5.

The command edits the project's policy by default. Add `--agent <agent>` to edit the agent's override. The saved sign-in needs project admin access. Changing the deciding score or outcome requires an owner's terminal sign-in. Loosening the improvement policy, such as lowering `--trial-min-runs` or setting `--trial off`, requires a terminal sign-in approved by an organization owner. An admin's terminal sign-in receives `owner_required`. If the stored policy changed after the command read it, LittleDB rejects the write.

### Organizations and projects

After `littledb login`, run `littledb projects` to list the projects in the saved organization. Add `--json` to any of these commands for structured output.

```sh
littledb orgs show
littledb projects show --project sandbox
littledb projects members --project sandbox
littledb keys list --project sandbox
littledb keys create shop --project sandbox --save-to .env.local
littledb audit --limit 20
littledb audit --project sandbox --about keys --since 7d --limit 20
littledb spend --by-day --project sandbox --from 2026-01-01 --to 2026-01-31
littledb workflows graph ticket-summary dev --version ver_example --project sandbox
littledb model-connections list --project sandbox
littledb model-connections presets --org
littledb model-connections add fireworks < fireworks-key.txt
littledb model-connections add vertex --key-file service-account.json --location global
littledb model-connections models vertex google/gemini-3.8-flash google/gemini-3.5-flash-lite
```

`orgs show` reports the saved organization's identity and the credential's access role. `workflows graph` reads topology for the exact branch version. `model-connections list` displays connection status and stored model IDs. `list` and `presets` default to the selected project and accept `--org` for the saved organization.

`model-connections add <provider>` saves a provider's key, tests it and lists its models. `key`, `test`, `models` and `remove` change one by its name. The key comes from stdin, hidden input or `--key-file`, never from the command. `vertex` takes the JSON key of a Google service account. Whoever saves a provider decides where every prompt goes, so these commands need a management key with `manage` scope in `LITTLEDB_MANAGEMENT_KEY`, or a project key with `admin`. After a plain `littledb login`, use Settings, Model providers in the browser.

Members are grouped by role. `keys create <name>` makes a key for an app. It sends runs and gets the live version, and it can't read chats. `--save-to .env.local` writes `LITTLEDB_URL` and `LITTLEDB_API_KEY` to that file, keeps its other lines and never prints the key. Without it the key is printed once. `keys list --project <slug>` shows the project's keys, and `keys list` the organization's. All of them require a current owner or admin's browser-approved terminal sign-in. Admins can page through organization or project audit summaries with `--cursor <nextCursor>`. Daily project spend uses inclusive UTC dates and defaults to 30 days.

With admin access, use `littledb projects create "Sandbox" --slug sandbox`, `littledb projects rename "Experiments" --project sandbox` or `littledb orgs rename "Example team"`. Renames preserve slugs. `littledb orgs create "Example lab" [--slug example-lab]` checks the terminal approver's current admin role, signup eligibility and ownership limits. It creates a default project and leaves the existing sign-in on the original organization.

### Gateway keys

Sign in with browser approval using `littledb login`. Your current role needs deploy access to the selected project.

```sh
littledb gateway-keys create --label "Backend app"
littledb gateway-keys list
littledb gateway-keys revoke <id>
```

Use `--project <slug>` to select a project. Create can set up the project on the agents service and prints the gateway base URL and credential once. Save the credential in your backend's secret store. It authorizes model calls on the project's LittleDB credits, subject to the project's caps. List shows active key IDs and metadata. Calls started after a successful revoke are refused.

### Make a REST request

Use `littledb api` with the saved terminal login to make one `/v1` request manually.

```sh
littledb api GET '/v1/traces?limit=1' --project demo-project
```

The path is relative to the signed-in LittleDB origin. You can pass a JSON request body with `--data '<json>'` or read it from a file with `--data @file`. Project selection uses `--project`, then `LITTLEDB_PROJECT`, then the saved project. LittleDB enforces the saved key's scopes. The command prints successful JSON to stdout and reports redirects and HTTP errors by status.

### Request an action in the browser

Use the saved terminal sign-in. Choose a project in its organization with
`--project <slug>` or `LITTLEDB_PROJECT`, or use the saved project. Only the
person who authorized that sign-in can decide. Ordinary keys cannot request approval.

```sh
littledb proposals approve <id> [--note <text>]
littledb labels add <evaluator> <trace> <pass|fail|n/a> [--note <text>] [--version <id>]
littledb labels add --batch '[{"evaluatorId":"<id>","traceId":"trace-1","verdict":"pass"}]'
littledb guardrails request-edit <id> '{"status":"watch"}'
littledb guardrails request-remove <id>
littledb guardrails unlock <path> [--subject <ref>]
littledb settings request-outcomes '{"resolved":{"type":"success","matureAfterHours":24,"missing":"zero"}}'
littledb keys request-revoke <key-id>
littledb api --approve POST /v1/proposals/<id>/approve '{"note":"Ready for review"}'
littledb approvals status <id> [--project <slug>]
```

Most requests accept `--reason <text>` (1,000 characters). Use `--no-wait` to
prints the verified link and ID, skipping browser launch and polling. Otherwise
the CLI opens a matching link on the saved origin and checks every five seconds.
If the origin differs, check the Needs inbox. Use `approvals status` with the
same sign-in and selected project for one check. Requests expire after ten
minutes. The terminal can request 20 in that window. At timeout the CLI makes
one last status check after the usual interval.

Only labels can be batched, up to ten distinct evaluator and trace pairs. Check
each returned index and receipt. A reviewer may skip items. Denial, expiry and
failure exit unsuccessfully. After interruption check status. On uncertainty
inspect the changes or score settlement and avoid automatic retries.

`api --approve <METHOD> <path> [json]` accepts the same supported requests
using literal paths and strict JSON. Memory decisions take the required `env` query parameter.
Keep credentials out of request bodies and arguments. Outcome requests
replace the definitions for the selected project. Use `null` to clear them
where the browser's policy validation allows it.

Management key revocation requests take one ordinary organization key ID.
The signing terminal's owner types that ID in the browser to confirm permanent
revocation across the organization. The CLI accepts the key ID, project selector,
and `--no-wait`. Use the browser to revoke a terminal sign-in or a project key, and to make any key that isn't for an app.

### Personal commands

After a browser-approved terminal login, use `inbox`, `views` and `ask` as the person who approved the sign-in. LittleDB rechecks their current access in the same organization. Ordinary project and management keys are refused. All three accept `--json`.

```sh
littledb inbox --tab updates --scope mine
littledb inbox counts
littledb inbox read <item-id>
littledb inbox archive <item-id>
littledb inbox read-all --tab updates
littledb views create "Mine" --filters '{"owner":"me"}'
littledb views issues <view-id> --limit 10
littledb views counts --project demo-project
littledb ask "Which issues are open?"
littledb ask <session-id> "Group them by project."
littledb ask show <session-id>
littledb ask rate <session-id> <reply-seq> up
```

Inbox marks are personal. Use `unread` and `restore` to undo them. Inbox and issue pages accept `--cursor`. Run `views` to list your views and shared ones. Use `views update` to change filters, name, position or sharing and `views remove` to delete one. Views start private.

Ask follows the reply in the selected project by polling. Use `--no-wait` to submit and return, `ask stream` to rejoin and `ask stop` to request cancellation. Use `ask list`, `create`, `update`, `seen`, `remove` and `ratings` to manage your conversations. Repeating the same rating clears it. Handle pending decisions in the app. Run each command group with `--help` for its arguments.

### Ask for a fix

```sh
littledb fix "Support promises refunds on final sale items." --agent support --project shop
littledb fix status 42 --project shop
littledb fix list --agent support --project shop
littledb fix check 42 --project shop
littledb fix review 42 --project shop
```

The first command uses your saved sign-in and follows the Ask reply. Add `--no-wait` for the session and link right away. Open the link to answer questions. When Ask shows a fix card, mark replies and start the fix in the browser.

Use the issue number or ID for `status`, `check` and `review`. Omit `--agent` from `list` to see all agents. With `LITTLEDB_API_KEY`, omit `--project`. Status and list need project `read` access. Check and review need `write` access. Check tries the eval on the same marks again. If a review broke off, was stopped or found nothing, `review` starts the review again. All five commands accept `--json` for the full response.

### Choose who gets a rule or skill

Use `littledb additions` for live additions, `--proposed` for proposals, and
`littledb additions --help` for all commands. Each `--for` narrows the audience.
An addition created without one is for everyone. Pass each `nextCursor` unchanged
to `--cursor` with the same credential, project and filters, even for an empty page.
Use `--title <text>` on add or set and `set <id> --clear-title` to remove the title.

```bash
littledb additions add rule receipts --file ./receipts.md --for customer=acme
littledb additions add skill ./quote --for customer=acme --for team=sales
littledb additions preview --for customer=acme --for team=sales --person u1
```

On your backend, `db.additions.list`, `get`, `create`, `update`, `approve`, `restore`
and `remove` need a project key and `by: { user, groups, roles? }` from your
verified session. Use `groups: {}` for an app without groups. The server decides
which groups a person needs. `list` collects all pages and only `get` reads content.
Pass `title` to create or update, or `title: null` to clear it on update. A title-only
edit keeps the content version. Summaries may include a private title and the
latest version writer's app ID in `by.person`. Never use it to identify the caller.
Changes to existing additions return a summary or, with a write-only key,
an `AdditionReceipt` containing just `{ ok: true, id }`. See the
[team skill example](https://little-stack.dev/docs/littledb/cli/additions)
for scope and permission checks.

### Connect MCP servers for a group or a person

```bash
littledb additions add server handbook --url https://mcp.example.com/mcp --sign-in shared --for customer=acme
littledb additions sign-in <id>
littledb additions servers allow calendar --url https://calendar.example.com/mcp --sign-in person
```

`sign-in` opens the server's own page in your browser. With `--key` it asks for a key.
LittleDB keeps the sign-in sealed and never shows it again. On your backend,
`db.additions.servers`, `create`, `signIn`, `finishSignIn`, `signOut` and `test` let people
connect the servers that you allow. `littledb additions add rule hr-leave --server handbook --text "…"`
says what these people use a server for, and `--hide <tool>` takes one of its tools away from their chats.
See [the two routes your app needs](https://little-stack.dev/docs/littledb/cli/additions#connect-from-your-app).

### Manage organization skills

Organization admins can list, show and archive skills after signing in with browser approval using `littledb login`. Pass a skill name or ID to `show` and `archive`.

```sh
littledb skills list
littledb skills show handbook --version 1
littledb skills archive handbook
littledb skills archive handbook --yes
```

`list` prints the version, archive status and agent count for each skill. `show` prints details and the files of the latest released version by default. `archive` reports how many agents will keep their pinned versions and requires `--yes` to apply the archive.

### Upload an organization skill

Sign in with browser approval using `littledb login`. Run the preview with a Markdown file, a skill directory, or `-` to read Markdown from stdin.

```sh
littledb skills upload preview ./handbook
littledb skills upload confirm <preview-id> <candidate-id>
```

The preview prints JSON with a `previewId` and a `skill` candidate ID for each skill it finds. Inspect the preview before passing those IDs to `confirm`. If a file has no front matter, confirm with `--name` and `--description`. To upload a new version of a skill created by upload, pass the existing skill ID as `--into` on both commands. The person who approved terminal sign-in must still be an organization admin for both steps.
