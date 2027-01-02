---
name: littledb
description: "Use when a project works with LittleDB or the @little-stack/littledb package: createLittleDB, littleDBFromEnv, LITTLEDB_URL and LITTLEDB_API_KEY, tracing a Little Harness or Little Workflow app, managed prompts and resolve, the littledb CLI (login, deploy, status, promote, secrets, models, credits, chat, schedules, triggers, shapes, users), managed agents and their website client, provider keys and models on credits, datasets, experiments, proposals, the eval worker, why a check failed, guardrails and autonomy, user feedback, masking, or running inside a private network or behind a company proxy."
---

# LittleDB

This release: `@little-stack/littledb@0.2.0-alpha.64`. The client needs a LittleDB account; the LittleDB server is not open source and nothing in this skill covers running it.

The npm package ships this skill from alpha.5. In an installed project, read `node_modules/@little-stack/littledb/skills/littledb/`: that copy matches the installed version, and a copy fetched from the repository may not. In the repository, edit only the root `skills/littledb/`; the package copy is made when the package is packed.

Use `npm create @little-stack@alpha my-app -- --agent <name>` for the first local project around a standard agent made in the LittleDB web app. Reuse the matching LittleDB CLI sign-in. Use `littledb pull <name> <agent-directory>` to refresh an existing project.

## Overview

LittleDB is the product of the Little stack: tracing and self-improvement for agents. It stores each Harness turn and Workflow run as a trace with its scores, holds the versions of an agent or workflow (a system prompt and a model, for example), and runs the review loop around them: a proposal is tested in an experiment on past conversations, checked against guardrails and a policy, and put live or left for a person to approve. Managed agents are the hosted way to run an agent folder on LittleDB itself, reached from a website, a prompt schedule or an HTTP webhook. Hosted inbound email is not available yet.

Use this skill to connect an app to LittleDB, operate it with the `littledb` command, deploy a managed agent, read experiments, or keep LittleDB inside a private network. Treat local docs and source as authoritative; the product is still moving and model memory is likely stale.

## Required Checks

1. Read the reference for the task before writing code or commands (table below), then the package docs: see [package-docs.md](references/package-docs.md).
2. Verify client APIs against source when editing code: see [source-map.md](references/source-map.md). Verify commands against `npx @little-stack/littledb@alpha --help` or `<command> --help`, never against memory.
3. In a project, write commands as `npx @little-stack/littledb@alpha <command>`: the scoped name in full. Bare `littledb` is only right where the package is installed. Other npm names that contain the word littledb are not this product.
4. Write "your LittleDB URL" for the service address. Never put a secret value in a command argument; `secrets set` reads it from stdin.
5. In this repository, run the narrowest relevant check after edits, usually `pnpm --filter @little-stack/littledb test` or `typecheck`, or a targeted Vitest file.

## Quick Reference

