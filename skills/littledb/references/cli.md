# The `littledb` command

Use the installed client's README and help for the commands in this reference.

## Select credentials

```sh
npx @little-stack/littledb@alpha login --project <slug>
npx @little-stack/littledb@alpha whoami
```

Browser login goes to hosted LittleDB, `https://app.littledb.dev`. For another
LittleDB, pass `--url <origin>` or set `LITTLEDB_URL`: an HTTP(S) origin without
a path, query, fragment or embedded credentials. A saved sign-in keeps its own
address. Browser login opens an approval page.
An organization owner or admin approves the terminal for the chosen project.
The management key is saved atomically with mode `0600` in
`~/.config/littledb/config.json`, with destination, organization, project and
scopes. Treat that file as a credential, including in backups.

Interrupted polling retains `login-pending.json`. Repeat the same URL and
explicit `--project` command to resume. Denial or expiry removes the pending
file; another login starts a new request. A key-capacity conflict keeps polling
while the app asks you to revoke an unused key.

A template's own setup signs in with `login --guide <template> --project <slug>
--name <project name> --app <local address> --save-to <path>`. The one approval
also makes the project when it is missing, starts the template's guide in the
LittleDB app, and saves the app's key, with memory and feedback, in that file.

For CI, inject `LITTLEDB_URL`, `LITTLEDB_MANAGEMENT_KEY` and `LITTLEDB_PROJECT`
through the job's environment facility, with no sign-in file. Login also
accepts `--key <management-key> --url <origin> --project <slug>` to validate/save
an existing key. A key is never sent to the hosted default. Prefer environment injection; never substitute a real key into an argument.

For agent-service commands, selection works as follows:

| Input | Precedence |
| --- | --- |
| LittleDB destination | `--url`, `LITTLEDB_URL`, saved login, then `https://app.littledb.dev` for browser login only |
| Key | `--key`, `LITTLEDB_MANAGEMENT_KEY`, saved key |
| Project | `--project`, `LITTLEDB_PROJECT`, saved project, compatibility config |
| Agents destination | Discovered from LittleDB; `LITTLEDB_AGENTS_URL` overrides it |

Saved keys remain bound to their saved origins: changing an address alone
cannot send them elsewhere. Another destination needs an explicitly selected,
separately authorized credential.

`models` and `context` call the LittleDB control API. Its destination additionally accepts
`--littledb-url`, ahead of `--url` and `LITTLEDB_URL`. Its key helper accepts a
management key with a project, or `LITTLEDB_API_KEY` for that key's own project;
an agents-service key is not a control API credential. `LITTLEDB_API_KEY`
does not authenticate every agent-management command.

`whoami` shows URL, organization, project and scopes, never the key. With saved
login alone it displays saved information; explicit destination/key selection
can validate it remotely. Logout removes `config.json` and `login-pending.json`
from `~/.config/littledb`. It does not revoke
remote keys or clear credentials injected into the environment.

## Help and command inventory

```sh
npx @little-stack/littledb@alpha --help
npx @little-stack/littledb@alpha deploy --help
```

In published alpha.4, `--help` prints the same summary on subcommands. Actual
help excerpt:

> secrets set|list|rm (values from stdin) | users | origins | models

Detailed flags below come from the parser and handlers. Inspect help dispatch
again before using another installed version's subcommand help. Tables include
remote mutations: select only the operation the user requested. Angle brackets
are placeholders; where `|` separates alternatives, choose one token.

### Project groups

`littledb groups` lists names in project order with their kind, parent and last
value. Names appear with the first production chat that carries them in
`signUserToken`, for example `groups: { customer: "acme" }`. Listing needs project
read access. Changes need project admin access.

- `littledb groups add <name>` adds a group before a chat sends it.
- `littledb groups set <name>` edits only the supplied fields. Both commands accept
  `--keeps-apart` or `--only-sorts`, `--inside <group>` or `--not-inside`,
  `--label <text>` and `--note <text>`. A group that only sorts can't be nested.
- `littledb groups order <name> <name> ...` takes every name exactly once.
- `littledb groups open <name> <value> ...` asks an owner in the browser to let reviews of the
  shared agent read those chats. What was said there can reach every other customer, so use it only for
  the developer's own or a made-up company. `littledb groups close` takes them out again.
- `littledb groups delete <name>` is refused for a terminal sign-in. Use LittleDB in the browser.

Select the project with `--project <slug>`. Use `--json` for the original response.
Group descriptions and order don't change memory, spending or access.

### Organizations and projects

Use the saved login at its original origin. Check `whoami` before a requested change. The five `model-connections` changes are the exception: they need `LITTLEDB_MANAGEMENT_KEY` with `manage` scope, or a project key with `admin`, because whoever saves a provider decides where every prompt goes. With only a terminal sign-in, ask the person to open Settings, Model providers. A terminal sign-in uses its approver's current role. All commands below accept `--json`.

| Command after `npx @little-stack/littledb@alpha` | Scope and result |
| --- | --- |
| `orgs show` | Saved organization identity and credential access role. |
| `projects [list]` | Projects in the signed-in organization. |
| `projects show [--project <slug>]` | Project identity and role. |
| `projects members [--project <slug>]` | Organization membership counts by role, without personal details. |
| `keys list [--project <slug>]` | Organization key metadata, or the project's keys with `--project`. Requires an owner or admin terminal sign-in. |
| `keys create <name> [--project <slug>] [--save-to <path>]` | Make a key for an app (`ingest` and `resolve`), which can't read chats. Always pass `--save-to .env.local`: it writes `LITTLEDB_URL` and `LITTLEDB_API_KEY` to the file and keeps the key off the screen. Requires an owner or admin terminal sign-in. Other keys, and revoking one, stay in the browser. |
| `audit [--project <slug>] [--about <group>] [--since <time>] [--limit <n>] [--cursor <cursor>]` | Admin audit summaries for the organization by default. Explicitly select a project for its history. `--about` accepts `anything`, `agents`, `versions`, `proposals`, `issues`, `evals`, `memory`, `models`, `keys`, `settings`, `deleted` or `reads`. Filters apply to each page of redacted results. `--since 7d` starts at UTC midnight seven days ago. Use a fixed date such as `--since 2026-12-01` to keep paging after that cutoff would change. Repeat the same scope and filters with the returned next cursor. Limit 1–100, default 50. |
| `workflows graph <slug> <branch> --version <id> [--project <slug>]` | Topology for one exact branch version. |
| `model-connections list [--org \| --project <slug>]` | Connection status and stored model IDs for the selected project or saved organization. |
| `model-connections presets [--org \| --project <slug>]` | Provider presets for the selected project or saved organization. |
| `model-connections add <provider> [--key-file <path>] [--location <place>] [--name <name>] [--label <text>] [--address <url>] [--region <global\|china>] [--skip-test] [--org \| --project <slug>]` | Save a provider's key, test it and list its models. The key comes from stdin, hidden input or `--key-file`, never from the command. `vertex` takes a Google service account's JSON file. `custom` needs `--name` and `--address`. |
| `model-connections key <name> [--key-file <path>] [--location <place>] [--address <url>] [--skip-test] [--org \| --project <slug>]` | Replace the key, or change the address or location together with the key. |
| `model-connections test <name>` / `remove <name>` `[--org \| --project <slug>]` | Test the saved key again, or remove the provider. A failed test exits with 1. |
| `model-connections models <name> (<model> ... \| --none) [--org \| --project <slug>]` | Replace the list of models that LittleDB offers from this provider. |
| `projects create <name> --slug <slug>` | Create a project as an admin. |
| `projects rename <name> [--project <slug>]` | Change just the project's display name as an admin. |
| `orgs rename <name>` | Change the signed-in organization's display name as an admin. |
| `orgs create <name> [--slug <slug>]` | Create a separate organization with a default project. Requires a current admin or owner terminal sign-in and the approver's signup and ownership eligibility. The login stays on the original organization. |

Run `littledb api GET '/v1/traces?limit=1' --project demo-project` to make one REST
request with their saved terminal login. For methods that take a JSON body,
`--data '<json>'` and `--data @file` supply it. The command uses a canonical
`/v1/<route>` on the saved origin and selects the project from `--project`,
`LITTLEDB_PROJECT` or the saved project. LittleDB enforces the saved key's
scopes. Successful JSON goes to stdout. Redirects and HTTP failures report
the status. Leave this command for the person to invoke.

