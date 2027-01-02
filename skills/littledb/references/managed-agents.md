# Managed agents

A managed agent is an agent folder executed by LittleDB's hosted service.
You deploy code and select versions through the scoped client; the service
runs Harness turns and reports traces. A website, production prompt schedule
or HTTP webhook can start a turn. Hosted inbound email is not available yet;
implemented email settings do not create a working mailbox.

A usable project model and payer, service access and the needed scopes are
prerequisites. Local bundle checks do not establish those prerequisites.

## Folder, tools and local build

A Node `setup --littledb` starter uses this layout:

```text
agents/support/
  agent.ts
  instructions.md
  tools/
  skills/answer-clearly/SKILL.md
```

Next projects can use `src/agents`; inspect `LITTLE.md` and
`little-harness.json` instead of assuming the folder. The starter's `agent.ts`
names no model: the hosted runtime supplies the project's model. The local
smoke injects a keyless mock and does not qualify live replies.

A minimal model-free entry is:

```ts
import { createHarness, localHost } from "@little-stack/harness";

export default createHarness({ host: localHost() });
```

The folder loader uses `instructions.md` when `system` is omitted. Inline
`system` wins over that file; inline tools win on name collisions. Discovered
`tools/*.ts` default-export AI SDK tools. Local skills use a `SKILL.md` folder;
`skill.ts` takes precedence when present. Include only intended skill assets.

Optional `workflows/*.ts` modules default-export a `HarnessWorkflow`, typically
`asHarnessWorkflow(defineWorkflow(...), options)` from `@little-stack/workflow`.
Workflow uses the managed host's filesystem by default. For an explicit World,
use `virtualWorld()` with a virtual filesystem. SQLite-backed `localWorld()`
requires Node.js.

| Tool kind | Runs where | Definition |
| --- | --- | --- |
| Agent server tool | Hosted agent | AI SDK tool with `execute`; use agent secrets for service credentials. |
| Declared client tool | Website | Agent tool schema without `execute`; website supplies a function under that tool's name. |
| Page-defined UI tool | Website | `uiTool({ description, input, run })` from the browser client. |

Browser context and tool results are untrusted input. A browser tool can change
the page; server permissions must come from the site's authenticated backend.
If a tool requires an internal-only database, keep execution inside the network
and use [private-network.md](private-network.md).

```sh
npx @little-stack/littledb@alpha build agents/support --out support.bundle.mjs
npx @little-stack/littledb@alpha deploy agents --all --branch dev --dry-run
```

`build` handles one folder (`--name` can override its name). The output lists
bundle size, tools/client tools and skills. Dry-run builds a workspace with no
login or upload; it processes the project's trusted imports. Inspect warnings
and the bundle locally, without posting proprietary code or embedded values.

Before relying on guarded experiments, declare each server tool with
`withEffect(tool, "read" | "write")` from `@little-stack/harness`. Use `read`
only for read-only implementations. `littledb build` and `littledb deploy`
warn about undeclared server tools, which guarded experiments treat like writes.

## Deploy and inspect

Sign in once, then deploy. Add `--url <origin>` to `login` for a LittleDB other
than the hosted one:

```sh
npx @little-stack/littledb@alpha login --project <slug>
npx @little-stack/littledb@alpha deploy agents --all --branch dev -m "Synthetic review build"
npx @little-stack/littledb@alpha agents
npx @little-stack/littledb@alpha status support
npx @little-stack/littledb@alpha versions support --branch dev
npx @little-stack/littledb@alpha history support
```

Choose the requested project and branch before upload. Workspace deploy
requires `--branch` and forbids `--name`; a single folder can use both.
Output names the reporting organization/project, deployment version, branch
and production URLs, and next chat/promotion commands. Treat any reporting
failure separately from upload success. A partial workspace failure leaves
successful agents deployed; inspect every result and retry the failed work.
Unchanged versions can be reused on rerun.

