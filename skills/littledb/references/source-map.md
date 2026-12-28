# Source Map

Use source and tests to verify docs when behavior matters.

The paths below are repository paths. An installed package has no `src/` and no tests: `packages/littledb-client/src/<path>.ts` is `node_modules/@little-stack/littledb/dist/<path>.js`, with its types in `dist/<path>.d.ts`.

| Task | Source files |
| --- | --- |
| Public exports | `packages/littledb-client/src/index.ts` (root), `src/harness/index.ts`, `src/workflow/index.ts`, `src/models.ts`, `src/contract.ts`, `src/testing.ts`, `src/selection.ts`, `src/agents/` |
| The client: `createLittleDB`, `littleDBFromEnv`, options, `check()`, `score`, `ingest`, `flush`, `shutdown`, `stats` | `src/client.ts`; transport and `LittleDBError` in `src/http.ts`; the background queue in `src/exporter.ts`; `dir`, what waits on disk, in `src/outbox.ts` |
| Connection diagnostics (proxy, TLS, reachability hints) | `src/network-diagnostics.ts`, `src/check.test.ts` |
| Resolve: which version runs, cache, last live versions | `src/resolve.ts` |
| Managed harness and workflow (`managedHarness`, `managedWorkflow`, `turnOptions`, pins) | `src/managed.ts` |
| Model held by LittleDB (`createModelResolver`, `PROVIDER_KEYS`, `ModelUnavailableError`) | `src/models.ts` |
| Harness tracer, agent-made workflow registry, outcome sink | `src/harness/` (`tracer.ts`, `registry.ts`, `outcome-sink.ts`) |
| Tracing World and workflow eval worker | `src/workflow/tracing-world.ts`, `src/workflow/eval-worker.ts` |
| Eval worker (`db.evalWorker`) | `src/worker.ts`, `src/eval-context.ts` |
| User feedback (`feedback`, `retractFeedback`, `feedbackHandler`, selection) | `src/feedback.ts`, `src/selection.ts` |
| Masking (`redact`, `redactStrings`, `RedactionError`) | `src/redact.ts`, `src/redact-harness.test.ts` |
| Managed memory | `src/memory.ts`; `src/memory-manage.ts` for `db.memory.manage()`; `src/memory-person.ts` for `db.memory.forPerson()`; `src/mcp.ts` for the coding agents' tools |
| The `/v1` wire contract (Zod) | `src/contract.ts`; the vendored Harness contract pin in `vendor/` |
| The `littledb` command | `src/cli.ts` (entry), `src/cli/main.ts` (dispatch, every command), `src/cli/auth.ts` (`login`, `logout`, `whoami`, config file), `src/cli/network.ts` + `proxy.ts` (proxy restart), `src/cli/messages.ts` (help text, command hints), `src/cli/git.ts` |
| Managed agent bundling, browser client, protocol | `src/agents/bundle/`, `src/agents/client/`, `src/agents/protocol.ts` |
| Test doubles (in-memory LittleDB) | `src/testing.ts`, `src/testing-plans.ts`, `src/testing-feedback.ts`; live tests in `src/live.test.ts` |

Tests are often the fastest examples. Use:

```bash
rg "managedHarness|harnessTracer|tracingWorld|evalWorker|feedbackHandler|check\(" packages/littledb-client/src -g '*.test.ts'
rg "case \"" packages/littledb-client/src/cli/main.ts
```