**Request browser approval**

Check installed help and support for the approval page first. The client uses
the saved terminal sign-in. Choose a project in its organization
with `--project <slug>` or `LITTLEDB_PROJECT`, or use the saved project. Only
the person who authorized that sign-in can decide.

- `littledb proposals approve <id> [--note <text>]` requests a proposal decision.
- `littledb labels add <evaluator> <trace> <pass|fail|n/a> [--note <text>] [--version <id>]`
  requests one label. For 1–10 distinct evaluator and trace pairs use
  `labels add --batch <json-array>` with `evaluatorId`, `traceId`, `verdict`,
  optional `note` and optional `version` on each item.
- `littledb proposals allow <id> [json]` requests that a held ordinary proposal proceed.
- `littledb labels example <evaluator> <trace>` requests that an eligible labelled reply be added as an example.
- `littledb obligations label <obligation> <target> <json>` requests a verdict using a prepared historical hash.
- `littledb datasets attest-expected <dataset> <json>` requests a statement on exact input and expected-answer pairs.
- `littledb evaluators attest-spec <evaluator> <json>` requests a statement on an exact deterministic spec and input set.
- `littledb holdout update <json>` requests `disable`, `share`, `include` or `exclude` from a browser admin.
- `littledb traces add-score <trace> <json>` requests a person's score. Score deletion stays in the browser.
- `littledb memory decide <change> <approve|reject> --env <name>` sends one waiting shared-memory change for browser review. Name the exact environment, including `production` when applicable. Use Memory → Review for scan finds, broad previews, force, replacement edits and notes.
- `littledb guardrails request-edit <id> <json>` requests an owner review of
  a loosening edit. `guardrails request-remove <id>` requests removal.
- `littledb guardrails unlock <path> [--subject <ref>]` requests an owner review to unlock one part of an agent.
  Use the exact path that was locked.
- `littledb settings request-outcomes <json|null>` requests replacement or clearing
  of the project's definitions.
- `littledb keys request-revoke <key-id> [--no-wait] [--project <slug>]` requests
  permanent revocation of one ordinary management key. Use its public key ID.
  Only the signing terminal's owner can type the confirmation in the browser.
- `littledb models add`, `models rm` and `models limit` request approval of the
  new model list from an owner or admin when the terminal sign-in may not save it.
- `littledb api --approve <METHOD> <path> [json]` accepts the corresponding literal routes.
  Leave raw API use to the person. Keep credentials out of arguments.

For commands that accept a reason, use `--reason <text>` for up to 1,000 characters. Use `--no-wait` to print the
verified link and ID without opening a browser or polling. Otherwise the CLI
opens the link on the saved origin and polls every five seconds. If the origin
differs, direct the person to the Needs inbox. Requests expire in ten minutes
with a limit of 20 per terminal in that window. Never decide for the person or
capture a session. The CLI makes one final status check at the next interval
after timeout. Use `littledb approvals status <id> [--project <slug>]` with the
same sign-in and target project. Read selected zero-based indexes and receipts.
Denial, failure and expiry exit unsuccessfully. Some selected changes can have
been saved before a batch failed. On uncertainty, check the changes or score settlement and never
resubmit automatically.

Use `littledb workflows --help` for workflows made in LittleDB. A saved terminal
sign-in works, as does a management key with `manage` access and a project
selection, or `LITTLEDB_API_KEY` with `write` access to its own project. Edit also
needs `read` access to look up the live version. With a terminal sign-in, a person
approves or rejects a test run's step in the browser.

| Command | Effect |
| --- | --- |
| `littledb workflows create <slug> --file content.json [--name <name>]` | Creates a draft and prints its version and run address. |
| `littledb workflows draft <slug> [--json]` | Reads the draft and its version. |
| `littledb workflows edit <slug> --file content.json [--version <id>]` | Prints live shape differences for a published workflow and saves the draft. |
| `littledb workflows try <slug> --input <json or @file> [--version <id>]` | Runs the draft on one test input and waits for a result or a pending approval. Ctrl-C leaves the run active. |
| `littledb workflows publish <slug> [--version <id>]` | Publishes a draft with a valid kept plan. |
| `littledb workflows approve <slug> <runId> [--version <id>] [--approval-id <id>] [--note <text>]` | Approves the pending step and lets the hosted run continue. |
| `littledb workflows reject <slug> <runId> [--version <id>] [--approval-id <id>] [--note <text>]` | Rejects the pending step and ends the hosted run. |

Released run decisions require a project API key with `workflows:run`. Try run decisions
use the same write access as `workflows try` and require the exact draft version in
`--version`. Try displays a timed wait once. At a pending approval, an interactive
terminal offers Approve, Reject, or Skip. Without a terminal, Try prints the pinned
approval command and exits successfully. A repeated decision for the same approval ID
returns the original decision.

Use `littledb shapes <agent>` or `littledb shapes workflow:<slug>` with `read`
access to see the current shapes, changes, and available test and eval counts.
Add `--json` for the full API response, including heads, revisions, and changes.

Create and edit take `WorkflowContent` JSON. Leave out `plan` because LittleDB
supplies it. Edit, try, and publish use the current draft when you omit
`--version`. If the draft changes, review the current version before retrying.
Invoke create, edit, try, or publish only as explicitly requested.

On a server that supports additions, `littledb additions [--proposed]` lists summaries.
Use `--agent <slug>` and repeated `--for group=value` filters. For one person, use
`--for person=<id>` and any required groups. In an app without groups, use
`littledb additions preview --person u1`. Use `littledb additions preview --for
customer=acme --for team=sales --person u1` to check matches and replacements.
Pass `nextCursor` unchanged to `--cursor` with the same credential, project and filters,
even after an empty page, until null. `--json` prints recognized response fields.
A developer may see a `problem` explaining an invalid audience.
Only `littledb additions show <id> [--version <n>]` reads the selected private content.

`littledb additions add rule <name> --file <path>` also accepts `--text <text>`
in place of a file. `littledb additions add skill <folder>` reads a checked folder with
a root SKILL.md. Adding without `--for` is for everyone. Use `set <id>` with the same
file, text or folder options to write a new version for the same audience.
Use `--title <text>` on add or set, or `set <id> --clear-title`. Title-only edits
keep the content version. Treat titles and optional `by.person` writer IDs as
private. Never use a returned writer ID as a request credential. Run
`approve <id>`, `restore <id> [--version <n>]` or `remove <id>` only on explicit request.
A terminal sign-in needs a current project admin. A refusal ends the command.
Project admins can use `--fixed` on add and `littledb settings group-admin-roles
[--set <a,b> | --clear]` to configure group admin roles. Supply SDK `by`
from verified server-side app membership with a project key, using `groups: {}`
for an app without groups. SDK lists follow all pages. A write-only receipt for a
change to an existing addition contains only `ok` and `id`. Never retry it with a
different credential.

An MCP server is an addition too: `littledb additions add server <name> --url <url>
[--sign-in none|shared|person] [--header <name>] [--for group=value]`, or
`--listed <name>` for one of the project's list. With `shared`, one sign-in serves
everybody the server is for. With `person`, each person signs in, in the app.
`additions sign-in <id>` opens the server's page in the browser of the person at the
terminal and waits for them. `--key` reads a key from the keyboard or a pipe: never
ask for a key in the chat or put one into a command. `additions test <id>` lists the
server's tools, `additions sign-out <id>` ends the sign-in (`--person <id>` with
`--for` for one person). `sign in again` means that the server ended it.
`additions servers` shows what people of the app may pick from. Project admins change
it with `servers allow <name> --url <url>`, `servers disallow <name>` and
`servers set [--people|--admins off|listed|any]`. Sign in, sign out and change the
list only on explicit request. In the app's code use `db.additions.servers`, `create`,
`signIn`, `finishSignIn`, `signOut` and `test` with the verified `by`.

A rule can be about one server: `littledb additions add rule <name> --server <server name>
--text <text>` says what these people use it for or how to use it well, and the agent
reads it beside that server. `--hide <tool>`, which can repeat, takes a tool of the server away
from their chats, and `set <id> --hide-none` gives all of them back. Such rules add up
across audiences. Keep the text short: it is in every request.