Deploy retains the agent's source folder by default and excludes `.little-harness/`
and `.little-workflow/` at any depth. Use `--no-source` to skip retaining it.
`npx @little-stack/littledb@alpha pull support ./support` retrieves
the production deployment's source and the live managed instructions and knowledge
available to the signed-in management key. Stored originals and inline text files
are written under `knowledge/`. The command lists local changes and requires
`--force` to replace differing files.
If pull reports local `.little-workflow` state in an older deployment, redeploy
the production branch from the original agent folder with the updated CLI and
retry pull.

`--rotate-tracing-key` explicitly replaces the project's tracing key and
invalidates the old copy, potentially affecting another app. Do not run it as
a routine repair without authorization for that impact.

## Versions, branches and production

A deployment is a numbered version. A branch points at one; the stable
production URL follows the selected production branch. A branch URL remains
on that branch even if another branch becomes production.

| Requested action | Syntax |
| --- | --- |
| Inspect production URL | `npx @little-stack/littledb@alpha url support` |
| Inspect branch URL | `npx @little-stack/littledb@alpha url support --branch dev` |
| Promote branch's deployment to production target | `npx @little-stack/littledb@alpha promote support dev` |
| Move another branch to an existing version | `npx @little-stack/littledb@alpha promote support vN --to <branch>` |
| Roll back production target | `npx @little-stack/littledb@alpha rollback support` |
| Roll back a named branch/version | `npx @little-stack/littledb@alpha rollback support --branch <branch> --to vN` |
| Change which branch production follows | `npx @little-stack/littledb@alpha production support <branch>` |
| Delete a branch URL, retaining versions | `npx @little-stack/littledb@alpha branch delete support <branch>` |

These commands move remote pointers; use the exact agent, version and target
the user approved. Inspect `status`, `versions` and `history` afterward.
Promotion of a code deployment and a LittleDB prompt/model proposal are
separate versioning decisions; do not equate their identifiers.

## Chat and secrets

```sh
npx @little-stack/littledb@alpha chat support --branch dev
printf '%s\n' 'Say hello in one sentence.' | npx @little-stack/littledb@alpha chat support --branch dev
```

Interactive chat quits on an empty line. Piped input sends each nonblank line
as a message. `--chat <id>` continues a chat; `--context <json>` supplies
application context. `-m` does not send chat text. Named CLI chat uses the
developer's existing deploy access to obtain and renew a ten-minute tester
credential for the selected connection, keeping the same tester and chat ID.
Raw URL chat is anonymous and requires an agent set up to accept visitors.
The console's **Try it** uses the signed-in developer's tester identity.

New agents require signed users and start with no allowed browser origins.
For a website, configure the exact origins and use its backend-signed users.
For a deliberately anonymous demo, use a caller with project write permission
and replace the example origin with the site's exact origin.

```sh
npx @little-stack/littledb@alpha settings set support --users anonymous --allowed-origins '["https://app.example"]'
```

Secrets are read from stdin or hidden terminal input, never value arguments:

```sh
# Invented placeholder only; replace using your secret-input facility.
printf '%s\n' 'invented-placeholder' | npx @little-stack/littledb@alpha secrets set support EXAMPLE_TOKEN --branch dev
npx @little-stack/littledb@alpha secrets list support
npx @little-stack/littledb@alpha secrets rm support EXAMPLE_TOKEN --branch dev
```

Without `--branch`, an agent secret applies across its branches. A branch's
value overrides that; an agent's value overrides the project's. The next
message loads changes. Project-wide syntax has different positional arguments:
`npx @little-stack/littledb@alpha secrets set <NAME> --all-agents`,
`npx @little-stack/littledb@alpha secrets list --all-agents`, and
`npx @little-stack/littledb@alpha secrets rm <NAME> --all-agents`.
It has no per-branch scope. Agent listing shows all scopes, even if a branch
flag was supplied; it never shows values.

