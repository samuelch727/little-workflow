# Read check results

Use the locally installed CLI. Select the checks for the route. Leave
credential checks to the developer and keep execution on a keyless checkout.

For move or wrap, pass the new agent folder for folder and build checks:

```sh
littledb migrate check agents/support --only folder,instructions,connectors
littledb migrate check --only parity
```

Only after the developer explicitly confirms trust in this checkout and
understands the filesystem and network access, run:

```sh
littledb migrate check agents/support --run-project --only folder,instructions,connectors,build
littledb migrate check --run-project --only typecheck,smoke,parity
```

The second command checks the project root. Pass the appropriate folder if
the TypeScript config, local dependencies, and smoke script live together
elsewhere. The parity file belongs to the root. For connect, use the static
parity check and the trusted TypeScript and smoke checks where supported.
Ask the developer for results from project-specific checks the CLI cannot
run. Until trust is explicit, skip project code and report the static results.

These two commands are the stage 4 check for move or wrap. A bare
`littledb migrate check --run-project` at the root fails `folder` and `build`
there, because the agent lives in its own folder. `login` and `tracing-key`
need the developer's sign-in and project key: record them as the developer's
to do, and don't count them against stage 4. `smoke` needs
`scripts/little-smoke.mts` and `tsx` installed in the project, and `typecheck`
needs a `tsconfig.little.json` or `tsconfig.json` at the folder it checks.

A check's detail hides any value that looks like a secret from the project's
environment or `.env`, and a short value can also hide line and column numbers.
If a detail shows `[redacted]` where they belong and you can run commands, run
`npx tsc --noEmit -p <config>` yourself to see them.

| ID | What the check reads or runs | Usual issue |
| --- | --- | --- |
| `folder` | Looks for a supported agent entry filename. | Wrong directory or missing `agent.ts`. |
| `instructions` | Looks for nonempty `instructions.md`. | Prompt missing or composed entirely in code. |
| `connectors` | Looks for a local `connectors/` directory. | Connectors must remain on their own host. |
| `build` | Loads and bundles the Harness agent with `LITTLE_DEMO=1`. | Invalid default export or an import that cannot load locally. |
| `typecheck` | Runs local TypeScript with `tsconfig.little.json` or `tsconfig.json`. | Missing config or compiler causes a skip. Type errors fail. |
| `smoke` | Runs `scripts/little-smoke.mts` with local tsx and `LITTLE_DEMO=1`. | Missing smoke script skips. Missing tsx or an unsuccessful script fails. |
| `login` | Looks for a management sign-in. | Sign-in is missing or the saved config is invalid. Delegate to the developer. |
| `tracing-key` | Looks for the project key and checks its prefix. | Unset skips. A management or malformed key fails. Delegate to the developer. |
| `parity` | Parses JSONL and checks the case count. | Missing file, malformed row, or fewer than five cases. |
| `deployed` | Checks that an agent version is deployed on the named branch. | Missing deployment, production traffic, or differing Git provenance. |
| `turn` | Sends one message and reports reply length and tool names. | The agent refused the message, the turn failed, or the default message called a tool. |
| `trace` | Looks up the turn's trace or an explicit trace ID in LittleDB. | Missing reporting, a dropped trace, or a version mismatch. |

Use `--json` for machine-readable results. Inspect each `status` and
`detail` even when overall `ok` is `true`. Skipped execution, hosted checks,
and replay remain open until there is evidence. Fix and retry failures
within the approved scope. After the same failure twice, stop and share
the sanitized diagnostic.

Compare the observed replies and tool calls with the baseline, using the
same synthetic state and conversation history. Run only a reviewed keyless
replay that has an explicit `--run-project` opt-in. Otherwise ask the
developer for replay results. Note state transitions and errors that differ
and give the developer the side-by-side record to review.

## Hand live verification to the developer

The developer runs live checks after signing in with `littledb login`. Never
run `--live` as the coding agent. Deploy only when the developer explicitly
asks you to deploy. For move or wrap, give the developer these two lines:

```sh
littledb deploy agents/support --branch migrate
littledb migrate check agents/support --live --branch migrate
```

The second command sends one real message. The project pays for the model
call, and the deployed agent can run tools. For connect, ask the developer
for a trace ID from their own host and give them this line:

```sh
littledb migrate check --live --trace <id>
```

Ask the developer to paste back the check rows, then read each status and
record the result. Leave keys, messages, and replies out of the report.