Use `littledb memory pin <file>` and `littledb memory unpin <file>` with the memory file ID from `memory list`. Pass `--env <name>` for a test copy.

For `<layer>` or `--layer`, use the ID or exact `slug` from `littledb memory layers`
in the same project. For example, `littledb memory layer publish company` looks up
`company` once. Use the ID to skip the lookup or resolve an ambiguous name.

On a server with layer access support, inspect `littledb memory roles` for
names seen in production and `littledb memory layer access <layer>` for the table.
Project admins can create Personal, Team and Company drafts with
`littledb memory layers starter`, publish one with `littledb memory layer publish <layer>`
and give it to an agent with `littledb memory layer attach <layer> --agent <slug>`
(`detach` takes it off). Chats skip a draft or unattached layer. `littledb memory layers
[--agent <slug>]` lists layer IDs. To edit the table use `littledb memory layer set <layer> --role executive=write --role staff=suggest --signed-in read --anyone none`.
Repeat `--role name=level` or `--remove-role name` for distinct roles. Choose
`none`, `read`, `suggest` or `write`. Personal layers cannot take suggestions.
Removing a row allows other roles or the fallback to apply. Avoid concurrent
edits because the CLI reads and replaces the full table. `littledb memory changes [--waiting] [--env <name>]`
lists waiting summaries for the selected environment, defaulting to production. Leave decisions to a person in Memory → Review.

`settings set <agent> --turn-callback-url <https-url> [--branch <branch>]` names the
address LittleDB posts to when a turn that a trigger or schedule started has ended.
`--clear-turn-callback-url` removes it, and `settings show` prints it.

With agents service support, `settings set <agent> --memory-roles a,b [--branch <branch>]`
sets connection roles separately from keys. Use `settings set <agent> --clear-memory-roles [--branch <branch>]`
on its own to remove the override and use verified token roles again. Omitting both flags leaves
the setting unchanged. An empty role list in the API keeps a fixed list with zero roles.
`test-user <agent> --roles a,b [--branch <branch>]`
requests roles for the tester token. The default connection is production.
Use distinct names matching `[a-z0-9][a-z0-9._-]{0,62}`. Never derive roles from
browser input, chat text or a model's claims.

Use `littledb memory layer set <layer> --learn off|daily|weekly` with a shared
layer ID or slug and project admin access. A shared layer made in LittleDB starts with
`daily` and `--finds save`: findings save themselves, and learning also corrects
or removes memories that later chats show to be wrong. With `--finds wait` they
wait for a person to approve them and nothing is corrected. Older layers
start with `off` and `wait`. `memory learn list <layer>` shows what each run did.
`memory learn undo <layer> <run>` takes one run back. Undo the newest run first.

Use `littledb agents sub-agents <agent>` for the agent's named sub-agents, workflows, and
one-offs. Add `--all` to follow one-off pages and keep first-page metrics.
Use `agents sub-agent-runs <agent> <name>` or `--one-off <specHash>` for run
history. Use `traces sub-agents <traceId>` to list child runs and
`traces sub-agent <traceId> <runId>` to inspect a retained occurrence.
These are project-read commands. Add `--json` for the response,
and use `--limit` and `--cursor` on lists. Reopen the first page after a
continuation conflict.

Use `littledb traces files tr_8f2c` to list chat attachments and `littledb traces
files tr_8f2c --out ./evidence` to save the available files. Listing requires
project `read` access. Saving uses the configured LittleDB management key and
requires the Agents service's chat-history read access. The Agents request
uses `scope=any` for production and branch chats. Use `--project <slug>` to
select the project and `--json` for the response with a `path` on each saved file.
A file can be read from a trace only while its chat still holds it. A trace whose
content was not captured names no files. Each saved file is verified
and named by its SHA-256 digest and a media-type extension.

Use `littledb datasets files <datasetId> <itemId>` to list the files a test case
keeps. Listing requires project `read` access. To save the available files with
`--out`, use a LittleDB management key with `read` access to the same project.

```bash
littledb datasets files ds_41c0 it_9a27
littledb datasets files ds_41c0 it_9a27 --out ./case-files
```

A test case keeps its files after the chat is deleted. LittleDB removes them
when the end user's data is deleted. The CLI verifies each download and names
the saved file by its SHA-256 hash with an extension based on the media type.

Use `--project <slug>` to select the project. Use `--json` for the API response,
which includes a `path` for each file saved with `--out`.

Use `littledb settings set reviewer-schedule off|runs|daily|weekly [--project <slug>]` with a saved project admin sign-in on a server that supports run-based reviews. `runs` enables production run thresholds without a timer. `daily` and `weekly` also check for a timed review, which needs at least one new production run. `off` disables both triggers. Changing the schedule keeps the reviewer's cost and request size limits.

By default, 50 new production runs or 5 failed runs can trigger a review after a 6-hour cooldown. Use `littledb policy set --review-after-runs 50 --review-after-failed-runs 5 --review-cooldown-hours 6` to set these values. Supply only the flags you want to change. Counts must be whole numbers and hours can be fractional. Set any value to `0` to disable just that threshold or cooldown. For example, `littledb policy set --agent support --review-after-failed-runs 0` disables the failure trigger for `support` alone.

Use `littledb policy show` for the project's effective improvement policy. Add `--agent <agent>` to see where each effective policy value comes from, or `--json` for structured output.

Use `littledb policy keep [--project <slug>]` to confirm the project's current rules and complete the “Choose what ships by itself” step. Use a saved sign-in with project settings write access on a server that supports this confirmation. The project keeps its current policy and gates.

Use `littledb policy set` with `--goal <text>`, `--deciding-score <name>`, or `--instructions <text>`. Read instructions from a file with `--instructions @file` or from standard input with `--instructions -`. The instructions are your business rules, and the new text replaces the old one. When the old text had answers to the reviewer's questions that the new one lacks, the command prints them, so you can add them to your file. Use `--clear-goal`, `--clear-deciding-score`, or `--clear-instructions` to restore inheritance for a field.

- Repeat `--outcome-gate <name>=<margin>` to add or update gates by outcome name. Use `--outcome-gate <name>` for the default margin on a success outcome. Repeat `--clear-outcome-gate <name>` to remove specific gates. An agent edit starts from the inherited list if the agent has no list of its own and saves the resulting list as an override.
- Use `--goal-outcome <name>` to set the deciding outcome and `--clear-goal-outcome` to clear that setting at the selected scope. The deciding outcome must have a gate, and policies that name outcomes require a live trial.
- Use `--trial on` or `--trial off` to set live trials, and `--trial-min-runs <n>` to set the minimum number of runs per side. The minimum is a whole number of at least 5.

The command edits the project's policy by default. Add `--agent <agent>` to edit the agent's override. The saved sign-in needs project admin access. Changing the deciding score or outcome requires an owner's terminal sign-in. Loosening the improvement policy, such as lowering `--trial-min-runs` or setting `--trial off`, requires a terminal sign-in approved by an organization owner. An admin's terminal sign-in receives `owner_required`. If the stored policy changed after the command read it, LittleDB rejects the write.

### Gates

An eval scores a run. A gate decides whether a change can go live. With a saved terminal sign-in, run `littledb gates` to see the rules and how often each held up a recent change. Use `--json` for the server response or `--project <slug>` to select a project. Choose a gate by its key or exact name.

```sh
littledb gates show "Answer quality"
littledb gates set "Answer quality" 5 --dry-run
littledb gates set "Answer quality" 5 --agent support
littledb gates set "Answer quality" --use-shared --agent support
littledb gates set "Answer quality" show
littledb gates add eval "Answer quality"
littledb gates add outcome resolved=0.02
```

Use points for a score drop (`5` means five points), a ratio such as `1.2` for cost or speed, and a percentage such as `10%` for the error rate. Outcome margins use the outcome's units. Use `on` or `off` for policy switches and `stop` or `show` for an eval's role. Adding an existing eval sets its role to stop changes. Trust checks still apply. For guardrails, follow the existing draft and approval commands.

Before saving, `set` previews the effect on recent results where measurements are available. Past decisions stay unchanged. Use `--dry-run` to preview only. The same owner and version checks as `policy set` apply to policy changes. If someone else saved first, read the policy again before retrying.