| Need | Read | Use |
| --- | --- | --- |
| Start a project that uses LittleDB | [connect-and-trace.md](references/connect-and-trace.md) | `npm create @little-stack@alpha my-app -- --template node --littledb --yes --install --verify`, then `npx @little-stack/littledb@alpha login --project <slug>` |
| Connect an app | connect-and-trace | `createLittleDB({ url, apiKey })` or `littleDBFromEnv()` (reads `LITTLEDB_URL` and `LITTLEDB_API_KEY`; without both it runs offline and mounts no managed memory); `await db.shutdown()` before exit |
| Describe project groups | [cli.md](references/cli.md#project-groups) | `littledb groups` lists names sent in signed tokens. Admins can add, set and order groups. Delete in the browser. |
| Give a Harness managed memory | connect-and-trace | Declare `db.memory.layers({ keys })` in `createHarness` with the `db.managedHarness` turn hook. Supply `subject` for a harness without that hook. Pass verified keys for future attachments. Custom hosts can use `db.memory.attached()` for one turn. |
| Prove the connection | connect-and-trace | `await db.check()` returns `{ ok, url, ... }` or throws a `LittleDBError` naming the missing scope, a proxy, TLS or reachability problem |
| Trace a Harness | connect-and-trace | Use `db.harnessTracer({ harness, resolution, userIdFor })` with `onEvent`, or opt into `db.managedHarness({ trace: { userId } })` with a per-turn callback that reads backend-authenticated context. |
| Let LittleDB hold the prompt and model | connect-and-trace | `db.managedHarness({ slug, bootstrap, schema?, models?, resolveModel? })` → `turnOptions`; `createModelResolver({ providers })` from `@little-stack/littledb/models` |
| Trace a Workflow | connect-and-trace | `db.tracingWorld(localWorld({ dataDir }), { workflow, versionId? })` as the run's `world`; `db.managedWorkflow` and `versionedHarnessWorkflow` for LittleDB-held content |
| Deploy a hosted workflow folder | cli | Use `littledb deploy <folder> --branch dev` on a folder with a default `defineWorkflow` export in `workflow.ts`. Use `--dry-run` to preview the bundle. |
| Declare input and output shapes | connect-and-trace | Harness input-type outputs and Workflow outputs give LittleDB the schema of the parsed answer. Trace spans carry shape hashes. `littledb deploy` includes local declarations in the manifest. `littledb check [folder] [--name <agent>] [--fail-on-breaking]` compares them with production and prints field differences and affected tests and evals. |
| Work with a hosted workflow | [cli.md](references/cli.md) | `workflows create`, `workflows draft`, `workflows edit`, `workflows try`, `workflows publish`, `workflows approve`, `workflows reject`, `pull <slug> --workflow` |
| Read shape history | [cli.md](references/cli.md) | `littledb shapes <agent>` or `littledb shapes workflow:<slug>` with project `read` access. Add `--json` for the full API response. |
| Manage rules and skills by audience | [cli.md](references/cli.md) | `littledb additions`, `add rule`, `add skill`, `show`, `set`, `preview`, `approve`, `restore`, `remove`. Include the groups required by the project for a team or person. |
| Mask what is sent | connect-and-trace | `trace: { redaction: { metadataKeys } }` on the harness. Mask outgoing client content with `createLittleDB({ redact })` in TypeScript or `LittleDB.from_env(redact=...)` in Python. |
| Sign in and inspect | [cli.md](references/cli.md) | `login --project <slug>` (browser approval on hosted LittleDB, `https://app.littledb.dev`; add `--url <origin>` for another one; `--key` or `LITTLEDB_MANAGEMENT_KEY` + `LITTLEDB_PROJECT` for CI), `whoami`, `logout` |
| Deploy and operate an agent | cli, [managed-agents.md](references/managed-agents.md) | `deploy agents --all --branch dev`, `agents`, `status <agent>`, `versions`, `history`, `promote <agent> <branch\|vN>`, `rollback`, `production <agent> <branch>`, `url`, `chat <agent> --branch dev` |
| Agent settings | cli, managed-agents | `secrets set\|list\|rm`, `users`, `origins`, `schedules`, `triggers`, `limits`, `context`, `retention`, `webhooks`, `email`, `user-secret` |
| Models and money | [models-and-provider-keys.md](references/models-and-provider-keys.md) | `models list\|add\|rm\|use\|who\|limits\|limit` (`--credits` or `--own-key` for `add`), `credits`, provider keys in Settings → Model providers (project key, then organization, then the server's) |
| Ask for a fix | [cli.md](references/cli.md) | `fix "<what's wrong>" --agent <slug>`, `fix status <issue>`, `fix list`, `fix check <issue>`, `fix review <issue>`. The person marks replies and starts the fix in the browser. |
| Improve an agent or workflow | [improve.md](references/improve.md) | datasets, proposals and experiments in the app; `db.evalWorker({ subjects, run })` and `db.workflowEvalWorker(...)` run them inside your app; the experiment page shows each failed check's reason and marks the passage; `db.feedback`, `db.feedbackHandler`, `db.outcomeSink` for what users said; `db.agentWorkflowRegistry` puts agent-made workflows behind review |
| Guardrails and autonomy | improve | project or harness mode `review` (nothing goes live without a person) vs automatic within the policy's thresholds |
| Business rules, such as a refund policy | improve, cli | `policy.md` in a deployed agent's folder, or `policy set --agent <agent> --instructions @<file>`; `questions list\|answer\|dismiss` for what a review asks |
| Private network or company proxy | [private-network.md](references/private-network.md) | key with `ingest` + `resolve`, `review` mode, `HTTPS_PROXY`/`NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `dir` keeps the last live versions and unsent chats on disk while LittleDB is unreachable |
| Anything else on `/v1` | package-docs | `db.request(method, path, body)` throws `LittleDBError` (`status`, `code`, `retryable`); OTLP/HTTP at `<url>/v1/otlp/v1/traces` |

Use `littledb memory --help` for People, shared-layer copies, and test environments. With project admin access, use `littledb memory layer set <layer> --learn off|daily|weekly` to set a shared layer’s learning cadence. Add `--finds save` to let its finds save themselves and correct wrong memories. `littledb memory learn list <layer>` shows each run, and `memory learn undo <layer> <run>` takes one back. Pass `--env <name>` to select the memory environment. For managed People Open and Forget, `--scope branch:<name>` is the older spelling of the same choice. Preview managed Forget with its agent slug and the intended `--env`. Confirm with `--yes` using an authorized management key or signed-in admin session. For your own SDK backend, `db.memory.layers({ environment })` overrides `LITTLEDB_MEMORY_ENV` from `littleDBFromEnv()`. Omitting both selects production. See the CLI reference for environment commands and credential requirements.

Where Tidy is available, admins set `littledb memory layer set <layer> --tidy off|weekly` or request `littledb memory tidy <layer>` for one exact copy. Pass repeated `--group name=value` selectors, including every separating group and layer value, and `--person <user>` for a personal copy. Tidy history lists shared copies only. Show and undo a single tidy by ID and same environment. Use `--round` with a weekly round ID. Round commands use production. Check `undo.running` before treating undo counts as final.

When a managed chat and its server support documents, a person can ask the agent to keep a chat file in a memory layer. Layer roles govern access and edits awaiting review are suggestions. A successful SDK write check only verifies the proposed edit. See `littledb/memory.mdx#keeping-a-file`.

## Implementation Notes

- Once connected, LittleDB stays off the app's critical path: traces and scores are queued and sent in batches (retried, bounded, never thrown); `resolve` is cached and falls back to the last answer, then to the config in code; `onError` hears about problems off the app's path. The one wait is an uncached `resolve`, which waits up to its timeout (2 s in all by default) before it falls back; after repeated failures a breaker skips that wait for a while. `flush()` and `shutdown()` stop waiting once LittleDB has accepted no batch for 5 s; what is left is dropped, or waits on disk when the app set `dir`.
- A key for an app needs `ingest` to send traces and `resolve` to ask which version to run. It can't read chats. `littledb keys create <name> --save-to .env.local` makes one and never prints it. Without `resolve`, the agent keeps the prompt in code and the client warns `HTTP 403: This needs the "resolve" permission.`
- Entry points: `.` (`createLittleDB`, `littleDBFromEnv`, `LittleDBError`), `./harness`, `./workflow`, `./models`, `./contract`, `./testing`, `./selection`, `./agents/client` and `./agents/protocol` (browser), `./agents/bundle` (Node). The `/agents/cli*`, `/agents/bundle/plugins|provenance|workspace` subpaths are internal and may change.
- `@little-stack/harness` and `@little-stack/workflow` are optional peers: the tracing client and `littledb --help` work without them; agent bundling (`build`, `deploy`) needs Harness installed.
- The `littledb` command talks to LittleDB at `--url`, `LITTLEDB_URL` or `~/.config/littledb/config.json`; the agents service address is discovered (`LITTLEDB_AGENTS_URL` overrides). Behind a company proxy, Node 22.21+ or 24.5+ routes the CLI through `HTTPS_PROXY`/`NO_PROXY` once `NODE_USE_ENV_PROXY=1` is set. The CLI opts in automatically when a proxy is set and the setting is unset.
- Server setup commands (`dev`, `init`, `link`) and running the LittleDB server are outside this package and skill.
- Use this skill with the `little-harness` and `little-workflow` skills shipped by their packages for the SDK side; this one covers the LittleDB side only.