`npx @little-stack/littledb@alpha models use <provider/model> --agent <agent> --branch <branch>` writes
`LITTLEDB_MODEL` for that branch, using your provider key. The same operation
with `default` removes the override. See the full scoped syntax and payer
rules in [models-and-provider-keys.md](models-and-provider-keys.md).

## Website client and signed users

Import browser functionality from `@little-stack/littledb/agents/client`;
wire types are in `@little-stack/littledb/agents/protocol`. Keep Node bundling
imports out of browser code. This factory makes no request until called:

```ts
import { littleAgent, uiTool } from "@little-stack/littledb/agents/client";

export function connectPage(connectionUrl: string, token: () => Promise<string>) {
  const agent = littleAgent(connectionUrl, { user: token });
  return agent.chat({
    tools: {
      show_note: uiTool({
        description: "Show a note on this page.",
        input: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        run: ({ text }: { text: string }) => ({ displayed: text }),
      }),
    },
  });
}
```

A tool in the page can show the model pictures: return `toolContent([{ type: "text", text },
{ type: "file", data: blob }])` from `run`, with `toolContent` from the same import. Claude sees
them, and with your own key every other model that can see, also one on your own server.
OpenAI and DeepSeek on credits, a text-only model, and a chat where the user attached a file
get `[file not shown to the model: image/png]` in their place.

List conversations with `agent.chats({})`. It returns `{ chats, cursor }`. Pass
`{ cursor }` from the previous page to fetch more chats.

When a page's connection breaks in the middle of a reply, `useChat` with the
agent's transport and `agent.chat` read on by themselves. They need no retry code.

A reply goes on after its page is closed, and is in `agent.history(chatId)`
afterwards. `stop` from `useChat`, `chat.stop()` and an aborted `abortSignal` end
it. `useChat({ id, transport })` also stops it when its component unmounts. To let
it go on while the user is on another page of the app, hold
`new Chat({ id, transport })` outside the component and pass `useChat({ chat })`.
`resume: true` follows a reply that is still being written when a page opens.

A page gets no model reasoning unless the agent's `createHarness` has
`sendReasoning: true`. Then it streams as `reasoning` message parts, and
`agent.history(chatId)` has it. It can repeat instructions, tool results and
memory, and everyone who can open the chat reads it. LittleDB asks OpenAI and
Claude 5 and later for a summary, also at the default level. Earlier Claude
models think only at a level the developer chose. The model isn't given it again
in a later turn.

For an agent with `triggers: true`, `agent.triggers` is what it watches for the
signed-in user: `list({ cursor? })` returns `{ enabled, triggers, nextCursor }`,
`get(id)` adds the last `checks`, and `pause(id)`, `resume(id)` and `remove(id)`
change it. Each trigger is `{ id, chatId, description, status, when, nextAt, lastCheck,
lastFiredAt, skippedUntil, days }`. Results are `quiet`, `fired` or `failed`,
never what a check read. Another user's id is a 404. In `agent.history(chatId)`,
`metadata.littledb.startedBy` (`{ kind: "trigger" | "schedule", id, at }`) marks a
user message that a trigger or schedule wrote.

To tell the developer's server when such a turn has ended, set
`settings set <agent> --turn-callback-url <https-url> [--branch <branch>]` and mount
`turnCallbackRoute(secret, handler)` from `@little-stack/littledb/agents/server`.
`secret` is the user secret. The handler gets `{ id, chatId, user?, startedBy, status,
reply?, version }`. LittleDB tries four times with the same `id` when the handler throws.

Supply the connection URL printed for the intended branch/production target.
For anonymous access, omit `user` and the browser keeps a random identity.
For signed access, use `signUserToken` from `@little-stack/littledb/agents/server`
on your authenticated backend. Pass the resulting token or an async token
function as `user`. The signing secret stays on that backend.