Use `--agent support` (or `--agent workflow:check` for a workflow) to select one agent. A policy edit then writes only that agent's override. An agent's list of score limits replaces the project list, so the first edit starts from the inherited list. `--use-shared` removes just the selected score's entry and uses the shared margin. Eval roles apply to the eval itself and cannot be overridden per agent.


On servers with memory environments, pass `--env <name>` on `littledb memory
people`, `memory people open`, `memory people forget` and `memory list <layer-id>`
to select a memory environment. Production is the default. Scoped app
Forget uses a signed-in project admin session with `LITTLEDB_SESSION_TOKEN`
and an explicit project selection through `--project` or `LITTLEDB_PROJECT`.
For managed People Open, pass `--agent <slug-or-id>`. The CLI resolves a slug
in the selected project. For managed People Open and Forget, `--env <name>`
selects the memory environment and `--scope branch:<name>` is the older
spelling for the same environment.

Use `littledb memory documents list <layer>` for live document metadata in a shared
copy. On list, pull, add, Tidy, People Open and Forget, select the exact copy
with repeated `--group name=value` flags, including all layer keys. For example,
use `--group customer=acme --group team=sales`. Keep the same groups across
commands. Never retry a refusal with fewer groups. Use the memory file ID with `documents show <file>` for current metadata
and `documents get <file> [--out <path>]` to save one original. Use `documents pull
<layer> --out <folder>` to save a whole copy in a new folder with `manifest.json`.
Carry the selected `--env` and `--project` across commands. LittleDB checks the same
credential and current revision when redeeming each short-lived ticket. A denied or
expired download fails, and the CLI verifies size and SHA-256 before saving. Keep
originals on disk and use the manifest or metadata to report what was saved.

Use `memory documents add <layer> <path>` to keep a local original in a writable
shared copy. The default path matches the web app (`Rate sheet.pdf` becomes
`rate-sheet.md`). Set `--memory-path` to choose a different path and
`--summary` for a one-line description. `memory documents replace <file> <path>`
preserves the memory path and text. LittleDB binds the current revision or the ID
passed with `--revision`. Both commands require a saved terminal sign-in with
project write access. Approve the exact file and destination in the browser.
With `--no-wait`, a ready approval uploads immediately and a pending approval
prints the browser link and exits. Repeat the command with the same sign-in and
file to resume or recover a result that is still live. Both commands accept
`--content-type` and use the existing 25,000,000-byte upload limit.

Use `memory changes document <change> --path <path> [--suggestion <id>]
[--out <path>]` to save a waiting Review original with a decision-maker's
`LITTLEDB_SESSION_TOKEN`. Carry the selected `--env` and `--project`. The CLI verifies
the exact edit's byte count and returns `sha256Verified: false` for waiting originals.

| Memory environment command | Effect |
| --- | --- |
| `littledb memory env list` | List environments, layers and branch assignments. |
| `littledb memory env create <name>` | Create a test environment. |
| `littledb memory env use <name> --agent <slug> --branch <branch>` | Assign the agent branch to a test environment. |
| `littledb memory env unassign --agent <slug> --branch <branch>` | Restore the branch's default environment. |
| `littledb memory env layer <name> <layer> (--own \| --reads-production)` | Set a layer mode using its LittleDB layer ID or slug. |
| `littledb memory env clear <name> --yes` | Clear the test environment's own copies, history and waiting changes. |

Environment changes require project admin access. Names must match
`[a-z0-9][a-z0-9._-]{0,62}`. Use the environment selected by the person and
pass `--yes` for Clear or Forget only when they have confirmed the action.

Ask LittleDB and reviewer memory live at the organization level. Use
`littledb org memory list` for the general part or add `--project <slug>`
for a project's part. Use the same selector on `show`, `add`, `edit`, `remove`,
`pin`, `unpin`, `history` and `restore`. Add and edit take `--file <path>`
or `--file -` for UTF-8 input with a title on the first line and the body on
subsequent lines. Use `list --removed` to find a removed memory for restoration.
`list`, `show` and `history` accept `--json`.

Use `littledb me memory list|show|edit|remove|pause|resume` for the person's own
**About you** memory. It requires the person's browser-approved terminal sign-in,
currently available to organization owners and admins. Organization memory
request decisions happen in the browser.

Organization skill commands require a current admin's browser-approved terminal
sign-in. Use `littledb skills list` to find a name or ID and see its latest
version, archive status and agent count. `littledb skills show <skill> [--version <n>]`
includes the selected version's files. `littledb skills archive <skill>` reports
the effect on existing pins. Pass `--yes` to archive while keeping those pins.

