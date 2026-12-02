# The `littledb` command

Use the installed client's README and help for the commands in this reference.

## Select credentials

```sh
npx @little-stack/littledb@alpha login --url "$LITTLEDB_URL" --project <slug>
npx @little-stack/littledb@alpha whoami
```

`LITTLEDB_URL` means your LittleDB URL: an HTTP(S) origin without a path,
query, fragment or embedded credentials. Browser login opens an approval page.
An organization owner or admin approves the terminal for the chosen project.
The management key is saved atomically with mode `0600` in
`~/.config/littledb/config.json`, with destination, organization, project and
scopes. Treat that file as a credential, including in backups.

Interrupted polling retains `login-pending.json`. Repeat the same URL and
explicit `--project` command to resume. Denial or expiry removes the pending
file; another login starts a new request. A key-capacity conflict keeps polling
while the app asks you to revoke an unused key.

For CI, inject `LITTLEDB_URL`, `LITTLEDB_MANAGEMENT_KEY` and `LITTLEDB_PROJECT`
through the job's environment facility, with no sign-in file. Login also
accepts `--key <management-key> --project <slug>` to validate/save an existing
key. Prefer environment injection; never substitute a real key into an argument.

For agent-service commands, selection works as follows:

| Input | Precedence |
| --- | --- |
| LittleDB destination | `--url`, `LITTLEDB_URL`, saved login |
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
can validate it remotely. Logout removes `config.json`, `login-pending.json`
and compatibility `agents.json` from `~/.config/littledb`. It does not revoke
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

Run `littledb api GET '/v1/traces?limit=1' --project demo-project` to make one REST
request with their saved terminal login. For methods that take a JSON body,
`--data '<json>'` and `--data @file` supply it. The command uses a canonical
`/v1/<route>` on the saved origin and selects the project from `--project`,
`LITTLEDB_PROJECT` or the saved project. LittleDB enforces the saved key's
scopes. Successful JSON goes to stdout. Redirects and HTTP failures report
the status. Leave this command for the person to invoke.

Organization skill commands require a current admin's browser-approved terminal
sign-in. Use `littledb skills list` to find a name or ID and see its latest
version, archive status and agent count. `littledb skills show <skill> [--version <n>]`
includes the selected version's files. `littledb skills archive <skill>` reports
the effect on existing pins. Pass `--yes` to archive while keeping those pins.