Optional `groups` signs up to 20 things the person belongs to, such as
`{ org: "acme", plan: "pro" }`. The names are the developer's own: 1–32
characters, starting with a lowercase letter, then lowercase letters, digits,
hyphens and underscores. Values are 1–200 characters without slashes or control
characters. `user`, `person`, `agent`, `scope`, `model` and `purpose` are taken.
A memory layer whose key has a group's name keeps one copy per value.
`db.spend({ by: ["org", "user"], from, to })` adds up what every combination cost,
for the developer's own billing. Each row has a fixed `key` for its combination,
`org=acme&user=amelia`; `db.spend({ key })` reads that one again. It needs a key
with `read`, and `littledb spend` does the same in a terminal. Take groups from
the session, never from the browser.
Optional `name` takes 1–200 characters and excludes control characters. Use a
display name the person is known by. Never use a private name. The SDK signs the
token without encrypting it, so anyone who holds it, including the browser, can
read its claims.

For a managed service that verifies memory roles, sign `roles` as an array
of names from authenticated backend state. Each name must match
`[a-z0-9][a-z0-9._-]{0,62}`. A connection's fixed roles replace the whole
signed list. Never use browser context, a message or model output to grant
a role. Omit `roles` for older services.

When a managed chat loads personal memory, the planned managed-agent integration
will use the name in the personal folder description in the person's own chat.
It will also use the name as their label in LittleDB's People view, where
authorized members of the project team can see it.

Use `chat.send({ text, files })` with `File` or `Blob` items, or
`{ data: Uint8Array | ArrayBuffer, mediaType, filename? }` items. The browser
client uploads them before the message and sends chat-scoped references.
AI SDK's `useChat` can pass a file picker's `FileList` directly to
`sendMessage({ text, files })` when using `agent.transport()`. For a separate
uploader or preview, use `agent.uploadFile(chatId, file)` or
`agent.readFile(chatId, part)`. People can send any kind of file. Every file of
the chat is in the agent's bash under the read-only folder `/attachments`;
images, PDFs and text also go to the model in the message. Before its first upload to a chat, the client asks the service for that
chat's limits. When the service offers a larger upload with a SHA-256, the
client hashes the bytes it sends if the upload needs the higher limit. It can
retry once when the offer first arrives in a refusal.
The browser shrinks PNG, JPEG, and WebP to the edge the service reports for
the chat or to your own `resizeImages: { maxSide }`, whichever is smaller
when both are set. With neither edge, images within the byte limits are sent
as chosen. The browser tries to fit oversized images as JPEGs before hashing,
which drops embedded metadata such as photo location. It fits files in a
`chat.send` message together against the separate message limit. GIF and PDF
uploads keep their original bytes. Set `resizeImages: false` on the client
or upload to send the original bytes and disable both kinds of fitting. The
agent's reply is text.

After `await chat.send(text)`, inspect `chat.status`, `chat.error` and
`chat.errorDetails`: send failures are retained on the chat. A
`LittleAgentError` exposes status, code, `retryAfterSeconds` and any reported
byte limits. Read `maxBytes` for the limit as sent, `maxBytesWithSha256` for a
larger file limit with a hash, and `maxMessageBytes` for all files together.
Older services report only `maxBytes`. `littledb chat --file` uploads
the original bytes and prints the limit on a size refusal when the service
reports it. `insufficient_credits` on an upload means that the project is out
of LittleDB credits: stored files stay readable, new ones wait for a top-up.
The client also offers `transport()` for AI SDK chat hooks and
history/chat-list methods.
Assistant metadata can carry `littledb.traceId` for feedback.

```sh
npx @little-stack/littledb@alpha origins support "$SITE_ORIGIN"
npx @little-stack/littledb@alpha users support signed
```