| Command syntax | Effect |
| --- | --- |
| `npx @little-stack/littledb@alpha help` | Print summary; `--help` also works. |
| `npx @little-stack/littledb@alpha login [--url <your-LittleDB-URL>] [--project <slug>] [--key <management-key>]` | Browser approval on hosted LittleDB unless another address is named, or validate/save a management key. |
| `npx @little-stack/littledb@alpha logout` | Remove local sign-in files. |
| `npx @little-stack/littledb@alpha whoami [--url <your-LittleDB-URL>] [--project <slug>] [--key <management-key>]` | Show selected identity/scopes. |
| `npx @little-stack/littledb@alpha build [folder] [--name <name>] [--out <file>]` | Bundle one folder locally; default `.`. |
| `npx @little-stack/littledb@alpha deploy [folder] [--branch <branch>] [--name <name>] [-m <message>] [--dry-run] [--rotate-tracing-key]` | Bundle/upload one agent; default `.`. |
| `npx @little-stack/littledb@alpha deploy [folder] --all --branch <branch> [-m <message>] [--dry-run] [--rotate-tracing-key]` | Bundle/upload workspace; default `agents`; forbids `--name`. |
| `npx @little-stack/littledb@alpha deploy [folder] --exact` | Deploy to production and drop LittleDB's own change to the agent's code. Without it that change stays live on the new code, or comes back as a proposal when you edited one of the same files; the command says which. |
| `npx @little-stack/littledb@alpha agents` | List agents and production pointers. |
| `littledb agents code-editing <agent> [--project <slug>]` | Show as JSON whether reviews may change the agent's code. Needs project read access. |
| `littledb agents code-editing <agent> --mode off\|propose\|automatic [--project <slug>]` | Set whether reviews may change the agent's code. `propose`: a person allows each code change before any user gets it. `automatic`: the improvement policy decides, as for every other change. Only an owner can widen it. Do that only when they asked for it. A deploy keeps the setting. |
| `npx @little-stack/littledb@alpha status <agent>` | Inspect the production code deployment, the LittleDB prompt version live on production, any running trial, branches and schedules. |
| `npx @little-stack/littledb@alpha versions <agent> [--branch <branch>]` | List code deployments and recent LittleDB versions separately. LittleDB versions show production live and trial markers. `--branch` filters code deployments only. |
| `npx @little-stack/littledb@alpha history <agent>` | Inspect pointer/deployment history. |
| `npx @little-stack/littledb@alpha promote <agent> <branch-or-vN> [--to <branch>]` | Move target pointer to an existing deployment. |
| `npx @little-stack/littledb@alpha rollback <agent> [--branch <branch>] [--to vN]` | Move a branch back, optionally to a named version. |
| `npx @little-stack/littledb@alpha production <agent> <branch>` | Select the branch followed by the stable production URL. |
| `npx @little-stack/littledb@alpha branch delete <agent> <branch>` | Remove branch URL; retain versions. |
| `npx @little-stack/littledb@alpha url <agent> [--branch <branch>]` | Print production or branch connection URL. |
| `npx @little-stack/littledb@alpha secrets set <agent> <NAME> [--branch <branch>]` | Read value from stdin/hidden input. |
| `npx @little-stack/littledb@alpha secrets list <agent>` | List names, timestamps and all branch scopes. |
| `npx @little-stack/littledb@alpha secrets rm <agent> <NAME> [--branch <branch>]` | Remove one override. |
| `npx @little-stack/littledb@alpha secrets set <NAME> --all-agents` | Read a project-wide value from stdin/hidden input. |
| `npx @little-stack/littledb@alpha secrets list --all-agents` | List project-wide names. |
| `npx @little-stack/littledb@alpha secrets rm <NAME> --all-agents` | Remove project-wide value. |
| `npx @little-stack/littledb@alpha datasets import <file> [--name <dataset>] [--input <column>] [--expected <column>] [--tags <column>] [--project <slug>]` | Create a dataset from a CSV or JSONL file. Columns are guessed when you leave the options out. Running the same import again adds nothing twice. Works with a terminal sign-in, a project key with `write` or a management key with `manage`. |
| `npx @little-stack/littledb@alpha datasets export <datasetId> [--format jsonl\|csv] [--out <path>] [--project <slug>]` | Save every test case, archived ones too. An existing file is never overwritten. |
| `npx @little-stack/littledb@alpha traces export [filters] [--session <id>] [--since <time>] [--until <time>] [--out <path>] [--project <slug>]` | Save the matching runs as JSONL, with the same filters as `traces list`. A time is a date or a stretch until now, such as `90m`, `24h` or `7d`. Hidden text stays hidden. An existing file is never overwritten. |
| `npx @little-stack/littledb@alpha traces export --full [filters] [--whole-sessions] [--leave-out words,instructions] [--real-ids] [--out <path>] [--project <slug>]` | Save one JSON file to debug from, to give to a colleague or a coding agent: each run with all its steps, the agent's settings and the versions that ran. Needs `--session`, `--ids` or `--since`. Keys and sign-ins are replaced with `[hidden key 1]`, people's ids and email addresses with `person 1` or `email 1`. |
| `npx @little-stack/littledb@alpha settings show <agent> [--branch <branch>]` | Print connection `memoryKeys` and `memoryRoles`, the agent's attachment settings, and `users`, `allowedOrigins` and `limits` when available. For memory roles, `null` means no override and `[]` fixes zero roles. |
| `npx @little-stack/littledb@alpha settings set <agent> --save-automatic-requests on\|off [--project <slug>]` | Save what automatic runs were asked, so they can become test cases. Off by default. Answers are never saved by this setting. A terminal sign-in needs the owner or admin role. |
| `npx @little-stack/littledb@alpha settings set <agent> --memory-keys '<json>' [--branch <branch>]` | Replace fixed memory keys for production or the selected branch. Use `'{}'` to clear them. A fixed value takes precedence over the same group in a signed token. |
| `npx @little-stack/littledb@alpha settings set <agent> --users signed --allowed-origins '["https://app.example"]' --limits '{"maxSteps":20}'` | Set any of these agent access fields through the production settings route. Requires project `write` permission. A terminal sign-in needs the owner or admin role. |
| `npx @little-stack/littledb@alpha settings set <agent> [--documents-for-model auto\|pages\|text] [--image-edge 2048\|originals] [--max-file-bytes <positive integer>\|model] [--earlier-files send\|omit]` | Update the supplied production attachment settings with project `write` permission. Use `model` to restore the model's upload limit and `send` to resume sending earlier files. |
| `npx @little-stack/littledb@alpha test-user <agent> [--branch <branch>] [--groups '<json>'] [--name <name>]` | Print a ten-minute tester token as JSON for production or the selected branch. The token is a chat credential. |
| `npx @little-stack/littledb@alpha users <agent> anonymous\|signed` | Choose visitor authentication mode. |
| `npx @little-stack/littledb@alpha users list <agent> [--branch <branch>]` | Page through production or branch end users. |
| `npx @little-stack/littledb@alpha users export <agent> <user> [--branch <branch>] [--out <file>] [--files 0\|1]` | Export user data; no `--out` means stdout. |
| `npx @little-stack/littledb@alpha users delete <agent> <user> [--branch <branch>] --yes` | Delete scoped user data; inspect completion/retained data. |
| `npx @little-stack/littledb@alpha origins <agent> <origin,...\|*>` | Set allowed website origins. |
| `npx @little-stack/littledb@alpha chat <agent-or-url> [--branch <branch>] [--chat <id>] [--context <json>] [--file <path> ...]` | Read stdin or open an interactive terminal. An agent name uses the existing developer tester credential for the selected connection, including on a private agent. A raw URL uses an anonymous identity. Repeat `--file` to attach files of any kind to the first message, or queue one with `/file <path>`. The agent opens kinds that no model reads, such as a zip, in its shell. An empty line sends queued files or exits. |
| `npx @little-stack/littledb@alpha schedules <agent>` | Inspect production schedules. |
| `npx @little-stack/littledb@alpha schedules run\|pause\|resume <agent> <id>` | Queue, pause or resume a production schedule. |
| `npx @little-stack/littledb@alpha triggers [--failing] [--project <slug>] [--json]` | List every production schedule and trigger in the project, or only the failing ones. Needs a terminal sign-in. |
| `npx @little-stack/littledb@alpha triggers <agent> [--scope <scope>]` | List triggers with owner, scope and any spend-cap reset. The production list includes schedules. |
| `npx @little-stack/littledb@alpha triggers show <agent> <id> --owner <owner>` | Read trigger details. Add `--source` for pinned source with verified project provenance. |
| `npx @little-stack/littledb@alpha triggers logs <agent> <id> --owner <owner>` | Read retained fire, failure and cap-window deferral records. Use `--json` for status and reason codes. |
| `npx @little-stack/littledb@alpha triggers run\|pause\|resume\|approve\|decline\|remove <agent> <id> --owner <owner>` | Manage a trigger after `littledb login` for the selected project, with current project write permission. Use `run --fire` to skip its check. |
| `npx @little-stack/littledb@alpha triggers approval <agent> auto\|ask [--scope <scope>]` | Change trigger approval for production or a branch with project write permission. |
| `npx @little-stack/littledb@alpha limits <agent> [<limit-flags>]` | Read limits, or patch supplied limits. |
| `npx @little-stack/littledb@alpha retention <agent> [--idle-days <n>\|--off]` | Read/set idle-user retention. |
| `npx @little-stack/littledb@alpha webhooks <agent> [--callback-hosts <host,...>\|--no-callbacks]` | Inspect webhook configuration; optionally set callback hosts. |
| `npx @little-stack/littledb@alpha email <agent> [--enable\|--disable] [--allow <domain-or-address,...>]` | Read/change email settings; hosted inbound delivery is unavailable. |
| `npx @little-stack/littledb@alpha user-secret <agent> [--rotate]` | Print signing secret, or replace it; keep output server-side. |
| `npx @little-stack/littledb@alpha models [list]` | Inspect allowed models, payer and effective selection. |
| `npx @little-stack/littledb@alpha models events [--since <date>] [--json]` | List catalog events with the assessment summary, any replacement model, and matching upkeep paths when available. |
| `npx @little-stack/littledb@alpha models limits [--json]` | Inspect context and output limits, their sources, and automatic values for overridden models. |
| `npx @little-stack/littledb@alpha models limit <provider/model> [--context <tokens\|auto>] [--output <tokens\|auto>] [--reason <text>] [--no-wait]` | Set or clear the named project overrides for an allowed model. With a terminal sign-in, the person approves it in the browser. |
| `npx @little-stack/littledb@alpha context [--agent <name>] [--json]` | Inspect effective context and output settings and their sources. Use JSON for full summary instructions. |
| `npx @little-stack/littledb@alpha context set [--agent <name>] [--compress-at <tokens\|N%>] [--prepare-at <tokens\|N%\|off>] [--keep <tokens>] [--summaries on\|off] [--summary-model <id\|same>] [--summary-instructions <text\|none> \| --summary-instructions-file <path>] [--max-summary-cost <usd>] [--max-output <tokens\|none>] [--off\|--inherit]` | Update saved context settings at the project or agent level. |
| `npx @little-stack/littledb@alpha models add <provider/model> [--credits\|--own-key] [--default] [--reason <text>] [--no-wait]` | Add/update choice; select payer explicitly. With a terminal sign-in, the person approves it in the browser. |
| `npx @little-stack/littledb@alpha models rm <provider/model> [--reason <text>] [--no-wait]` | Remove choice; cannot remove the final model. With a terminal sign-in, the person approves it in the browser. |
| `npx @little-stack/littledb@alpha models use <provider/model-or-default> --agent <agent> [--harness <slug>] [--now\|--branch <branch>] [-m <reason>]` | Propose, switch immediately, or set branch override. |
| `npx @little-stack/littledb@alpha spend [--by <name,name>] [--where <name>=<value>] [--key <key>] [--per day\|month] [--from <day>] [--to <day>] [--csv\|--json]` | What the project's hosted agents cost, by the groups that the backend signs and by `user`, `agent`, `model` and `purpose`. Days are in UTC, `--to` included. `--csv` has a `key` for each combination and the exact amounts. |
| `npx @little-stack/littledb@alpha budgets --by-day [--from <day>] [--to <day>] [--json]` | What LittleDB's own work cost on each UTC day, the last 30 days by default. |
| `npx @little-stack/littledb@alpha credits` | Read account, caps, stored files and usage. |
| `npx @little-stack/littledb@alpha gateway-keys create --label <name>` | Create a key for model calls on project credits. Requires a browser-approved terminal sign-in with current deploy access. Save the key shown once in a backend secret store. |
| `npx @little-stack/littledb@alpha gateway-keys list` | List active gateway key metadata for the selected project. |
| `npx @little-stack/littledb@alpha gateway-keys revoke <id>` | Revoke one gateway key. Calls started after success are refused. |
| `npx @little-stack/littledb@alpha listen --agent <agent> --path <route> [--path <route>] [--branch <b>] [--forward <http://localhost:3000>] [--print-address]` | Let a hosted agent call an app on this computer, with no tunnel: MCP, the agent's own fetch, params refresh and turn callbacks. Deploy with the `--print-address` address. Only the named routes, for that agent and branch, with a terminal sign-in that has deploy access. |
| `npx @little-stack/littledb@alpha listen list` / `listen --agent <agent> --end` | List the project's listen addresses; end your own. |
| `npx @little-stack/littledb@alpha credits buy <usd>` | Create checkout link; payment is separate. |
| `npx @little-stack/littledb@alpha credits caps [--user-day <usd\|off>] [--project-month <usd\|off>] [--agent-minute <n\|off>]` | Patch at least one cap. |
| `npx @little-stack/littledb@alpha credits auto --below <usd> --amount <usd>` | Configure automatic top-up. |
| `npx @little-stack/littledb@alpha credits auto off` | Disable automatic top-up. |
| `npx @little-stack/littledb@alpha credits compute [off\|record\|credits]` | Read/request compute mode; service policy can refuse it. |

