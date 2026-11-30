# Package Docs

Read package docs before relying on memory:

1. Docs website source in this monorepo: `apps/little-workflow-doc/content/docs/littledb/` (published at `https://little-stack.dev/docs/littledb`).
2. The client README in this monorepo: `packages/littledb-client/README.md`.
3. In an installed project: `node_modules/@little-stack/littledb/README.md` and `npx @little-stack/littledb@alpha --help` (every command also takes `--help`).
4. If docs are missing or disagree, inspect `packages/littledb-client/src/` or `node_modules/@little-stack/littledb/dist/index.d.ts`.

Useful searches:

```bash
rg "createLittleDB|littleDBFromEnv|managedHarness|managedWorkflow|harnessTracer|tracingWorld|resolveModel" packages/littledb-client/src apps/little-workflow-doc/content/docs/littledb
rg "evalWorker|workflowEvalWorker|agentWorkflowRegistry|feedbackHandler|outcomeSink|redact" packages/littledb-client/src apps/little-workflow-doc/content/docs/littledb
rg "case \"(login|deploy|promote|secrets|models|credits|users|schedules)\"" packages/littledb-client/src/cli/main.ts
```

High-value docs (site paths are under `/docs/littledb`):

| Need | Read |
| --- | --- |
| What LittleDB is, connect, resolve, scores, the review loop | `index.mdx` (`/docs/littledb`) |
| Trace a Harness, managed prompt and model, agent-made workflows behind review | `harness.mdx` (`/harness`) |
| Trace a Workflow, plans behind runs, how a run started, improve a workflow | `workflow.mdx` (`/workflow`) |
| Datasets, proposals, experiments, the eval worker | `experiments.mdx` (`/experiments`) |
| User feedback: reactions, outcomes, backend, browser, selected text, privacy | `feedback.mdx` (`/feedback`) |
| What goes live on its own, guardrails, money thresholds, the LittleDB agent | `guardrails.mdx` (`/guardrails`) |
| Managed memory: the two layers, declare it, the Memory tab | `memory.mdx` (`/memory`) |
| Inside a private network, company proxy, what leaves the network | `private-network.mdx` (`/private-network`) |
| The `littledb` command, proxy settings, CI variables | `packages/littledb-client/README.md`, sections "Installation and commands" and "The `littledb` command" |
| Masking (`redact`, redaction hook) | `packages/littledb-client/README.md`, "Mask what is sent" |
| Release status and package names | `apps/little-workflow-doc/content/docs/releases.mdx` (`/docs/releases`) |

Pages for the quickstart, managed agents, models, provider keys, credits, projects and keys, evaluators, issues, the CLI and the HTTP API are being added under the same `/docs/littledb` prefix. Link to `/docs/littledb` until a page is live.