`SITE_ORIGIN` is the intended website origin; multiple origins are comma
separated. `*` permits any origin and is not user authentication. Signed mode
requires backend-issued tokens; anonymous mode permits anonymous visitors.
`npx @little-stack/littledb@alpha user-secret support` prints a secret, and
`--rotate` replaces it. Use only in an authorized server-side secret workflow;
never paste the output into a page, terminal transcript or review report.

## Schedules, webhooks and email availability

Declare prompt schedules in `schedules/*.ts` with a default export:

```ts
import { defineSchedule } from "@little-stack/harness";

export default defineSchedule({
  cron: "0 9 * * 1-5", timezone: "Asia/Taipei",
  prompt: "Summarize the synthetic backlog without changing records.",
});
```

The file name becomes its schedule id. Deploy the folder, then inspect
`npx @little-stack/littledb@alpha schedules support`. Schedules execute only
production prompt specs; unknown/non-runnable specs need a corrected deploy.
`npx @little-stack/littledb@alpha schedules run|pause|resume support <id>`
selects one action. `--branch` is rejected. Listing shows state, cron/timezone,
session/catch-up behavior and last/next result; queued is not completed.

`npx @little-stack/littledb@alpha webhooks support` reports the production
HTTP webhook URL, whether `WEBHOOK_SECRET` is configured, and callback hosts.
Set that secret through stdin. `--callback-hosts <host,...>` replaces allowed
callback hosts. `--no-callbacks` clears them. Keep the signing secret out of URLs.

- `202 {"queued":N}` with positive `N` confirms the turn was stored.
- `202 {"queued":0,"duplicate":true}` confirms the same ID was already stored for that webhook user.
- A non-2xx response means the request was not accepted. Fix a `400` invalid request or
  a `413` oversized delivery. On `503`, retry the same delivery ID with a fresh signed timestamp.

With an HTTPS `replyTo` on the exact allowlist, the signed callback body is one of these:

- Completed `{ id, chatId, status: "completed", reply, version }`, with an empty string if the run produced no text.
- Failed `{ id, chatId, status: "failed", version }`.
- Waiting for a person or task `{ id, chatId, status: "waiting", version }`.

Use `chatId` to inspect the run. The service rechecks the allowed host and secret for up to
four attempts, skips redirects, and stops delivery when the user's data or the project is deleted.

`npx @little-stack/littledb@alpha email support` reads email settings;
`--enable|--disable` and `--allow <domain-or-address,...>` modify them.
Hosted inbound email is unavailable. Do not infer delivery from an enabled
setting or instruct someone to test a real mailbox.

## End-user data, limits and retention

Use the scoped commands in [cli.md](cli.md):

| Operation | Syntax |
| --- | --- |
| List | `npx @little-stack/littledb@alpha users list <agent> [--branch <branch>]` |
| Export | `npx @little-stack/littledb@alpha users export <agent> <user> [--branch <branch>] [--out <file>] [--files 0\|1]` |
| Delete | `npx @little-stack/littledb@alpha users delete <agent> <user> [--branch <branch>] --yes` |

Default scope is production, not every branch. Exports can
contain chats and files; `--out` uses mode `0600`, otherwise stdout receives
private JSON. Delete only the authorized user/scope; `complete: false` names
retained data and exits with failure so the operation can be continued.

`npx @little-stack/littledb@alpha limits support` inspects current limits.
Numeric patch flags are `--turns-per-user-per-minute`, `--turns-per-user-per-day`,
`--new-users-per-address-per-hour`, `--turns-per-connection-per-minute`,
`--max-turn-seconds`, `--max-steps` and `--compute-seconds-per-user-per-day`.
Use `--max-steps none` to clear the optional hosted model-step limit.
`npx @little-stack/littledb@alpha retention support [--idle-days <n>|--off]`
reads or changes idle-user deletion. Review retention as a data-deletion policy,
not a way to clear a test chat. Credit caps are separate from these limits.

The managed-agent public pages are not live at this reference's verification;
use the [LittleDB docs root](https://little-stack.dev/docs/littledb).