### Site settings

On servers with site settings, start with `littledb sites list --project shop --json`. Check the project and copy the exact site ID before changing or removing a site. All four commands accept `--json`.

```bash
littledb sites add Shop --origin https://shop.example.test --repository sample/shop --project shop
littledb sites set <site-id> --origin https://shop.example.test --origin http://localhost:4100 --project shop
littledb sites set <site-id> --repository sample/shop --branch main --folder apps/shop --publish pull-request --project shop
littledb sites remove <site-id> --project shop --yes
```

A saved terminal sign-in can list sites with project read access. Changes require an existing project admin key (`LITTLEDB_API_KEY`) or an organization key with `manage` access (`LITTLEDB_MANAGEMENT_KEY`). Use one key at a time. An organization key needs a project slug from `--project` or `LITTLEDB_PROJECT`. A project key selects its own project and the server checks any supplied slug. If the flag and the environment disagree, the command stops. A 403 ends the request without retry or browser approval.

LittleDB's own agent edits a site, unless you name a managed agent that is installed in the project with `--agent`. The default is `--publishers admins`. Use `--publishers members` to include members. Give one to 16 unique exact HTTPS origins or HTTP on localhost, without paths or trailing slashes.

`set` changes only the supplied fields. Use `--name` to rename a site. Repeated `--origin` values replace the entire list. **Supplying `--repository` or `--hosted` replaces the entire source.** Include every override you want to keep. GitHub defaults to branch `main`, folder `.` and `--publish pull-request`. Only `set` accepts `--publish merge`. The optional `--setup`, `--dev`, `--check` and `--port` values are stored as settings. These commands never run them or contact GitHub.

### Alerts

With a saved terminal sign-in of a project admin, `littledb alerts` shows what LittleDB sends when a project needs a person, and where it goes.

```sh
littledb alerts
littledb alerts add email
littledb alerts add slack @slack-webhook.txt --channel "#agents"
littledb alerts add webhook https://alerts.example.com/littledb
littledb alerts set slack errors-jumped off
littledb alerts test "#agents"
littledb alerts remove "#agents"
```

The alerts are `waiting` (a fix waits for you), `rolled-back`, `model-key-failing`, `errors-jumped` and `spend-jumped`. Each is on or off for email, for Slack and for webhooks. `add email` uses the verified address of the person who signed in, on a server with email set up. A Slack incoming webhook URL is a secret, so pass it as `@file` or `-`. `add webhook` makes a signing secret and prints it once. Give your own with `--secret @file`. After five failures in a row LittleDB stops sending to a destination, and `alerts retry` starts it again. Name a destination by its ID or by the name in the list.

## Personal inbox, views and Ask

Use the saved browser-approved terminal login at its original origin. These commands use the approver's current access in that organization. Ordinary management and project keys are refused. Keep private messages and filters out of logs. Use `--json` for structured output.

- `littledb inbox [--tab needs|updates|done] [--scope mine|all]` lists a page. Use `inbox counts` for totals. Use `inbox read|unread|archive|restore <item-id> ...` to change only the signer's marks. `inbox read-all --tab <tab>` defaults to `mine`.
- `littledb views` lists personal and shared views. `views create <name> --filters '{"owner":"me"}'` starts private. `views update <view-id>` accepts `--name`, replacement `--filters`, `--position`, `--shared` or `--private`. `views remove <view-id>` deletes it. `views issues --for person` lists the issues that wait for a person, and `--for memory_check` those that the daily check of shared memory works on. `views issues [<view-id>]` and inbox pages take `--limit` and `--cursor`. `views counts [--project <slug>]` returns project totals.
- `littledb ask [<session-id>] "<message>"` submits and follows an Ask turn. Select a project with `--project <slug>`. Use `--no-wait` to return early. `ask stream <session-id>` polls again and `ask stop <session-id>` requests a stop. Use `ask list`, `create`, `show`, `update`, `seen` and `remove` for session management. A failed turn exits with status 1 and prints the reason when LittleDB gives one (`session.error` in `--json`).
- Read reply sequences with `ask show <session-id>`. Use `ask ratings <session-id>` before `ask rate <session-id> <seq> up|down`. Repeating a thumb clears it. Only rate a reply at the person's request. Leave pending tool decisions to the person in the app.

## Ask for a fix

- `littledb fix "<what's wrong>" --agent <slug> [--project <slug>] [--no-wait]` uses the saved terminal sign-in. It sends the person's words to Ask and follows the reply. With `--no-wait`, it prints the session and link immediately. Give the link to the person to answer questions. When Ask shows a fix card, only they can mark replies and start the fix in the browser.
- `littledb fix status <issue>` shows steps and the next action. Leave approval to the person. `littledb fix list [--agent <slug>]` shows recent fixes. Both need project `read` access.
- `littledb fix check <issue>` retries the eval on the existing marks with project `write` access. Use it only when asked to retry.
- `littledb fix review <issue> [--project <slug>] [--json]` starts the review again after it broke off, was stopped or found nothing. It needs project `write` access. Run it only when the person asks.

Use an issue number or ID. Status, list, check and review accept `--project <slug>` with a terminal sign-in or management key. A project key in `LITTLEDB_API_KEY` selects its own project, so omit `--project`. All five commands accept `--json`.

## Checks from files

Use `littledb checks apply <folder>` with a saved terminal sign-in, or with a
project `LITTLEDB_API_KEY` that has both `read` and `write`. It creates missing
evals and cases. `--dry-run` only shows them. Existing content is compared and preserved. The file
directories are `evals/`, `cases/` and `guardrails/`. Pass `--guardrails` only
when the user requests compilation, which may incur reviewer charges. The
command prints unsaved drafts for review in the app.

Expected answers require a person's import attestation. The CLI can send an
approval request for the signed-in project, or print `datasets attest-expected`
commands to run later. `--no-approval` asks for none: the person confirms the
answers with **Review answers** on the dataset's page. `deploy --checks` applies checks after uploading each
agent. Checks and practice files stay out of deployed agent source and bundles.

## Improvement reads and agent authoring

Use the saved `littledb login` for these commands. The approving person's current role applies. Pass `--project <slug>` to project commands. The saved organization determines the memory request list. Treat notes, trace excerpts and knowledge metadata as private.