| Command syntax | Effect |
| --- | --- |
| `npx @little-stack/littledb@alpha help` | Print summary; `--help` also works. |
| `npx @little-stack/littledb@alpha login --url <your-LittleDB-URL> [--project <slug>] [--key <management-key>]` | Browser approval, or validate/save a management key. |
| `npx @little-stack/littledb@alpha logout` | Remove local sign-in files. |
| `npx @little-stack/littledb@alpha whoami [--url <your-LittleDB-URL>] [--project <slug>] [--key <management-key>]` | Show selected identity/scopes. |
| `npx @little-stack/littledb@alpha build [folder] [--name <name>] [--out <file>]` | Bundle one folder locally; default `.`. |
| `npx @little-stack/littledb@alpha deploy [folder] [--branch <branch>] [--name <name>] [-m <message>] [--dry-run] [--rotate-tracing-key]` | Bundle/upload one agent; default `.`. |
| `npx @little-stack/littledb@alpha deploy [folder] --all --branch <branch> [-m <message>] [--dry-run] [--rotate-tracing-key]` | Bundle/upload workspace; default `agents`; forbids `--name`. |
| `npx @little-stack/littledb@alpha agents` | List agents and production pointers. |
| `littledb agents code-editing <agent> [--project <slug>]` | Read reviewer code-editing settings as JSON using the LittleDB control API with project read access. |
| `npx @little-stack/littledb@alpha status <agent>` | Inspect production, branches, versions and schedules. |
| `npx @little-stack/littledb@alpha versions <agent> [--branch <branch>]` | List versions, optionally by deployment branch. |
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
| `npx @little-stack/littledb@alpha settings show <agent> [--branch <branch>]` | Print JSON with `memoryKeys` for production or the selected branch. |
| `npx @little-stack/littledb@alpha settings set <agent> --memory-keys '<json>' [--branch <branch>]` | Replace fixed memory keys for production or the selected branch. Use `'{}'` to clear them. A fixed value takes precedence over the same signed token key. |
| `npx @little-stack/littledb@alpha test-user <agent> [--branch <branch>] [--keys '<json>'] [--name <name>]` | Print a ten-minute tester token as JSON for production or the selected branch. The token is a chat credential. |
| `npx @little-stack/littledb@alpha users <agent> anonymous\|signed` | Choose visitor authentication mode. |
| `npx @little-stack/littledb@alpha users list <agent> [--branch <branch>]` | Page through production or branch end users. |
| `npx @little-stack/littledb@alpha users export <agent> <user> [--branch <branch>] [--out <file>] [--files 0\|1]` | Export user data; no `--out` means stdout. |
| `npx @little-stack/littledb@alpha users delete <agent> <user> [--branch <branch>] --yes` | Delete scoped user data; inspect completion/retained data. |
| `npx @little-stack/littledb@alpha origins <agent> <origin,...\|*>` | Set allowed website origins. |
| `npx @little-stack/littledb@alpha chat <agent-or-url> [--branch <branch>] [--chat <id>] [--context <json>]` | Read stdin messages or open an interactive terminal. |
| `npx @little-stack/littledb@alpha schedules <agent>` | Inspect production schedules. |
| `npx @little-stack/littledb@alpha schedules run\|pause\|resume <agent> <id>` | Queue, pause or resume a production schedule. |
| `npx @little-stack/littledb@alpha limits <agent> [<limit-flags>]` | Read limits, or patch supplied limits. |
| `npx @little-stack/littledb@alpha retention <agent> [--idle-days <n>\|--off]` | Read/set idle-user retention. |
| `npx @little-stack/littledb@alpha webhooks <agent> [--callback-hosts <host,...>\|--no-callbacks]` | Inspect webhook configuration; optionally set callback hosts. |
| `npx @little-stack/littledb@alpha email <agent> [--enable\|--disable] [--allow <domain-or-address,...>]` | Read/change email settings; hosted inbound delivery is unavailable. |
| `npx @little-stack/littledb@alpha user-secret <agent> [--rotate]` | Print signing secret, or replace it; keep output server-side. |
| `npx @little-stack/littledb@alpha models [list]` | Inspect allowed models, payer and effective selection. |
| `npx @little-stack/littledb@alpha models limits [--json]` | Inspect context and output limits, their sources, and automatic values for overridden models. |
| `npx @little-stack/littledb@alpha models limit <provider/model> [--context <tokens\|auto>] [--output <tokens\|auto>]` | Set or clear the named project overrides for an allowed model. |
| `npx @little-stack/littledb@alpha context [--agent <name>] [--json]` | Inspect effective context and output settings and their sources. |
| `npx @little-stack/littledb@alpha context set [--agent <name>] [--compress-at <tokens\|N%>] [--keep <tokens>] [--summaries on\|off] [--max-summary-cost <usd>] [--max-output <tokens\|none>] [--off\|--inherit]` | Update saved context settings at the project or agent level. |
| `npx @little-stack/littledb@alpha models add <provider/model> [--credits\|--own-key] [--default]` | Add/update choice; select payer explicitly. |
| `npx @little-stack/littledb@alpha models rm <provider/model>` | Remove choice; cannot remove the final model. |
| `npx @little-stack/littledb@alpha models use <provider/model-or-default> --agent <agent> [--harness <slug>] [--now\|--branch <branch>] [-m <reason>]` | Propose, switch immediately, or set branch override. |
| `npx @little-stack/littledb@alpha credits` | Read account, caps and usage. |
| `npx @little-stack/littledb@alpha credits buy <usd>` | Create checkout link; payment is separate. |
| `npx @little-stack/littledb@alpha credits caps [--user-day <usd\|off>] [--project-month <usd\|off>] [--agent-minute <n\|off>]` | Patch at least one cap. |
| `npx @little-stack/littledb@alpha credits auto --below <usd> --amount <usd>` | Configure automatic top-up. |
| `npx @little-stack/littledb@alpha credits auto off` | Disable automatic top-up. |
| `npx @little-stack/littledb@alpha credits compute [off\|record\|credits]` | Read/request compute mode; service policy can refuse it. |

## Flag distinctions

- `--all` requires explicit `--branch`. Single-folder deploy otherwise uses the
  sanitized Git branch, or `main` if unavailable/detached. Choose explicitly
  when the target matters. `--dry-run` bundles without login/upload, but still
  processes trusted project code and imports.
- `--rotate-tracing-key` replaces the project's tracing key and invalidates its
  old copy, possibly affecting another app. A repair hint is not permission.
- `models use` normally proposes a change. `--now` asks for an immediate switch.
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
| `--max-steps` | Steps per turn |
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