- `littledb queue --subject harness:desk` shows the subject's queue. Use `littledb queue --proposal <id>` for bundle membership and `littledb proposals comments <id>` for comments.
- `littledb reviews start <agent> [--focus <text>] [--max-cost <usd>]` starts a review, which costs money. Where a group keeps things apart, add `--group customer=acme` for the chats of one customer (repeat it for each group that keeps things apart, or for `person=<id>`), or `--shared` for the agent they all use. `littledb reviews list [<agent>]`, `reviews show <id>` and `reviews stop <id>` go with it.
- `littledb settings set personal-additions live|ask` says whether a rule or skill that a review writes for one person is used at once or waits for a yes.
- `littledb reviews coverage` reads scheduling and coverage. `littledb reviews traces --subject harness:desk [--environment production|trial|experiment|any]` searches reviewer-visible traces and defaults to production. Use `nextOffset` to continue. See `--help` for score, version and feedback filters.
- `littledb org memory requests [--json]` follows cursors through visible waiting requests. Keep decisions in the browser.
- `littledb installations show <subject>` reads the verified descriptor. Only use `littledb installations revoke <subject> <installation-id>` for a requested revocation with settings write permission. Never infer registration or new capabilities.
- `littledb traces compare <a> <b> [--project <slug>] [--json]` reads two recorded runs in the selected project and aligns their steps.
- `littledb traces rerun <trace> [--instructions <text|@file|->] [--model <provider/model>] [--reasoning <level>] [--project <slug>] [--json]` sends a run's saved message to its agent again with that change to the live version, waits, and prints the old and the new answer with their evals. It calls the model, so it costs money. Only tools that read run, and nothing goes live. Use it to check a change before you propose it. `--list` shows the tries on a run and `--stop` ends the one that is going.
- `littledb traces flag <id> --span <span-id> --comment <text> [--expected <text>] [--selection <json>]` writes an annotation. A selection includes `quote` and optional `prefix`, `suffix` and `path`.
- `littledb guardrails draft <text|@file|-> [--subject <ref>]` uses the reviewer model and can cost money. It leaves existing guardrails unchanged.
- `littledb guardrails lock <path> [--subject <ref>]` keeps a file (`agent/prompt.md`), a folder (`agent/skills/`) or a setting (`agent/settings.json#model`) as it is. No automatic change can touch it. People still can. Without `--subject` it holds for every agent of the project.
- `littledb guardrails list [--subject <ref>]` lists the rules and locks.
- `littledb access show <agent>` lists what code that LittleDB changed may use beyond the developer's code (sites, MCP servers, a machine, triggers without approval), and what open proposals ask for.
- `littledb access allow <agent> (--proposal <id> | --access <json|@file|->)` allows it for the agent, and starts the tests of the proposals that waited for it. This is the developer's decision: name the site and the secret, and run it only when they asked for it. `--access` takes entries such as `[{"kind":"site","host":"api.example.com","auth":{"bearer":"API_KEY"}}]`.
- `littledb access remove <agent> <access-id>` takes it back. LittleDB refuses that while a live version, a trial or a test uses it.
- `littledb lab list <agent>` lists the scripts and notes that LittleDB's reviews of an agent keep for its next review. `lab show <agent> <file>` prints one, `lab set <agent> <file> <text|@file|->` writes one and `lab remove <agent> <file>` deletes one. The agent never reads them. A note is what a review thought, so check it before you rely on it. `lab off <agent>` stops reviews from reading and keeping files, and `lab on <agent>` starts it again.
- `littledb cases list <agent>` lists runs worth adding as test cases. `reason: "review"` is a wrong answer with the right one that a review suggests, and `reason: "unseen"` one that a person complained about. `cases add <agent> <run> <text|@file|->` makes a run a test case with the right answer, and `cases dismiss <agent> <run>` drops it. Every later change is tested against that answer, so ask the user what the right one is. Don't confirm a suggestion yourself.
- `littledb questions list [--status open|answered|dismissed]` lists the business rules that LittleDB's reviews ask the owner for, one per issue. `questions answer <issue> <answer|@file|-> [--every-agent]` adds the answer to the agent's business rules, or to those of every agent, and `questions dismiss <issue>` says that there is no such rule. Every later review follows the answer, and an issue has only one question, so ask the user. Don't answer from the code, the prompt or your own judgment.
- `littledb agents create <agent> --model <provider/model> --instructions <text|@file|-> [--allowed-origins <json>]` creates the agent and publishes initial content. The command warns on stderr if the new agent allows anonymous users from any origin. Folder deployment uses the existing `deploy` command.
- `littledb agents knowledge <agent> --expected-version <version-id> --files @files.json` publishes a complete replacement list of stored file metadata. Use the current content version ID. An empty array clears the list. On conflict, inspect the newer version before retrying.
- `littledb test-user <agent> --memory-env <env> [--branch <branch>] [--groups <json>] [--name <name>]` requires an existing non-production memory environment. It pins the connection and deployment. Keep the returned token out of logs and messages. Never fall back to an ordinary tester after failure.

Flags, drafts, creation, knowledge and test memory require project write access. Plain management and project keys cannot stand in for the approving person on person-only routes.

## Outcomes

Use `npx @little-stack/littledb@alpha outcomes` outside a project with the CLI installed. In an authorized project, developers can define how outcomes are counted, record an outcome, inspect its session match, withdraw it, or read costs by agent version.

| Command | What it does |
| --- | --- |
| `outcomes [--json]` | Show the project's definitions. JSON includes the settings response. |
| `outcomes define <name> --type success\|number\|amount --mature-after <time> --missing zero\|unknown [--better higher\|lower] [--currency <CCC>]` | Add or replace a definition. Use hours or a suffix, such as `72`, `72h`, `3d` or `0.5h`. Amount definitions require a currency. |
| `outcomes remove <name>` | Remove one definition. |
| `outcomes add <session> <name> [--value <n>] [--label <text>] [--amount <n> --currency <CCC>] [--at <time>] [--provisional] [--id <id>] [--revision <n>] [--json]` | Record an outcome with a value, a label, or both. Use `--provisional` for an outcome that can still change. |
| `outcomes list [--session <id>] [--name <name>] [--since <time>] [--until <time>] [--limit <n>] [--cursor <cursor>] [--json]` | List outcomes newest first and mark results that have no matching conversation. Continue with the same filters and the next cursor. |
| `outcomes stats <agent> [--days <n>] [--json] [--project <slug>]` | Show session and outcome costs by version for an agent slug or public subject ID. Use a positive whole number for `--days`. |
| `outcomes withdraw <session> <outcome-id> [--revision <n>]` | Withdraw the specified outcome from its session. |

Use RFC 3339 timestamps for `--at`, `--since` and `--until`. The list filters also accept ages such as `24h` or `7d`. Use `--json` on definitions, add, list or stats to print the service response.

`--project <slug>` selects the project for a management key and verifies the scope of a project API key. Viewing definitions, listing outcomes and running stats require `read` for both key types. Project keys require `admin` to edit definitions and `ingest` to add or withdraw outcomes. With a management key, use `manage` to change outcomes.

Version costs cover all sessions attributed to that version, and outcome costs cover counted sessions, including sessions counted as zero. Cost per success includes the cost of failures.

Definition edits read and replace the project's definitions. Two edits made at the same time can overwrite each other.

```sh
littledb outcomes define resolved --type success --mature-after 72h --missing zero
littledb outcomes define pnl --type amount --currency USD --mature-after 1d --missing unknown
littledb outcomes
littledb outcomes add sess_123 resolved --value 1
littledb outcomes list --name resolved --since 24h
littledb outcomes stats support --days 90
littledb outcomes withdraw sess_123 out_0a4c2b627b3e110f480c3b70d39e7056
littledb outcomes remove pnl
```


## Set up a migration

Use `littledb migrate [folder] [--agent claude|codex|all] [--force] [--json]`
to install the packaged migration skill. The CLI guesses the stack from
local manifests and installs for the agents it finds on a vetted PATH, or
both if it finds neither. Open Claude Code and enter `/littledb-migrate`,
or open Codex and enter `$littledb-migrate`. Review any local edits before
using `--force`.

On Unix, the person can launch their own signed-in agent with
`littledb migrate --run --agent claude|codex --trust-project`. Explicit
trust includes checkout-controlled hooks, configuration and code. It does
not provide a sandbox. The command asks before launch. `--yes` confirms
launch without a terminal and still requires explicit trust. Claude Code
gets file and skill tools. Under `--run`, Claude Code cannot run
`littledb migrate check`. To have Claude Code run the checks, start it yourself
without `--run` and approve the command when it asks. The launch keeps the shell
unavailable because Claude Code permits some Bash commands without approval.
See [Claude Code permissions](https://code.claude.com/docs/en/permissions).

Codex requires a Git work tree and keeps its workspace-write sandbox and
approval checks. The launch puts the current LittleDB CLI first on `PATH`.
The agent can use `littledb migrate check --run-project` through that launcher
for local checks inside the trusted checkout. Use the interactive path for
project agent settings, an installation inside the checkout, or a setup that
cannot create a private launcher directory outside it. Managed policies still
apply.

Read `littledb-migration/plan.md` or `report.md` before continuing with
`--continue --say "<your answer>"` from the same folder. The private,
Git-ignored `littledb-migration/run.jsonl` records the exact session ID,
shell call events, usage and exit status without storing command text, prompt
text, tool output or answers.
The coding agent maintains its own session history.

## Check a migration

Use `littledb migrate check [folder] [--json] [--only <id,id>] [--run-project]` or the alias
`littledb doctor` with the same arguments. The folder defaults to the current
working directory. The check IDs in report order are `folder`, `instructions`,
`build`, `connectors`, `typecheck`, `smoke`, `login`, `tracing-key`, `parity`,
`deployed`, `turn` and `trace`.
Select just the checks needed for the current migration step with `--only`.

Use `--json` to read one versioned report from stdout. Exit `0` means the
selected checks had no failures, `1` means a check failed and `2` means the
arguments need correction. Read each check's `status`, `detail` and any `fix`.
Build, typecheck and smoke are skipped by default. Add `--run-project` only
for a trusted project the person has authorized you to execute. The CLI
loads the agent modules and runs the project's local TypeScript compiler
and smoke script as selected. Build and smoke set `LITTLE_DEMO=1` for
projects that support it. The child receives a limited environment with
settings such as `PATH`. The CLI does not forward keys or load dotenv
values into the child environment. Project code can read files and
credentials, write files and use the user's network permissions.

Keep at least five before-and-after cases in `littledb-migration/parity.jsonl`.
Each line needs an `id`, string `input` or `{ "messages": [...] }`, and string
`expected.output`. Optional fields are `expected.toolCalls` and `note`. The
parity check validates the file format and case count.

The last three checks are skipped by default. For live verification, the
developer signs in with `littledb login` and runs the command for their route.

```sh
littledb migrate check agents/support --live --branch migrate
littledb migrate check --live --trace <id> --only trace
```

Use exactly one of `--branch <name>` and `--trace <id>` with `--live`.
`deployed` checks the branch and version. `turn` sends one real message,
which makes a model call billed to the project and can run tools. `trace`
looks for the resulting trace. When selecting `trace` in `--only`
with a branch, also select `turn`. `--agent <name>` overrides the lowercased
folder name. `--message <text>` replaces the default request for a one-word
reply. A warning marks production traffic when you choose a production
branch.

Use `--trace <id>` for a trace from your own host or after sending a message
from the app. It skips `deployed` and `turn`. `--wait <seconds>` bounds the
trace reads, with a default of 17 seconds based on the exporter's retry
settings. Ctrl-C interrupts the turn. Live checks work independently of
`--run-project`, and `doctor` accepts the same flags.

## Preview a migration report

Run `littledb migrate report [folder] [--show]` to print a JSON preview locally.
It summarizes the migration stage, check outcomes, recorded agent usage and
gaps in the migration guide. Review the preview for personal or project details.
Edit `littledb-migration/status.json` to update the gaps and run the command again.

The gaps are free text written by the coding agent. The CLI filters patterns it recognizes,
and you should read the exact preview before sending. Use `littledb migrate report --send`
and answer yes at a terminal to send to the signed-in LittleDB install. The launcher for
`migrate --run` only runs checks. The terminal prompt is a CLI safeguard. The server
authenticates the management key and cannot verify who approved the send. LittleDB records
the sending organization under a pseudonym.

When `littledb-migration/` exists, `migrate check` and `doctor` append check IDs,
statuses, codes and durations to the local `checks.jsonl` history. You can
delete that history or keep it out of Git.

## Flag distinctions

- `--all` requires explicit `--branch`. Single-folder deploy otherwise uses the
  sanitized Git branch, or `main` if unavailable/detached. Choose explicitly
  when the target matters. `--dry-run` bundles without login/upload, but still
  processes trusted project code and imports.
- `--rotate-tracing-key` replaces the project's tracing key and invalidates its
  old copy, possibly affecting another app. A repair hint is not permission.
- `models use` normally proposes a change. `--now` skips the tests, so a terminal
  sign-in can't use it. Make that switch in the browser.
  `--branch` instead sets `LITTLEDB_MODEL` on that branch on your key; `default`
  with `--branch` removes it. Do not combine modes or assume all combinations
  are rejected by the parser.
- In agent context output, a project setting or LittleDB's default is used
  where the agent's code sets none. `--off` turns off compression. `--inherit`
  clears both the saved policy and output cap. Use `--max-output none` to clear
  only the project output cap. Agent writes require `write`, and editing
  individual compression fields also needs `read`. Project writes need `admin`.
- `-m` means deployment message or model-change reason. Chat never reads it:
  send text on stdin or interactively. A URL target already selects its
  connection; `--branch` applies to an agent-name target.
- Schedules reject `--branch`; only production prompt schedules run.
- Secret listing is not filtered by `--branch`. `--all-agents` changes the
  positional arguments and means project scope, with no branch meaning.

| Numeric limit flag | Bounds |
| --- | --- |
| `--turns-per-user-per-minute` | User turn rate |
| `--turns-per-user-per-day` | Daily user turns |
| `--new-users-per-address-per-hour` | Anonymous-user creation from an address |
| `--turns-per-connection-per-minute` | Connection turn rate |
| `--max-turn-seconds` | Turn duration |
| `--max-steps` | Optional model steps per turn. Use `none` to clear the setting. |
| `--compute-seconds-per-user-per-day` | Daily user compute time |

Credit caps and agent limits differ: the first two credit cap flags accept
currency values or `off`; `--agent-minute` bounds model calls. Omit all agent
limit flags to inspect settings. Do not invent defaults or available modes.
Origins are comma-separated origins, not paths; callback hosts are hostnames.
Model/credit output can contain prices and balances: do not reproduce those
figures in instructions or shared reports.

## Proxy and CA setup

The CLI uses `HTTPS_PROXY`/`HTTP_PROXY` (lowercase variants too) and
honors `NO_PROXY`/`no_proxy`. It restarts once with `NODE_USE_ENV_PROXY=1` when
needed, preserving stdin. This requires Node 22.21.0+ on the 22 line or 24.5.0+;
an explicit opt-in/out value is preserved.

Set variables before Node starts. Percent-encode reserved characters in proxy
credentials; inject them without logging the URL. Trust the approved company
PEM using `NODE_EXTRA_CA_CERTS`, or use `NODE_OPTIONS=--use-system-ca` on a
supporting Node version. Fix expired/mismatched certificates.
`--verbose` adds a sanitized bounded cause chain; review logs before sharing.
Apps control their own transport: see [private-network.md](private-network.md).

## Failures and partial operations

Unhandled failures exit `1` with a sanitized message. `401` means credential
refusal; `403` may name a missing scope. Use login and owner/admin approval for
that scope; retrying the same insufficient key cannot grant it.

`status` and `versions` show `none yet` for an unregistered LittleDB subject or
empty version history. With an agents-only key, both show code deployments and
a short availability message for LittleDB versions.

Read every workspace result. Successful uploads remain deployed when another
agent fails. Inspect status, fix the named failure, then retry; unchanged
versions can be reused. A successful upload with failed tracing setup still
needs its reporting result reviewed.

Deletion can return `complete: false`, retained-data details and exit `1`.
Inspect them; retry only the authorized deletion. Exports are private data:
`--out` uses mode `0600`, whereas stdout can enter logs. Signing-secret output
is itself secret. Do not run these commands to investigate documentation.

This reference covers client operations. Start at the
[LittleDB guide](https://little-stack.dev/docs/littledb) for app documentation.
