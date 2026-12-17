---
name: little-harness
description: "Use when working with the little-harness package: createHarness, streamHarness, generateHarness, localHost, virtualHost (workerd, Durable Objects), inputType, skills, memory, persistent dirs, files, artifacts, trace events, the session log and durability replay, sandboxes (localHost({ sandbox }) auto/in-process/subprocess modes, subprocessSandbox, tieredSandbox, justBashSandbox, classifyCommand), chat connectors (Chat SDK, email, web-rich, attachments, reactions), outcome capture, workflows as tools (asHarnessWorkflow, workflowBudgets), agent folders and the little-harness CLI (start, dev, schedules with defineSchedule, triggers with defineTrigger), or the workflow-harness adapter."
---

# Little Harness

This release: `@little-stack/harness@0.2.0-alpha.9`.

The npm package ships this skill. In a project that installs it, read `node_modules/@little-stack/harness/skills/little-harness/`: that copy matches the installed version, and a copy fetched from the repository may not. In the repository, edit only the root `skills/little-harness/`; the package copy is made when the package is packed.

## Overview

Use this skill to build, debug, or explain Little Harness runtimes. Little Harness is the generic agent session runtime; Little Workflow consumes its workflow-harness adapter.

## Required Checks

1. Search the docs website content and package docs first: see [package-docs.md](references/package-docs.md).
2. Verify active APIs against source when editing code: see [source-map.md](references/source-map.md).
3. Use `pnpm` for package scripts in this repo.
4. Run the narrowest relevant check after edits, usually `pnpm --filter @little-stack/harness test`, `pnpm --filter @little-stack/harness typecheck`, or a targeted Vitest file.

## Create a project

Use `npm create @little-stack@alpha my-app -- --template node --yes --install --verify` for a starter agent. Choose `next` for an App Router chat UI. For an existing app, run `npm create @little-stack@alpha -- --here --template existing-next --plan` or choose `existing-node`. Add `--workflow` for the fixed-plan durable example and `--allow-native-build` with `--install` to enable the SQLite build. `--verify` uses a keyless model. To recover an interrupted transaction, inspect the journal and run `npm create @little-stack@alpha -- --here --rollback` from the target project. The `@little-stack/create` API exposes `planSetup()`, `applySetupPlan()` and `recoverSetup()`. See `packages/create/README.md`. For a LittleDB agent made in the web app, use `npm create @little-stack@alpha my-app -- --agent <name>` with a matching CLI sign-in.

## Quick Reference

| Need | Use |
| --- | --- |
| Install in an app (Node 22+, AI SDK 7) | `pnpm add @little-stack/harness@alpha ai@^7 zod @ai-sdk/<provider>` (`ai` is a peer dependency) |
| Create an agent workspace | `npm create @little-stack@alpha my-agents -- --template node --yes --install --verify` |
| Script a custom OpenAI-compatible provider | `npm create @little-stack@alpha local-agents -- --template node --provider openai-compatible --model local-model --yes --no-install` |
| Initialize the current directory | `npm create @little-stack@alpha -- --here --template existing-node --provider anthropic --model claude-sonnet-4-6 --plan` |
| Add an agent to a workspace | `little-harness new <name>` |
| Create a local runtime | `createHarness({ host: localHost({ dataDir }), model, ... })` |
| Run with no disk (workerd, a Durable Object per chat) | `createHarness({ host: virtualHost({ fs }), model, ... })`: the session's `/session`, `/artifacts`, `/persistent`, `/.agents` and its status (under `/.little-harness`) live in the just-bash filesystem `fs`; the app routes chats and saves `fs`. Options `dataFs` (localDir/memory/workflow backing filesystem or async session factory, default session fs under hidden `/.little-harness/data/`; shared visibility has no cross-session transactions), `store` (DurableJsonStore for ask_person/parked turns, default memory), `sandbox` (default `justBashSandbox()`; `subprocessSandbox()` refuses). On workerd no `python3`, `node`, `sqlite3`, `tar`, `yq`, `xan`; `localDir` and memory work without disk; `projectDir` needs localHost. `dynamicWorkflows()` uses `virtualWorld` over `dataFs`: one-shot runs live under `<dataRoot>/sessions/<pathKey>/dynamic-workflows/<runId>`, defined runs/kept plans under `<dataRoot>/agent-workflows`; filesystem durability is inherited and workflow skill folders are refused. Guide: `runtime/virtual-host.mdx`; example `demos/workerd-chats` |
| Compile agent folders for workerd (ships in `0.2.0-alpha.3`) | Node-only `@little-stack/harness/compiler`: `compileHarnessFolder(folder, { moduleDir })` or `compileHarnessWorkspace(root, { moduleDir })` returns static TypeScript source. Bundle it with the worker; generated factories require `{ host }` per chat. Node and compiled loaders share merge/name/workflow checks; instructions and bare skills embed offline (binary assets included, 2 MB/skill limit, symlinks refused). `agent.ts` may export `(host) => createHarness(...)` for chat-local state (Node shares a fallback localHost per resolved dataDir when no host is given, including its session queue; explicit hosts bypass this cache and CLI/server use their data dir); imported tool modules must stay stateless. Module/configured skills must be inline files; disk/Git inputs fail. Schedules/connectors remain app-owned. See agent-folders guide and `demos/workerd-folders`. |
| Per-instance folder context (ships in `0.2.0-alpha.4`) | Node and compiled loaders accept `{ host, context }` and invoke `(host, context)` by reference. Context comes from the second parameter; host-only factories and Harness values keep working. Overloaded/generic exports should declare `HarnessDefinition<Context>` from `/compiled` (include `undefined` only when omission is supported); raw overloads use the last signature. Dynamic names/untyped modules need app validation; no runtime schema is added. Context stays trusted and isolate-local, never automatically a prompt, tool argument, trace/file or Bash env. Build contextual tools/callbacks inline; discovered exports remain values/promises. |
| Runtime command correlation and null endpoint (ships in `0.2.0-alpha.3`) | Runtime command lifecycle, tiered denial and escalation/unavailability carry `executionId` plus `toolCallId`; scope joins by session/turn/executionId, never command text; tiers forward the outer attempt ID through a private one-use token. Tier tool wrappers preserve all execute-option keys including symbols: unchanged options, spread and Object.assign work; named-field reconstruction/serialization loses the context. Public execute options cannot choose an ID; consumed tokens cannot reuse one. Resume re-execution creates a new attempt; provider toolCallId links logical retries. Direct callers retain runtime_bash for nested tool replay, with fresh execution IDs. Runtime command lifecycle events are metadata-only traces, not durable session-log records. Old traces may omit IDs. Exact synthetic `/dev/null` reads EOF and discards writes/appends; cp/mv involving synthetic `/`, `/dev` or `/dev/null` are refused before mutation, including null-source copies. Use `: > /session/file` to create/truncate a managed file. Explicit mounts retain their own policy. Other device paths and structural replacements remain forbidden; null is not a regular file, mkdir /dev requires -p. Applies to every just-bash host. Not full POSIX device support. Requires just-bash>=3.0.3 for correct `>/dev/null 2>&1` descriptor order; the 3.0.1 regression and both redirect orders are tested in Node/native workerd. IDs add no output/raw-metadata export or arbitrary-argument-redaction guarantee. |
| Chat/UI streaming | `streamHarness({ harness, messages, session })`. The `demos/workerd-chats` messages endpoint opts in with `Accept: text/event-stream` or `?stream=1` (JSON default); its app-owned drain waits for `finished`, records completed/parked history and saves files before forwarding `finish`. A parked finish merges `messageMetadata: { status: "parked", requests }`; in `useChat`, read `metadata.requests[n].requestId` and send it with an answer to `/answers`. Completed finishes stay unchanged. Client disconnect does not cancel the turn or release its queue slot. `useChat` + `DefaultChatTransport` sends only the last message's text because the demo owns history. |
| Resolve a chat attachment at the model call | Pass a file part with a `littledb-file:<sha256>` URL and a host-scoped `downloadFile` callback to `streamHarness` or `generateHarness`. Resolve by the authenticated user and chat. The model receives the bytes, the request trace keeps the reference, and summaries see a media-type note. URL-only parts do not enter `chat.stageMessage`. Execution snapshots refuse these parts and the per-turn callback. |
| One-shot jobs | `generateHarness({ harness, type, input, session })` |
| One plain-text request | `generateHarness({ harness, prompt: "Pre-approve APP-1001.", session })` (or `streamHarness`); not with `messages`, `type` or `input` |
| Typed job modes | `inputType({ description, inputSchema?, output?, toMessages? })` |
| Stage skills | `skills: [skill("./skills/name"), skill("https://github.com/org/repo", { skills: ["name"] })]` or inline skill objects |
| MCP servers | `createHarness({ mcp: { servers: [...], auth? } })`; defaults expose `mcp_list_tools` and `mcp_call_tool` |
| Chat connectors | `@little-stack/harness/connectors`; use `@little-stack/harness/connectors/runtime` for server route loaders/descriptors |
| Give an agent an email address | `connectors/email/connector.ts` with `emailConnector({ address, adapter: resend, state, senders: { allow, authServId } })` + a route calling `loadChatSdkConnector(...).webhook(req)` |
| Streaming helpers, agent-folder loader | the root entry (`streamHarness`, `generateHarness`, `loadHarness(dir, { host? })`, `loadWorkspace`); there is no `/execution` or `/workspace` subpath. The root is a pinned app API (`src/index.test.ts`); add to it only what an app needs to build and run an agent |
| Read tool context in `execute(input, options)` | `harnessToolContext(options)` from `@little-stack/harness` (also `/connectors`); `tryHarnessToolContext` outside a run |
| Declare what a tool does | `withEffect(tool, "read" \| "write")` from `@little-stack/harness`. `toolEffect(tools, name, input?)` reads this descriptive metadata. `once(tool)` implies `write`. `safeToolGate()` stubs unmarked agent and MCP tools as `unknown`, like writes. |
| Gate a turn's tool calls | Pass `toolGate: safeToolGate()` to generate, stream or the `turnOptions` hook. `agent` tools come from the folder/config, `mcp` from the gateway, `builtin` from the harness and `host` from per-turn `connectorTools`. The helper runs built-ins, host tools and trusted reads. A server's `tools.effects` marks override annotations by original tool name. Unmarked MCP read hints require `tools.trustToolAnnotations: true`. Gated turns accept provider-defined tools with a local `execute` marked with `withEffect(tool, "read")`. A stand-in decision fails those calls. Harness hides provider-run tools without a local `execute` in every turn and emits `abstract-tool-hidden`. Trace events mark stand-ins and give their effect and reason. Direct I/O outside the tool bridge has separate controls. |
| Launch a configured workflow in a guarded turn | Require an inline adapter with `toolDispatch: "inherited"` whose tool calls all use inherited Harness capabilities. Guarded turns refuse `asHarnessWorkflow` and folder-loaded workflows before launch because they have separate registries. |
| Tools on your own service (ships in `0.2.0-alpha.3`) | `remoteTool`, `remoteTools`, `remoteToolHandler`, `serveRemoteTools`, `RemoteToolError` from `/remote-tools`; `listenRemoteTools` from `/server`. Use real validators. Authenticate a principal separately from host context and authorize every resource; per-user proof goes in a dedicated header. |
| Remote tool wire values | Output/context/envelope honor Date/toJSON and omit undefined object fields; output is converted before its optional wire schema validates. BigInt, non-finite numbers and unsupported instances fail generically with server onError diagnostics. Identity digests still require strict plain JSON input. Preparation failures say no request was sent; sent-call failures stay uncertain. |
| Session logs | `fileSessionLog`, `inMemorySessionLog`, `remoteSessionLog`, `startSessionLogServer` from `@little-stack/harness/remote-session`; `HarnessSessionLog`, `createHarnessAppendIdempotencyKey` and the durable event types from `@little-stack/harness/events` (not the root) |
| Where `bash` runs | `localHost({ sandbox })`: `"auto"` (default), `"in-process"`, `"subprocess"`, or a sandbox factory (`subprocessSandbox({ ... })`, `tieredSandbox({ nextTier })`, `justBashSandbox()`) |
| Classify a script before running it | `classifyCommand(script, { runtime, policy })` → `run` / `escalate` / `deny`; `detectEmulationGap(result)`; `tier0CapabilityMatrix()` (all from `@little-stack/harness/sandbox`) |
| Write your own sandbox | `@little-stack/harness/sandbox` (`createShellRuntime`, `createEnvironmentToolBridge`, `createRuntimeToolBridge`, `localSessionWorkspace`, `resolveSandbox`, tracked-mount helpers) |
| Write or tune a host | `@little-stack/harness/host` (`createInMemoryOrchestrationServices`, `createDurableOrchestrationServices`, durable stores, `LocalSessionStore`, `HarnessOrchestrationServices`, `sessionKeyToPathKey`, local trace readers) |
| Little Workflow / Little Compute plumbing | `@little-stack/harness/internals` (hashing, skill and MCP resolution, workflow-tool plumbing, folder discovery). No stability promise; never import it from app code |
| Workflows as tools | `workflows: [asHarnessWorkflow(defineWorkflowResult, { definitionIdentity })]` (`asHarnessWorkflow` from `@little-stack/workflow`) + `workflowBudgets` |
| Task and workflow tools for the model | Offered only when usable: the four workflow tools with at least one entry in `workflows`; the five task tools with `workflows`, `agentGroups` or `humanInput` on a host with durable services. `createHarness({ taskTools?: boolean, workflowTools?: boolean })` decides it explicitly, per harness and not per turn. A host that reserves tasks itself sets `taskTools: true`. `taskTools: false` with the `ask_person` tool is an input error; with `humanInput: { tool: false }` it is allowed. `dynamicWorkflows` alone turns on neither group. The nine names stay reserved. Awaits release. |
| Record whether a run worked | `reportHarnessOutcome({ session, status })`, `createHarnessOutcomeReporter({ harness })`; read with `little-harness outcomes` / `aggregateLocalOutcomes`; with LittleDB, `sinks: [db.outcomeSink({ tracer })]` also sends them as user feedback |
| Scaffold programmatically | `@little-stack/harness/scaffold` (`scaffoldProject`, `scaffoldAgent`, `scaffoldDependencyVersions`, ...) |
| Long-term memory | `memory({ sourceDir \| backend, harnessDir?, description?, canWrite?, instructions?, guide?, maxIndexBytes?, maxPinned?, maxPinnedBytes?, skill? })`; layers: `memory: [memory({ sourceDir: "memory/company", harnessDir: "/persistent/company", description, canWrite }), memory({ sourceDir: ({ extraBody }) => ..., harnessDir: "/persistent/me", description })]`. The agent searches with `search_files` and edits files. The built-in `memory` skill includes up to 6,000 characters of `guide` per folder. A skill named `memory` in `skills` replaces it. Guide: `build-agents/memory.mdx` |
| Persistent files | `persistentDirs: [localDir({ harnessDir, sourceDir, commit })]` |
| Workflow adapter | `@little-stack/harness/workflow-harness` |
| Dynamic workflows (agent authors one-shot plans or defines workflows) | `dynamicWorkflows: dynamicWorkflows()` (helper from `@little-stack/workflow`); adds `run_ad_hoc_plan`, `search_authored_plans` and `define_workflow`. Defaults to `localWorld` on localHost, `virtualWorld` over `dataFs` on virtualHost; custom World callbacks receive optional `fs` with `dataDir` |
| Isolated fan-out (Harness alpha) | `agentGroups: { launcher, profiles, joinPolicies, reductionPolicies, ... }`; injects the five Agent Group tools. Launcher port/types/errors come from the experimental `@little-stack/harness/agents` |
| Durable agent checkpoints | `checkpoints: { writer }`; injects `checkpoint` while the trusted writer owns tier, identity, and verification |
| Ask a person without blocking | `humanInput: { deliver(request) }` (needs `localHost` or another host with `durable`); adds `ask_person` (returns `{ status: "asked", taskId }` at once) and `harnessToolContext(options).ask(question, { key? })` for tools (`humanInput: { tool: false }` = tools only). The agent reads the answer with `await_tasks`; if it is not in, the turn parks. `answerInputRequest({ harness, sessionId, requestId, answer: { option \| text \| value }, answeredBy? })`, `listInputRequests({ harness })`, then `resumeParked({ harness, onResult })` continues parked turns (also `maxWaitMs` timeouts; call it on a timer; a turn that fails to continue is retried after `retryDelayMs`, doubling, and dropped after `maxAttempts`, default 5). Re-answering with the same answer finishes an answer the process stopped recording. Guide: `build-agents/asking-a-person.mdx` |
| Serve an agent folder, run it on a timer | `little-harness start <name> [--port] [--host] [--token]` serves `connectors/`, `POST /sessions/<s>/messages` (`{ prompt }`), `POST /jobs/<type>`, `GET /questions`, `POST /sessions/<s>/questions/<requestId>/answer`, `POST /schedules/<id>/run`, and calls `resumeParked` every 15 s. Without `--token`/`LITTLE_HARNESS_TOKEN` it binds loopback only (a non-loopback `--host` refuses to start) and the API takes only JSON requests to `localhost`/`127.0.0.1`/`[::1]` with no `Origin`; set a token behind a tunnel (ngrok, cloudflared), since tunneled requests arrive from loopback. `little-harness dev <name>` restarts on change with a terminal chat (sends `LITTLE_HARNESS_TOKEN` when set). Schedules: `schedules/<id>.ts` default-exports `defineSchedule({ cron, timezone?, prompt \| type + input, session?: "new", catchUp?: true })` (root export); `little-harness schedules <name>` / `schedules run <name> <id>`. Guide: `build-agents/serving-agents.mdx` |
| Trace/debug | inspect `.little-harness/sessions/**/trace.ndjson` |
| Per-turn model and prompt | `createHarness({ turnOptions: async ({ sessionId, session, extraBody, trigger }) => ({ model?, system?, temperature?, activeTools?, providerOptions?, ..., onEvent? }) })` (`HarnessTurnOptions`): awaited once per turn after the session is known, on every path (`generateHarness`, `streamHarness`, connectors, schedules, `little-harness start`); a call's own options win, `runtime`/`trace` merge, both `onEvent`s run; a throw fails the turn |
| LittleDB manages the prompt (LittleDB account required) | `const support = db.managedHarness({ slug, bootstrap: { system, model: "fast" }, schema: z.object(...), models: { fast, smart } })` then `createHarness({ ..., turnOptions: support.turnOptions })`: each turn runs its session's version (sticky; leaves a rolled-back version; outages fall back to the last live answer then the bootstrap, with a circuit breaker), traced with it. A bootstrap edit after v1 becomes a "Changed in code" proposal LittleDB rebases onto live (`littledb pull harness:<slug> --field system` takes the live text back). Content failing `schema` or naming an unknown slot runs the bootstrap. `support.registry` (+ `support.registry.world(inner)`) for agent-made workflows; `support.evalWorker({ run })` runs experiments (inside, turns run the candidate). Safe managed turns install the run’s gate automatically and accept `evalToolGate(run)` if the call supplies it. `littleDBFromEnv()` is offline without `LITTLEDB_URL`; `testLittleDB()` from `@little-stack/littledb/testing` for tests. Workflows: `db.managedWorkflow({ slug, bootstrap })` + `versionedHarnessWorkflow(source, build)` from `@little-stack/workflow` |
| LittleDB (LittleDB account required) | `createLittleDB({ url, apiKey })` from `@little-stack/littledb`: by hand, `db.resolve({ kind: "harness", slug, stickyKey, bootstrap, schema? })` picks the version (`{ system, model }` content; `mode` live/trial/holdout/none) and you pass `system`/`model` per run to `generateHarness`/`streamHarness`; `onEvent: db.harnessTracer({ harness, resolution }).onEvent` sends each turn as a trace (raise `trace.content.previewBytes` from 512 for whole prompts), with how it started from `generateHarness`/`streamHarness({ trigger: { kind, source?, from?, label? } })` (`HarnessTrigger`; connectors, schedules, the agent server and the REPL set one, yours wins; sent as `triggerKind`/`triggerSource`/`triggerFrom`/`triggerLabel` metadata on `harness.session.started`, redact `triggerFrom` with `trace.redaction.metadataKeys`); `db.score({ traceId, name, value, source })`; `dynamicWorkflows({ registry: db.agentWorkflowRegistry({ harness }), world: (run) => db.tracingWorld(localWorld({ dataDir: run.dataDir }), { workflow: run.handle, ... }) })` makes each `define_workflow` a draft version with a proposal a person approves (each run's trace carries the session and points at the turn's trace and the tool call; no `sessionId` needed); `db.evalWorker({ subjects, run })` runs LittleDB experiments in the app. OTLP/HTTP at `<url>/v1/otlp/v1/traces` is the alternative. Docs: `reference/using-littledb.mdx` |
| Workflow plans in LittleDB (LittleDB account required) | `db.tracingWorld` automatically uploads the plan by workflow slug and hash; trace `metadata.planHash` and each workflow span's `planHash` name it; every workflow root carries its `workflow` slug. Step `stepKey` joins plan ids with `.`, never item keys (omitted if the enclosing group's key is unknown); `branchOf` is the parallel span's exact `stepPath`, retaining ancestor retry markers. Every `branches` list (capped at 100) carries uncapped integer `branchCount`, `branchFailed` and `branchRunning` totals for that attempt in both content modes. Built-in Worlds provide optional `readWorkflowVersion(id)` for kept plans; older/custom Worlds without it still trace but cannot upload a kept plan without its draft event. `flush()`/`shutdown()` include queued plan reads/uploads. `captureContent: false` sends a structural, incomplete plan, keeps decision targets, and omits `branchKey`/`branches[].key`; existing step paths and nested `branchOf` paths still expose URL-encoded item keys. Do not treat content suppression as full anonymization. |
| Trace declared answer shapes | An input type with `output` gives LittleDB the schema of the parsed answer. The turn span carries its shape hashes and input type key even with `captureContent: false`. An output override carries its own hash and an override marker. |
| LittleDB managed memory | On `createHarness`, use `memory: db.memory.layers({ keys })` with the `db.managedHarness` turn hook. Supply `subject` for a harness without that hook. Attach layers to the agent in LittleDB and derive all known keys from verified backend context. Each new turn loads its layers. `canWrite` can narrow rules to read-only and `onStore` receives receipts. For local memory use `memory: { sourceDir }`. Docs: `littledb/memory.mdx`. |
| Layers attached in LittleDB | On the server, call `db.memory.attached({ subject, session, keys })` with the authorized values and mount the returned `memory` options for one turn. Each layer has its own guide, listing order and write permission. An outage yields no attached layers. |
| LittleDB guardrails and autonomy (LittleDB account required) | Set in LittleDB, not in code: `policy.autonomy.mode` (`review`/`guarded`/`auto`) decides what the improvement loop ships without a person; guardrails (UI, `/v1/guardrails`, or the LittleDB agent) are rules in words with exact checks (protected text/fields, behavior rules over tool calls) that a change must keep. The loop never changes tool code, so enforce money thresholds in the tool (`harnessToolContext(options).ask` above the limit) and add a guardrail so no version works against it. Docs: `littledb/guardrails.mdx` |
| Users' feedback to LittleDB (LittleDB account required) | Stored as scores with source `user`; reviews, trials and rollback weigh it (`policy.feedback.gate`: `off`/`harm`/`require`). Reactions and outcomes: `sinks: [db.outcomeSink({ tracer, feedbackName? })]` (success/failure = thumbs up/down, partial = rating 3/5, a 0..1 `score` = rating, `detail` = comment, `reporter` = userId, `reportKey` = stable id, `revision` = the caller's order under the key (LittleDB keeps the highest; a late older one, or one without a revision once the id has one, is `stale` and the sink answers `{ ok: true, stale: true }`; a different report at the revision applied is a 409), `retracted` withdraws unless the person since reacted the other way (with a revision, the store decides); never throws). Backend: `db.feedback({ traceId \| sessionId, thumbs?, rating?: { value, scale? }, comment?, survey?, answers?, userId, id: feedbackId(userId, messageId) })` (needs a target and something said; throws), `db.retractFeedback(id)`. Browser: mount `db.feedbackHandler({ authorize: (req) => ({ userId }) \| null, resolveTrace? })` (Fetch handler, `POST`/`DELETE`; forces `userId`, scopes ids per user, 16 KiB limit, JSON only; the key never reaches the browser). A turn's trace: `tracer.traceIdFor(sessionId)` right after it, or `tracer.traceIdForTurn(sessionId, event.turnId)`. Key scope `feedback` (or `ingest`). Keep `userId` pseudonymous; comments reach the reviewer as untrusted data. Docs: `build-agents/user-feedback.mdx` |
| Installed application flow | `codeFlow: { admission, input }` on generate or stream. Use `runPinnedCodeFlow` for a standalone one-shot run. See `docs/code-flow.md`. |

## Generic Harness Pattern

```ts
import { openai } from "@ai-sdk/openai";
import {
  createHarness,
  inputType,
  localHost,
  streamHarness,
} from "@little-stack/harness";
import { z } from "zod";

const harness = createHarness({
  host: localHost({ dataDir: ".little-harness" }),
  model: openai("gpt-5"),
  system: "Help users complete customer support work.",
  inputTypes: {
    "support.ticket_triage": inputType({
      description: "Triage one support ticket.",
      inputSchema: z.object({ id: z.string(), body: z.string() }),
      toMessages: ({ input }) => [
        { role: "user", content: `Triage ticket ${input.id}:\n\n${input.body}` },
      ],
    }),
  },
});

export async function POST(req: Request) {
  const { messages, chatId } = await req.json();
  const result = streamHarness({ harness, messages, session: chatId });
  return result.toUIMessageStreamResponse();
}
```

## Workflow Harness Pattern

Use `@little-stack/harness/workflow-harness` only for Little Workflow-compatible harness work:

```ts
import { createWorkflowHarness } from "@little-stack/harness/workflow-harness";

export const customHarness = createWorkflowHarness({
  aiLoop: {
    async generate({ model, system, messages, tools, signal }) {
      return {
        output: "done",
        usage: { inputTokens: 0, outputTokens: 0 },
      };
    },
  },
});
```

Return `{ kind: "delegate_to_default" }` when custom behavior should fall back to the default workflow harness.

## Dynamic Workflows Pattern

Configured `workflows` are pre-authored tools. `dynamicWorkflows` lets the agent author a **one-shot plan** for a request no configured workflow fits, run it once, and recall it later.

```ts
import { createHarness, localHost } from "@little-stack/harness";
import { dynamicWorkflows } from "@little-stack/workflow"; // helper injects the plan-lowering factory

const agent = createHarness({
  host: localHost({ dataDir: ".little-harness" }),
  model,
  tools: { docsSearch, docsRead },
  dynamicWorkflows: dynamicWorkflows(), // off by default; NOT a bare `true`
});
// Optional: dynamicWorkflows({ exclude: ["dangerousTool"], limits: { maxSteps, maxRuntimeMs }, models: { fast: haiku }, define: false })
```

Adds two model tools: `run_ad_hoc_plan` (author + run a step-DAG plan of `tool.call`/`ai.generate` steps; returns the result) and `search_authored_plans` (recall a prior plan and re-submit it; returns up to five completed plans, newest first, one per distinct plan). A `tool.call` step is `{ id, uses, tool, with }`; an `ai.generate` step is `{ id, uses, model, prompt, output? }`, where `model` is `default` (the agent's model) or a slot from `models`. Unknown step fields, an empty prompt and `$input.x`-style references are rejected at submission; missing `needs` are added. Every submission re-runs every step; wrap tools that write with `once(tool, { key: (input) => input.applicationId })` so a step that repeats the call in the same session gets the recorded result (this covers configured workflows' steps too; agent's own calls and other sessions run again; a result that cannot be saved as JSON makes a repeat throw `HarnessPersistenceError` instead of rerunning). Step tool calls get the agent call's harness context plus `harnessToolContext(options).idempotencyKey` (same tool + input or key + session).

It also adds `define_workflow` (off with `define: false`), for work that will come again: the agent sends `{ id, description, inputSchema, outputSchema, tools, policy?, models?, runWith? }` and gets a `defineWorkflow` workflow planned once by its own model (steps on `default` or a `models` slot, limited to the definition's `models` list when given; `policy` in every model step). From the next turn on, in every session on the same host `dataDir`, it is a tool named after the id (`.` becomes `_`); `runWith` runs it in the defining call. Same id again = new revision. Definitions live in `/persistent/dynamic-plans/workflows/`; runs, plans and grades in `<dataDir>/agent-workflows` (open with `localWorld` for `gradeRun`). See the docs site guide `build-agents/dynamic-workflows.mdx`.

Two optional hooks put agent-defined workflows under the host's control. `dynamicWorkflows({ registry: { defined?, resolve? } })`: `defined(record, { sessionId, turnId })` runs after `define_workflow` stores a revision and may return `{ note?, metadata? }` (the note replaces the default one in the tool's answer; the metadata reaches the `runWith` run); `resolve(records, ctx)` runs at turn start and returns the offers (records, other revisions, or definitions the registry holds, each with optional `metadata`). Without a registry every stored definition is offered; if `resolve` throws, the turn offers none and carries a warning. `dynamicWorkflows({ world })` takes a World or `(run) => World` for defined-workflow and one-shot-plan runs; `run` is `{ kind: "defined" | "ad_hoc", workflowId, handle, runId, dataDir, sessionId, turnId, definition?, revision?, metadata? }`, and the default stays a Local World at `run.dataDir` (the host's agent-workflow store for defined workflows, the session's store for one-shot plans). LittleDB's registry and tracing World use these hooks (below).

## Implementation Notes

- `createHarness` requires `host`; `model` may be omitted when the call or `turnOptions` supplies one. Without any model the turn fails before a provider call.
- Reviewer code versions use `harnessFormat: 3`. A pinned tool or single-export flow can use `io.agents` through an owner-installed broker. Name permitted agents in `spawns`, opt in to inline calls with `spawnsInline`, and keep agent tools inside the entry's `calls`. Shapers and fillers have no spawn authority. Signed format 2 snapshots keep their original readers and pins.
- LittleDB's `managedHarness({ resolveModel })` can supply a `provider/model` descriptor and payer (`key` or `credits`); named `models` slots take precedence. A parked turn pins its version, content and actual model decision. Fresh clients and repeated parks restore the same descriptor through `resolveModel` without resolving latest; retain that resolver on restart. A malformed model pin, removed required resolver, or legacy prompt-only pin with no model decision fails closed. Legacy named-slot pins still work; a new explicit code/slot decision is not replaced when a resolver is later added. A missing provider key must fail rather than switch to credits. The hook's `metadata` reports the version; its `pin` is the opaque durable decision used to continue it.
- `generateHarness()` resolves to `HarnessTurnResult`, a union on `status`: `completed` or `parked` (a tool
  parked the turn). Narrow with `status === "completed"` before reading `text`, `output`, `persistence` or
  `commitManual`; `trace`, `session` and `artifacts` exist on both. Every example that reads a completed-only
  field needs that guard, or it does not compile.
- Checkpoints (available since `0.2.0-alpha.2`) are opt-in through `checkpoints: { writer }`. The model may supply only a label,
  `goal_reached | pre_risky_op` kind, rationale, and evidence artifact ids. The writer derives durable
  identity and owns tier, state, author, time, cost, retention, and verification; the model cannot claim
  `verified_green`. The writer receives the Harness-supplied session/turn/model-step/sequence position, and
  retries carry the same deterministic call identity. A writer may return `coalesced` with an existing
  milestone id for a distinct semantically redundant call; preserve that call's own identity instead of
  treating milestone id as the call key. Little Compute's Direction-v2 local profile coalesces against the
  current compatible checkpoint head, not any historical matching tree, and does not rewrite the original
  milestone's Harness position. The retained advanced profile keeps its existing non-coalescing replay behavior.
  The tool reports any shortened annotation fields or evidence list in `truncated`.
- Use `defineAgent(name, spec)` with `createHarness({ subAgents, models })` for reusable
  in-process sub-agents. From a developer tool, read `harnessToolContext(options).agents` and
  call `run` with a named or inline spec or `generate` for one tool-free attempt. Await calls
  before returning and branch on the typed result. Use `asTool` to offer a registered agent
  to the parent model and expose only the desired model and effort choices. Child tools
  must be inside the live parent grant, with no nested spawns or approval bypass. A dollar
  ceiling needs the shared logical-turn ledger and a trusted request price bound.
- Agent Groups (Harness API available since `0.2.0-alpha.2`; Compute adapters remain unpublished) are
  opt-in through the neutral `agentGroups` launcher port. The model selects declared composite
  profile, join-policy, and reduction-policy handles; it never supplies raw resources, secrets, tools,
  network policy, priority, verifier, or check-set bindings. Schemas enumerate trusted handles/descriptions;
  per-member and aggregate prompt bounds apply, and reservations run concurrently. `spawn_agent` lowers to a
  one-member atomic group. The launcher port (`HarnessAgentGroupLauncher`), its request/result types, the
  `HarnessAgentGroup*Error` classes, the `HARNESS_AGENT_GROUPS_PROTOCOL_VERSION` /
  `HARNESS_AGENT_GROUP_PAGES_PROTOCOL_VERSION` constants and the ledger projection types are imported from the
  experimental `@little-stack/harness/agents` entry; only `HarnessAgentGroupsOptions` is on the root.
  Model tool launches omit deadline fields. Managed Little Compute uses the parent lease expiry pinned
  by the host. Omit `maxWaitMs` to use `agents.limits.joinWaitMs` (default 300,000 ms),
  or pass `0` to check immediately. A wait expiry leaves children running. Use `cancel_agent_group`
  for explicit cancellation.
  Launchers must atomically accept all ordered members or none, use unique group refs,
  and deduplicate `callIdentity`; accepted group/member bindings commit through one durable authority. Throw
  `HarnessAgentGroupLaunchRejectedError` only when no member was accepted. Other start failures are
  acceptance-indeterminate and retry the same identities. A v1-only launcher keeps byte-identical complete
  snapshots and a 1,024-member configuration ceiling. Supplying the optional `paged: { watch, join, cancel }`
  object (all three or none, enforced by the type) selects the 10,000-member aggregate/change path: cursors are opaque, authenticated or store-bound, and distinguish
  invalid/expired/mismatched errors. The v2 page request accepts legacy v1 member changes while preferring an
  explicit gap-free `member | group_control` change union; group-only deadline/return/cancel transitions consume
  the same sequence instead of fabricating a member update. Aggregate version equals the page high-water;
  canonical byte/count/cursor limits and exact request replay fail closed. Join/cancel `begin` mutates once while
  cursor `continue` only reads the stored result. A bounded join may return a durable, digested
  `pendingOperation`; Harness presents it as `operation.state: "waiting"` and requires its exact ref on
  continuation instead of inventing a deadline result. Little Compute's paged launcher
  (`littleComputeAgentGroups`, from the unpublished `@little-stack/compute/harness`) projects only bounded
  summaries plus opaque Artifact refs; its legacy snapshot methods intentionally fail and are not selected
  when `paged` is present. Its internals belong on Compute's "Use from Little Harness" page, not in Harness docs. A paged ledger must
  reserve each join-begin identity before launcher I/O and share its active reservation fence with group GC.
  If a launcher binds an operation ref but the response payload or terminal visibility is incomplete, Harness
  returns `operation.state: "continue_required"` with only that opaque ref; the caller resumes through the
  normal join continuation, and the reservation is released only after visibility is authorized.
  The compact ledger path is O(changes), with deterministic
  sequence/member/receipt records and direct response-loss recovery on both Map and file durable stores; atomic
  launch remains O(members), uses a direct ref index rather than history scans, and persists an exact start-envelope
  digest. Prepared launch journals compact after commit and reconstruct replay with point reads. After acceptance,
  exact start replay returns an immutable accepted-start receipt before launcher I/O; it never exposes mutable
  terminal rows, relaunches the group, or rewinds progressed member authority. Receipt replay
  requires an authority-bound commit identity (including zero-change join reductions), not just a matching
  high-water mark. Replay history retains 4,096 sequences plus bounded live-call/expiry windows and permanent
  retired-call digests, with a 65,536-call typed lifetime ceiling before adapter I/O; old cursors fail with typed
  `expired`, and cursorless reads reopen at the durable high-water. Explicit exact-CAS terminal collection removes
  bulky group/task/operation/result-ref authority crash-safely while leaving compact global group/start receipts
  that block cross-session resurrection. GC revalidates immediately before deletion and conditionally removes
  exact owner digests through a recoverable cleanup state. Its owner list is bound to exact member first-publication
  identities and aggregate result-ref count; durable `deleting` is an irreversible writer fence across restarts.
  Result-ref publication uses sorted per-ref locks and recoverable claims proven by the exact immutable publication
  sequence; unchanged refs preserve their first publication sequence/revision/digest. Operation result
  bytes stay hidden from the model until the page reaches their version, and result refs must have direct same-group
  ownership published no later than that version. Legacy snapshots and
  pages both require separately fenced join reductions, bounded
  summaries/result refs, terminal-only bounded failure codes, bounded timestamps, and no raw child output.
  Queued/running members cannot publish a result ref or failure code. `first_verified` requires a
  trusted receipt bound to configured verifier/check-set handles; only derived `verified: true` is model-facing.
  Adapter task refs stay internal. The two base ledger capabilities are optional unless `agentGroups` is configured;
  the page trio additionally requires compact group lookup and O(changes) page projection.
  After external launch binding, mutate/cancel through the Agent Group port rather than generic task-ledger
  methods.
- `little-harness new <name>` adds another agent to an existing workspace; do not present it as the
  primary new-workspace command.
- Install: Node.js >= 22; `ai` is a **peer dependency** (`^7.0.0`) — `pnpm add @little-stack/harness@0.2.0-alpha.6 ai@^7 zod @ai-sdk/<provider>`. AI SDK 6 is unsupported. The root entry re-exports `LanguageModel`, `ModelMessage`, `UIMessage`. Package exports use the `default` condition (require(esm) works) and expose `./package.json`.
- AI SDK 7 names in examples that call `ai` directly: `instructions` (not `system`) for `generateText`/`streamText`, `isStepCount` (not `stepCountIs`), `onStepEnd`/`onEnd`, and tool execute options carry `context` (not `experimental_context`) — custom tools reading `callerRunIdentity`/`sequenceIndex`/`modelStepId`/a workflow `signal` read `context`. The harness's own options are unchanged: `createHarness({ system })`, `toUIMessageStreamResponse()`. `stopWhen` is a per-call `generateHarness`/`streamHarness` option (not `createHarness`), with an always-on cap of explicit `turnLimits.maxSteps` or otherwise `workflowBudgets.maxModelSteps` (20 by default); caller conditions can stop earlier but cannot disable it.
- `localHost()` defaults to `.little-harness` and stores sessions, artifacts, persistent checkouts, staged skills (`.agents/`), turns, workflow run stores (`workflows/`), and traces. It sets the optional `HarnessSession.dataDir` port field to the session folder; a custom host without `dataDir` gets `<cwd>/<sessionId>/workflows`.
- Sandbox modes: `localHost({ sandbox })` (type `HarnessSandboxMode | HarnessSandboxFactory`) defaults to `"auto"` (was `"in-process"` before 0.2.0): in-process just-bash only when `runtime.python` and `runtime.javascript` are both explicitly `false` and network is off; `subprocessSandbox()` otherwise (so almost always). `"in-process"`, `"subprocess"` (defaults only), or a factory override it. `subprocessSandbox({ env, watchdogGraceMs, initTimeoutMs, nodePath, workerPath })`: empty env by default (replaced, not merged), SIGKILL watchdog (5000 ms grace), 30 s init deadline; bundlers need `workerPath` or `@little-stack/harness` kept external.
- Tier-0 contract: just-bash is a **compatibility layer for trusted tool patterns, not an isolation boundary**. Never describe it as protecting against untrusted scripts. Model-authored code must not run in-process (`"auto"`/`"subprocess"` enforce this; `"in-process"` does not). The subprocess sandbox is the floor beyond pure read tools; `defenseInDepthForAdapter("subprocess")` is true and `("in-process")` false because the layer patches process-wide globals. Neither tier confines native code — use an OS sandbox behind a custom factory.
- Tiered execution (opt-in): `localHost({ sandbox: tieredSandbox({ tier0?, nextTier?, policy?, matrix? }) })` (`tier0` defaults to `justBashSandbox()`, in-process just-bash). Escalates when `classifyCommand` returns `"escalate"` (before running) or `detectEmulationGap` matches stderr after a Tier-0 run (retried once). Sticky; carries env + cwd only; invisible to the model (hints from Tier-0). Needed-but-unavailable tier or `policy.denyCommands` → refused with exit code 126 (`TIER_REFUSED_EXIT_CODE`). Events: `harness.runtime.tier.escalated`, `harness.runtime.tier.unavailable`, `harness.runtime.command.denied`. Unsupported commands run on Tier-0 exit 127 (`command not found`). `classifyCommand` reads through `command`, `builtin`, `exec`, `env`, `timeout`, `nice`, `nohup`, `xargs`, `setsid`, `stdbuf`, `sudo` and `find -exec` to a literal command, so `env cat f` is denied like `cat f`; a target that is not a literal word (`env "$tool" f`) is not followed. The bundled Tier-0 adapters also drop denied commands from their command set, so a denied name reached through an expansion is refused at Tier 0 (126) and never retried on the next tier. On a real-shell tier `denyCommands` guards against accidents and is not a security boundary; a custom Tier-0 adapter enforces its own policy. Dispose bracket uses `snapshotTrackedMounts`/`emitTrackedMountFileChanges` (from `@little-stack/harness/sandbox`).
- Tiered shell check-ins require per-command cancellation in every configured tier. The default in-process tier supports it. A custom tier can declare `{ factory, supportsCommandAbort: true }` when it observes the supplied abort signal for queued and running commands. Bare factories default to synchronous execution. Hosts without a resume consumer can set `PreparedTurn.taskControlMode` to `"in-turn"` for turn-local check, cancel and wait tools.
- Shell limits: set `runtime.executionLimits` on Harness to use just-bash interpreter budgets. Set `virtualHost({ maxTotalBytes })` for the default filesystem retained-byte quota per session. Custom filesystems supply their own quota.
- Workspace file tools: explicitly add `createWorkspaceFileTools({ fs, workingDir })` from `@little-stack/harness/sandbox` to the tool set beside `bash`. Pass bash's scoped `IFileSystem` and initial working directory. `read({ path, startLine?, endLine? })` reads inclusive 1-based UTF-8 line ranges, `write({ path, content })` creates or replaces text in an existing directory, and `edit({ path, oldText, newText })` replaces one exact match or fails. Mount permissions and ordinary tool approval apply.
- Use `createSubprocessCodeRunner()` from `@little-stack/harness/sandbox` for local compiled ESM with per-invocation broker access, checkpointed CPU, a guest heap ceiling, canonical JSON byte limits and a parent deadline. `createInProcessCodeRunnerForTests()` takes trusted fixtures and provides no isolation or CPU/memory enforcement. Guide: `code-runner.md` in the packaged docs.
- Disposal errors of any sandbox are reported as `harness.runtime.dispose.failed` (never thrown; `doctor` counts it as a failure).
- Harness ports break in 0.2.0: a sandbox factory (`HarnessSandboxFactory`, e.g. the one `justBashSandbox()` returns) takes `CreateSandboxOptions` with `{ workspace }` (a `HarnessWorkspaceSpec`), not `{ session }`; `toolContext` is required when `tools` are passed to a sandbox factory; `HarnessSession` gained `setStatus`, `markMessageStaged`, and read-only-persistent-dir accessors; `HarnessHost.kind` is a `string`.
- Workflows as tools: `createHarness({ workflows })` takes `HarnessWorkflow` objects. A `defineWorkflow` result must be wrapped: `asHarnessWorkflow(workflow, { definitionIdentity })` from `@little-stack/workflow` (`definitionIdentity` required: stable string or `{ notApplicable: true }`); `loadWorkflow(folder)` results already are HarnessWorkflows. Tool name = id segments joined by `_` (`billing.refund` → `billing_refund`). The model receives `{ status, runId, outputSummary?, outputPath? }` (failures add `causeCode`, `message`), with `outputSummary` capped at 4096 chars — never the typed output. `workflowBudgets.maxConcurrentWorkflowRuns` (10) / `maxQueuedWorkflowRuns` (100) bound inline fan-out per session (FIFO; overflow → `causeCode: "max_queued_workflow_runs"`). Agent folders discover `workflows/*.ts` default exports (must be HarnessWorkflows) via `loadHarness`.
- Outcome capture: `outcome.reported` is a side-channel trace event (not in the session log). `reportHarnessOutcome({ session | sessionId+harness | tracePath, status, score?, detail?, source?, reporter?, reportKey?, revision?, retracted?, stepPath?, promptHash?, sinks? })` and `createHarnessOutcomeReporter({ harness, sinks?, source? }).report(...)` never throw (result `{ recorded, event?, delivered, stale, failed, errors }`; `stale` counts sinks whose store already held something newer). Under one `reportKey` the reader ranks by `revision` (missing lowest); at one revision the first report stands and a retraction wins. Read with `aggregateLocalOutcomes({ dataDir, sessionId? })`, `aggregateOutcomes`/`foldOutcomeReports`, or `little-harness outcomes [session-id]` (rates per promptHash/stepPath with sample size `n`; `successRate` null when n = 0).
- Chat SDK connectors: `reactions` are ON by default (thumbs up/down on agent replies → outcomes, `source: "chat-sdk"`, pseudonymous reporter `anon_<16 hex>`); `reactions: false` opts out; `reactions: { sinks: [db.outcomeSink({ tracer })] }` sends them to LittleDB as user feedback. `attachments` are on by default: inbound files become UIMessage `file` parts (10 MiB per file, `DEFAULT_ATTACHMENT_MAX_BYTES`; `attachments: { maxBytes, onSkipped }`; `false` opts out); skipped files become a text note, never a failed turn. Helpers `resolveInboundAttachments`, `createReactionOutcomeHandler`, `classifyReaction` are exported from `@little-stack/harness/connectors` (not `/runtime`).
- `@little-stack/harness/scaffold` exports `initWorkspace`, `scaffoldAgent`, `scaffoldProject`, `renderAgentSource`, `resolveProvider`, `resolveModelChoice`, `scaffoldDependencyVersions`, `providerDependency`. Scaffolds pin `@little-stack/harness` (^own version), `ai` ^7.0.0, the provider's AI SDK 7 range, and TypeScript 6 — never `latest`.
- The sandbox, tools, session log, and orchestration are decoupled ports (docs site: Runtime → Execution Environments). Sandboxes (`HarnessSandbox`) are created per turn by a `HarnessSandboxFactory` from a `HarnessWorkspaceSpec` (mount table + capability toggles), never from a session object; `localHost({ sandbox })` swaps the factory, `localHost({ orchestration })` swaps the durable ledgers (`createInMemoryOrchestrationServices()` from `@little-stack/harness/host` ships as an alternative; both backends share one ledger core over a five-method `DurableJsonStore`), and `localSessionWorkspace(session)` (from `@little-stack/harness/sandbox`) builds the canonical `/session`,`/artifacts`,`/persistent`,`/.agents` layout.
- For a configured experimental Little Compute prepared installation, its `littleComputeSandbox({ socket, preferPreparedSessions: true })` adapter (from `@little-stack/compute/harness`) tries prepared acquire before ordinary open. A Tier-1 session is one persistent shell: commands from parallel tool calls queue and run one at a time rather than failing as busy. Only an explicit miss permits fallback; uncertain errors refuse escalation. The Harness prelude and workspace handoff still run. With the `prepared-workspace-overlay.v1` kernel feature, unused stock can serve different workspace paths within the same project/configuration/runtime identity; the one-use claim verifies and installs an archive up to 128 KiB before promotion. Larger archives miss to ordinary open. Earlier installations match exact workspace bytes and path. Opened sessions report `source` (`prepared`/`ordinary`) and, after an explicit miss, `preparedMissReason` (`stock_empty`, `workspace_too_large`, `slot_unavailable`, `unreported`); `littleComputeSandbox({ onSessionOpened })` observes them without being able to fail escalation. Private keepalives and workspace installation do not count as user commands; maintenance stops before handoff. Fixed Python developer-socket timings are not a Harness/Vite latency guarantee.
- `subprocessSandbox()` runs just-bash in a lazily spawned child process: exec + `js-exec` tool calls proxy over stdio to the parent's Runtime Tool Bridge, and spawn receives an empty environment by default so parent credentials never reach sandboxed code (the OS may inject non-secret process metadata). Events are identical to the in-process adapter because `createShellRuntime()` owns them once.
- `bash` accepts `command` and optional `cwd`. `runtime.codeRuns` gives developers a 600,000 ms cap and 30,000 ms check-in by default. With a ledger and a cancellable sandbox, use `check_task`, `await_tasks`, `set_task_wakeup`, or `cancel_task` when `bash` returns a running task ID.
- The durable event log is the session's source of truth: `startSessionLogServer()` serves the strict `lh.remote-session.v1` protocol over HTTP (optional bearer token) and `remoteSessionLog({ baseUrl })` is a `HarnessSessionLog` client (configured via `sessionLog`; there is no `durability` alias; both from `@little-stack/harness/remote-session`, the type from `@little-stack/harness/events`) — a fresh process with the same `runId` resumes from the remote log alone. Every `DurableHarnessEventInput` requires a caller-generated `appendIdempotencyKey`; derive it before transport with `createHarnessAppendIdempotencyKey({ runId, eventType, logicalEventId })` (from `@little-stack/harness/events`). It is distinct from optional causal `occurrenceId`. Identical `(runId,key,digest)` retries return the original event/sequence, different content conflicts, and transports/stores must never invent a replacement key. Use `payloadArtifactId` instead of inline `payload` for large content. Multi-step turns re-call the model per step on replay; tool side effects are never re-executed. A model tool runs only after its `harness.tool_call.started` append is acknowledged, and a failed model or tool append fails the turn (`generateHarness` rejects, `streamHarness` `finished` rejects) instead of completing.
- File mutation emitters allocate one stable `occurrenceId` at the mutation boundary and share it across the mutation's file/tool/artifact projections. Repeated byte-identical writes are distinct occurrences; never use a content hash as the logical mutation identity. Remote adapters pass that identity to `createHarnessFileMutationEvents()` before transport retry.
- Turn budgets: `turnLimits.accounting` defaults to `"run"` (legacy per-run reset). `"logical-turn"` persists actual SDK-visible provider attempts and known response cost across parks/resume/restarts through `orchestration.turnBudgets`; initial trusted session + runId identify the origin and continuation `budgetRef` must survive unchanged. Concrete V2/V3/V4 model handles and `prepareStep.model` overrides are metered before actual provider I/O, not by `model.called` notifications. Genuine repeated calls count again; completed response/tool-effect replay has no fake model charge. A step-only budget (no `maxCostUsd`) may continue after unknown usage, retaining every reservation as a consumed step; it never converts unknown usage to zero or refunds the step. With a cost ceiling, a retry sharing the ledger instance waits for an in-flight priced write for that logical turn, then checks the updated spend. Unresolved reservations and invalid or unknown usage or pricing stop with `BudgetStateUnavailable`. HTTP status/isRetryable alone is not a zero-usage certificate; only the host may attest a free refusal with opt-in `turnLimits.refusedBeforeEffect(error, { provider, modelId })`, asked only when the provider call itself rejects (never aborts, begun-stream errors or usage-less streams), which settles the reservation `refused` (`refusal: "host-attested"`, zero usage/cost, still one step). A limit reached on an AI SDK retry throws the typed `HarnessTurnLimitError`, not `RetryError`. Missing/corrupt accounting stops both modes and grants no fresh allowance. Known cost threshold uses `CostLimitExceeded`; a crossing call may finish, so do not promise a prepaid hard cap or exactly-once provider billing. `deadlineMs` stays per run. File budget writes/origin journals fsync before ack; custom stores need optional `writeJsonDurable`; memory only qualifies within its instance. No Convex/caller counters.
- A trusted `host.modelBilling(model)` scope can require a debit bound before dispatch on capped logical turns. Reserve the gateway's full amount under the turn lock. Record an acknowledged full debit on an initial rejection with `estimated: true` for usage. Only retry within the remaining cap. Missing or conflicting acknowledgement keeps the attempt held.
- Only trusted hosts can attest zero billable effect. In logical-turn mode, `host.withModelAttempt(attempt, invoke)` can bind a verifier to one occurrence. Call `invoke(verify)` once. A verifier returning `false` or throwing keeps the receipt held. Return `undefined` to defer to `turnLimits.refusedBeforeEffect`. A refusal consumes a step and respects the retry policy. Never infer zero cost from status, headers, transport errors or missing usage.
- Trusted callers can supply async `beforeInvocation` to generate/stream/resume; the actual provider boundary awaits it then rechecks required-record errors/abort. Rejection blocks entry; `onEvent` cannot provide a safety fence. With this hook aliases fail closed: use concrete models, including dynamic overrides. An already in-flight invocation may finish.
- Remote tools (ships in `0.2.0-alpha.3`) get call-local `invocationId` after the model start gate. Same-run unfinished replay needs the original event occurrence; a recognized legacy replay missing it has no ID. localHost/virtualHost do not automatically log events; the agent server supplies file logs for managed continuations and caller-dispatched runs when none is configured. Workflow steps get their own `idempotencyKey`, without the parent ID. Server `dedupeKey` hashes version/kind/principal/scope/session/tool/identity, with `inputDigest` from validated input. The app must store these atomically with effects and refuse digest mismatch. New-turn retries, no-log crash recovery, bash and standalone writes need business keys. Timeouts may have run; turn aborts stay terminal. Only bounded `RemoteToolError` messages pass through. Defaults: 60s, 1 MiB requests, 4 MiB responses; HTTPS except loopback. Always `redirect: "manual"` on every runtime/endpoint, refuse all 3xx and `opaqueredirect` without reading Location/body, following or retrying; never forward credentials/body to a redirect destination. See `build-agents/remote-tools.mdx` and `demos/workerd-chats/data-service.mjs`.
- `fileSessionLog()` (from `@little-stack/harness/remote-session`) is a single-process reference backend: default sync acknowledges only after file and parent-directory fsync, newline commits each record, only a final unterminated fragment is discarded, and malformed complete records or per-run sequence gaps fail closed. `sync: false` is not crash durable; use Little Compute PostgreSQL for multiple writers.
- Treat every bundled file-backed durable root as private to the Harness process (for example mode `0700`, never tenant-writable). Portable JavaScript filesystem APIs cannot make ancestor validation and the following operation one fd-relative `O_NOFOLLOW` transaction, so the file backend is not a hostile-local-user path-race boundary; use database-backed orchestration for mutually untrusted writers.
- Trusted remote file adapters call `createHarnessFileMutationEvents()` from `@little-stack/harness/remote-session` after a file outcome is durable; this is the same canonical `harness.file.*` / `harness.artifact.created` serializer used by the local evented writer. Treat it as a bounded protocol boundary: metadata is plain JSON (no accessors/symbols), at most 10,000 nodes/64 levels/256 KiB, with 64 KiB strings, 1 KiB keys/labels, and 4 KiB paths.
- Developers can keep authored local skills in `./skills/<name>/`; the runtime materializes resolved skills read-only under `/.agents/skills/<name>/`; advertisements are absolute and remain valid after Bash `cd`.
- Remote skills must use explicit Git URLs, not shorthands like `org/repo` or `github:org/repo`. Omit `skills` to install all non-internal skills from the source; include a commit SHA/ref when version pinning matters because the cache is keyed by resolved commit SHA.
- Private remote skills can use per-source bearer auth or the host-level `LITTLE_SKILLS_GIT_TOKEN` plus `LITTLE_SKILLS_GIT_TOKEN_HOSTS` fallback.
- Risk gates are optional. Put `skillOidcToken` on `createHarness` or resolver defaults, and use `skillMaxRisk` globally or per source plus `skillRisk` for selected remote skill names.
- Remote Git skill failures are soft at runtime: unavailable repositories, missing selected skills, and failed remote audits skip that remote source and surface warnings. Local path/frontmatter errors remain strict.
- Little Compute workspace transfer excludes the runtime-owned top-level names `workspace`, `.little-compute-managed-agent`, `.little-compute`, and `.little-compute-supervisor`; keep caller application files outside those names.
- User tool names cannot be `bash`, `checkpoint`, or one of the five reserved Agent Group tool names, whether the tool
  is configured in `createHarness` or discovered under `tools/`, and even when `checkpoints` or `agentGroups` is not
  configured; rename an existing tool called `checkpoint`. The runtime injects `bash`, injects `checkpoint` only when
  `checkpoints` is configured, and injects Agent Group tools only when `agentGroups` is configured.
- Configured, discovered and MCP `start_*` tool names are allowed unless their exact name collides with an active generated workflow launcher; workflow handles still cannot begin with `start_`.
- Tool handlers receive Little Harness context through AI SDK execute options: `session`, `files`, `artifacts`, `extraBody`, `abortSignal`, and replay/spooling helpers. Read it typed with `const { files } = harnessToolContext(options)` (from `@little-stack/harness`); never type the second argument as `any`.
- Every error Little Harness throws on purpose extends `LittleHarnessError` with a stable `code` (for example `"page_call_limit"`, `"harness_append_idempotency_conflict"`, `"remote_session_protocol_error"`, `"file_session_log_durability_error"`); catch the base class to handle them all.
- MCP is exposed as ordinary AI SDK gateway tools, not a parallel execution API. Default gateway names are `mcp_list_tools` and `mcp_call_tool`; optional aliases are still normal tools.
- HTTP and SSE servers can declare `auth: { agent: { bearer: "SECRET_NAME" } }`, `auth: { agent: { header, secret: "SECRET_NAME" } }`, or `auth: { user: "oauth", scopes? }`. Pass an `mcp.auth` resolver that receives `{ server, session, turnId, extraBody, signal? }` once per authenticated server per turn. It returns `ready` with optional header and `fetch` overrides, `connect` with optional public display metadata, or `unavailable` with a public reason. `transport.fetch` is also supported on HTTP and SSE.
- A server that needs connecting exposes `connect_<id>` in place of its remote tools and guide. It returns `{ type: "little.mcp.connect", server, title, host }`, emits `harness.mcp.connect_requested`, and stops after that step. Unavailable servers emit `harness.mcp.server_unavailable` and a warning. Manifests and diagnostics use URL origin and path, with header values and query credentials omitted. MCP tool events identify the original tool via `metadata.mcp`.
- In what an HTTP or SSE MCP server writes back (tool results, tool lists and schemas, the message of its own JSON-RPC error), every exact copy of a known credential becomes `[redacted]`, and a number equal to one becomes `0`. Known: every header the `mcp.auth` resolver returns, and a hand-wired `transport.headers` or query value whose name has a credential word (`token`, `key`, `secret`, `auth`, ...) or that starts with `Bearer `/`Basic `. A resolver value under 12 characters makes the server `unavailable`; a hand-wired one is not searched for and adds an `mcp_credential_not_searched` warning. A server's JSON-RPC error reaches the model only when the harness's own `fetch` wrapper saw it in a 2xx answer; other failures are built from the server id, origin and path, and status.
- MCP gateway tools use the same trace, durability replay, Runtime Tool Bridge, abort signal, and `toolResultSpooling` behavior as other tools. Oversized MCP output goes through normal tool result artifacts.
- Anthropic prompt caching is on by default (`promptCaching`): the system prompt carries a cache point and the request turns on automatic caching, so later sessions and steps read the shared tools and instructions from the cache. That is 2 of Anthropic's 4 cache points; on Amazon Bedrock (provider id starting with `bedrock`) the automatic one is left out because Bedrock rejects it for older Claude models. Keep dates, user names and other per-session values out of `system`, or every session misses the cache. `createHarness({ promptCaching: false })` turns it off.
- MCP guide skills are staged under `.agents/skills/<server-id>-mcp/SKILL.md` when configured. They are guidance only and do not grant capability; `mcp` config and tool visibility control access.
- Per-agent `connectors/` folders are connection layers, not harness capabilities. `loadHarness()` ignores them.
- Both `@little-stack/harness/connectors` and `@little-stack/harness/connectors/runtime` statically reach `node:fs/promises` (via the shared `streamHarness` → skill-staging code), so a value import from either is server-only; a types-only import (`import type`) from any subpath is safe. The real distinction is discovery, not `node:fs`: `/connectors/runtime` omits the filesystem discovery helpers so a bundler does not statically link the connector-module dynamic-import machinery through it — that is why it is the right server-bundle surface.
- Use `@little-stack/harness/connectors` for the full surface: connectors, web-rich routes, session helpers, tool extensions, `harnessToolContext` (also on the root), tool UI types, plus the discovery helpers (`discoverConnectors`, `loadConnectorDescriptor`, `loadConnectorToolExtensions`). A value import statically links the discovery module. Explicit discovery-only import: `@little-stack/harness/connectors/discovery`.
- Use `@little-stack/harness/connectors/runtime` in server bundles for connector descriptors, route loaders, session registry, tool-context helpers, and tool-UI types. String connector ids still work because the loaders dynamically load discovery at call time.
- Prefer nested connector folders such as `agents/support/connectors/slack/connector.ts` when a connector has tool extensions, renderers, or delivery helpers. Flat `connectors/slack.ts` descriptors still work for simple connectors.
- A string connector reference like `loadChatSdkConnector({ agentDir, connector: "slack" })` is the shortest way to opt into extension discovery and portable session attachment. A statically imported descriptor object plus `connectorId` is functionally equivalent (same discovery/attachment/mirror) and is the typed option — a descriptor infers `TExtraBody`/`TUser`, a string ref is `unknown`. Neither is universally preferred; pick per route. A descriptor object without `connectorId` disables folder tools, session attachment, and mirror delivery.
- Use `extendTool(baseTool, { execute })` in `connectors/<id>/tools/<tool-name>.ts` for real connector capabilities. The folder name is the connector id and the file name is the model-facing tool id. Abstract base tools without `execute` are exposed only when the active connector provides an executable extension. The explicitly imported base wins over a same-name `tools/` base. Connector tool filenames are reserved-name validated (`bash`, `__proto__`, `constructor`, `prototype`, identifier regex).
- Read the harness execution context in a connector tool with `harnessToolContext<TExtraBody>(options)` (throws outside a run) or `tryHarnessToolContext<TExtraBody>(options)` (returns undefined). Do not cast `options`. `ctx.connector?.endpoint` is a typed `SessionConnectorEndpoint`. `ctx.extraBody` is `TExtraBody | undefined`.
- Carry connector-only tools programmatically with descriptor `tools?: ToolSet` (npm-distributed/inline connectors; loads even without `connectorId`; folder tools win per name).
- Abstract (execute-less) tools are hidden from the model on plain `streamHarness`/`generateHarness`/CLI runs too, each emitting a `{ code: "policy_warning", metadata: { reason: "abstract-tool-hidden", tool } }` warning. `bash`/runtime tools are unaffected.
- Do not put web/json-render/React presentation-only renderers in connector `tools/`; keep renderers under `ui/` or connector renderer folders. `connectors/web-rich/renderers/` is a naming convention with no runtime behavior.
- Portable connector sessions record active/passive/mirror/disabled endpoints in `/session/.harness/connectors.json`. First-class mirroring: both surfaces return the same session id, the taking-over run passes `delivery: { previousActive: "mirror" }`, and the mirror target declares a descriptor `deliver`. Explicit `delivery.deliverers[connectorId]` wins over descriptor `deliver`. Mirror delivery is successful-post-run text delivery, not live multi-surface streaming. For manual control use `attachSessionConnector`/`detachSessionConnector`/`setSessionConnectorDelivery` with `chatSdkEndpointId`/`webRichEndpointId` to build endpoint ids. Registry reads/writes are serialized only within one runtime process; multi-instance/serverless hosts need host-level locking or compare-and-swap around shared session files.
- Deploying to serverless: connector modules load via dynamic import, so set `serverExternalPackages` (little-harness, chat, adapters) and `outputFileTracingIncludes` per connector route in `next.config.ts`. Passing a statically imported descriptor object + `connectorId` + descriptor `tools` skips the dynamic connector import: this combination tolerates a missing `connectors/<id>/` folder (folder-tool discovery returns `{}` instead of throwing `Connector not found.`), so no connector files need to exist on disk — but `loadHarness` still reads the agent folder (`agent.ts`/tools/skills/instructions) from `agentDir`, so those files still need `outputFileTracingIncludes` unless you supply a custom `loadHarness`. On web-rich, pass `waitUntil` so `afterRun`/mirror delivery survive.
- Email: `emailConnector({ address, adapter, state, senders })` is a `chat-sdk` descriptor (Resend via `@resend/chat-sdk-adapter`; route receives the `email.received` webhook). `senders` is required (`{ allow: ["a@x.com", "@x.com"] | "anyone", requireDmarc? (default true), authServId? }`); while `requireDmarc` is on, `authServId` (the receiving server's `Authentication-Results` id) is required or `emailConnector` throws, and only that server's headers count (folded headers unfolded, each read on its own). A `From` that is not exactly one address, or that the adapter reads as a different address, is refused as `sender-not-allowed`. Unverified in this alpha: no real email has been received through Resend Inbound yet, and whether Resend adds `Authentication-Results` (and its authserv-id) is unconfirmed; find the id by logging a refused test email's `email.headerValues["authentication-results"]` from `onSkip`. The policy runs in an adapter wrapper **below** the Chat SDK, so refused mail (`automated`, `not-addressed`, `sender-not-allowed`, `dmarc-not-passed`, `other-sender` (Reply-All into a thread someone else started), `reply-limit`, `duplicate`, `rejected` via `accept`) never reaches history; `onSkip` observes it. Default `transform` strips quoted replies/signatures and saves the original to `/session/email/<id>.txt`; an email with no text gives the agent its subject. One session per email thread (`email:<sha16>`), replies go to the sender only with `Auto-Submitted: auto-replied`, an empty reply sends nothing, typing is a no-op. Needs durable state (thread map, history, dedupe, reply counts). Set `runtime: { bash: false }` on agents that read email (the connector warns otherwise). `simulateInbound` skips the email policy; test it with signed webhooks + stubbed `fetch` (demo `src/app/api/email/email-route.test.ts`).
- Test Chat SDK connectors offline: `loadChatSdkConnector({ ..., createChat: createTestChat() })`, then `connector.simulateInbound({ thread, message })` with `createTestThread`/`createTestMessage` from `@little-stack/harness/connectors/runtime`. `simulateInbound` runs the full pipeline and bypasses the enabled-trigger check.
- CLI: `little-harness test <agent> --connector <id>` loads a connector's toolset into the REPL; `little-harness connectors <agent>` lists discovered connectors and skipped candidates; `little-harness outcomes [session-id]` aggregates `outcome.reported` events. Inspection commands (`sessions`, `trace`, `files`, `artifacts`, `diff`, `doctor`, `outcomes`) are read-only; `test` runs the model; `start`, `dev` and `schedules run` run it too.
- For custom web tool rendering, import types from individual tool modules and use `ToolOutputPart<"tool-name", typeof import("../tools/name").default>`.
- When bash and JavaScript are enabled, configured tools are also exposed inside `js-exec` through the Runtime Tool Bridge as `tools.<name>(args)`. Use this for batched or programmatically assembled tool calls; events use `caller: "runtime"`.
- Disable runtime bridge exposure with `runtime: { toolBridge: false }`, or by disabling `javascript`/`bash`. It is not advertised when per-call `activeTools` or `prepareStep` hides `bash`.
- Memory: each memory is a Persistent Dir of plain files; each layer in `memory: [...]` needs its own `harnessDir`, not inside another (throws). Every turn the prompt gets a `# Memory` section: per mount its path, `description`, whether this turn may change it, `instructions`, and complete pinned bodies before the list (`pinned: true`, defaults of eight files and 4,000 UTF-8 bytes per folder, local overflow goes to the top of the list with `memory_pins_truncated`). Ordinary files get one line each (frontmatter `description`, else the start of the text, 600 characters; hidden files skipped; bounded by `maxIndexBytes`, with a `policy_warning` `reason: "memory_index_truncated"` when files don't fit). `canWrite({ extraBody })` is a generic `PersistentDir` option: false mounts the dir read-only for the turn (sandbox and `session.files` refuse writes), skips `store`, and the note says read-only. `backend: { load, store? }` replaces `sourceDir` (exactly one). A load can return `{ files, index }` with relative paths in note order. Remaining files follow in path order. `store` gets plain file changes (`created`, `updated`, `deleted` = forgotten). The built-in `memory` skill (`src/memory/skill.ts`) is added when any memory has `skill` not `false` and no skill named `memory` exists. Every memory turn adds `search_files({ query, path?, limit? })` for ranked search over its mounted folders, including read-only memory. Use it for memories outside the note and before saving a duplicate. With `runtime.bash === false` the turn also adds `load_skill` (any skills) and `list_files`/`read_file`/`write_file`/`delete_file` scoped to memory folders; a user tool with those names throws in `createHarness`. Only agent turns see memory; workflow steps do not.
- A backend’s `savePolicy: { waits, pinsWait }` guides the reply for a writable memory. Describe changes awaiting approval as suggestions and pending pins as requests. The backend enforces review. Treat an unclear audience as narrower. Copy a fact to more people or roles only when the person asks and has permission to share it with them.
- `streamHarness` returns a UI message stream that can be consumed once; await `finished` for trace, artifacts, persistence, and warnings. AI SDK error chunks fail the turn: `text`, `output`, and `finished` reject, partial text may have streamed, and after-turn Persistent Dir commits are skipped.
- Directory skills must have `SKILL.md` frontmatter with `name` and `description`.
- Dynamic workflows (`dynamicWorkflows`) are opt-in and injected via `dynamicWorkflows()` from `@little-stack/workflow` — a bare `true` cannot work because `@little-stack/harness` cannot import the lowering factory (circular dep). `createHarness` throws a clear error on a malformed value.
- Core invariant: a one-shot plan can never reference a capability outside the agent's own configured snapshot (tools, MCP, bash). Out-of-snapshot references fail at submit with `capability_not_allowed`; recall re-validates against the *current* snapshot. **The agent decides a plan's tools by authoring the steps** — that is the access decision, not per-call `activeTools` (a routing concern that does not restrict plans). For a developer-controlled ceiling use `dynamicWorkflows({ exclude })` or a narrower harness.
- v1 plans support only `tool.call` and `ai.generate` steps; `code.run`/`parallel`/`decision` are rejected at submit. `output.from` must name the plan's terminal step. Plans are frozen (canonical hash) and replay-proof, run **inline**, and are never added to the workflow library. `maxSteps` defaults to 8. The developer can opt into a wall-clock cap with `maxRuntimeMs`.
- A plan's `ai.generate` step is one model call with no tools or bash: the default workflow harness offers it none, even when the agent's snapshot has bash, so a plan reaches tools only through `tool.call` steps. Skills are not a plan capability in v1.
- On `virtualHost`, app workflow runs and `once()` records also use `dataFs` under `<dataRoot>/sessions/<pathKey>/workflows` and `once`; running/unrecorded once state is keyed by the filesystem object and record path. Unsaved records may be lost in a mid-turn restart and calls may run again; durability is inherited, with no process-crash exactly-once promise.
- Authored plans persist to `/persistent/dynamic-plans` (a registered persistentDir) and recall across harness instances sharing the host `dataDir` — same scoping as `memory`; isolate multi-user recall with per-user `dataDir`s. `search_authored_plans` returns the stored `outputSchema` so a plan is re-submittable verbatim.

## Common Mistakes

- Do not omit `host: localHost(...)` in local code.
- Do not use Little Harness directly for ordinary Little Workflow authoring; use `@little-stack/workflow`.
- Do not pass `dynamicWorkflows: true`; pass `dynamicWorkflows()` from `@little-stack/workflow`. Do not rely on `activeTools` to restrict what a one-shot plan may use, and do not document skills as a dynamic-plan capability (v1 supports tools/MCP/bash only).
- Do not implement Agent Groups as ordinary async tool tasks, let the model request raw capabilities, expose
  child transcripts, or treat a generic launcher exception as proof of rejection. Do not accept unversioned
  or stale observation snapshots, bare verification booleans, reused external group refs, or conflicting
  same-revision join reductions. Do not enable only part of the page trio, trust caller sequences or forgeable
  cursors, re-run join/cancel while continuing pages, or reconstruct all members during a steady-state page.
- Do not update package docs without checking whether `apps/little-workflow-doc/content/docs/harness/v0.1.0-alpha/` needs the same change.
- Do not pass a raw `defineWorkflow(...)` result to `createHarness({ workflows })`; wrap it with `asHarnessWorkflow`. Do not claim the workflow tool returns the typed output.
- Do not call just-bash (Tier-0) a security boundary or recommend `"in-process"` for model-authored code; do not say `localHost()` defaults to in-process.
- Do not show `createHarness({ stopWhen })`; `stopWhen` is a per-call option.
- Include `ai@^7` and a Node 22+ note in SDK install instructions. Use the matching package version for release-specific installs and `@alpha` when fetching the current CLI. Install the LittleDB client with `pnpm add @little-stack/littledb@0.2.0-alpha.6`. It needs a LittleDB account.
- `trace.content.previewBytes` is a legacy option name bounding UTF-16 code units (default 512), with a dangling high surrogate dropped at the boundary. It is not a UTF-8 storage quota or a full-content guarantee; file/artifact caps and byte/hash metadata remain true bytes.
- The LittleDB client queues running spans for standalone turns and model and tool steps. Captured step input travels on the running update, with terminal results sent when the step ends. Refused model tool calls remain single error spans.
- A host's `FileWriter.limits.maxFileBytes` describes an existing ceiling. Over-limit optional trace copies are marked `captured:false`/`storage_limit` without writing an artifact; do not raise a required storage limit or treat that reference's preview as complete content.
- Do not tell the model to read author-source `./skills/...` paths inside the harness. Prompt-visible bodies are under `.agents/skills/<name>/SKILL.md`.
- Do not use GitHub/GitLab shorthand skill sources. `skill(...)` accepts local paths, local markdown files, inline files, or explicit Git URLs.
- Do not register user tools named `bash`, `constructor`, `prototype`, or `__proto__`.
- Do not give two memory layers the default `/persistent/memory`; name each `harnessDir`. Do not put folder paths or who-may-write rules in a custom `memory` skill; the per-turn note carries them. Do not take the role `canWrite` checks from what the user typed; set `extraBody` from your own sign-in. Do not fall back to `"unknown"` in a per-user `sourceDir` function; validate the id and throw when it is missing (Local Host rejects a function result that is absolute, has `..`, or leaves `dataDir`).
- Do not import or configure MCP clients directly for declarative Harness MCP; only use `@ai-sdk/mcp` when documenting a manual client-lifetime path.
- Do not assume an undefined `type` fails. It runs and returns an `undefined_input_type` warning.
- Do not rely on trace files for secrets unless redaction settings cover the sensitive paths/metadata.

## Agent triggers

- Developer trigger definitions live at `triggers/<id>.ts`. Default-export `defineTrigger({ when: every("1m"), check: script("checks/check.ts"), then: { prompt: "Review the result." } })`. The other sources are `cron`, `at` and `on`. Local `dev` and `start` run timed triggers through the built-in local host.
- To send a local `on()` event, set `LITTLE_HARNESS_TOKEN`, start `dev` or `start` with `--trigger-events`, and use `little-harness emit <name> <json>`. Add `--session <id>` to reach developer triggers and agent-authored triggers for an existing local session. Use the server's `--port` if it differs from 3000.
- On a live host with event publishing enabled, `harnessToolContext(options).emit` sends an event as the run's owner. Developer workflow tool steps under `asHarnessWorkflow` can import `emit` from `@little-stack/workflow`. Both inherit the run's trigger causes.
- A TypeScript check default-exports a `TriggerCheck`. It gets JSON arguments and state, optional event data, and explicitly marked read tools through a per-invocation bridge. Mark side-effect-free tools with `withEffect(tool, "read")`. Saved `<script>.cases.json` recordings run without tools or a model. Use `little-harness triggers <name>` and `little-harness triggers test <name> <id or script> [--session <id>]`.
- `createHarness({ triggers: true })` offers `set_trigger`, `test_trigger`, `list_triggers` and `remove_trigger` only when the prepared turn has a session-bound store. Set and remove are writes. Experiments, shadows and test replays use saved or host-recorded cases. Ordinary live resumes keep their policy. In a live trial with a custom tool gate, the prepared host sets `triggerMode: "live"` before the gate can admit a trigger write. Set with a file path under the session's persistent folder or `agent:<path>` for a shipped script. The first timed check records state without waking a turn. Pinned files require Linux with procfs or macOS 11 or later. Checks run in QuickJS. Python awaits the machine runner. Use `little-harness triggers approve|decline <name> <id> --session <session-id>` for a pending local request.

## Identified caller delivery

For dedicated API-owned sessions, use caller-mode scoped dispatch paths (`messages`, `resume`,
`stop`, `turn`, `staged/:messageId` under `/sessions/:s/dispatches/:d/`). Never fall back on404 to
legacy Stop/staging. Opt-in pins session mode; legacy-only sessions cannot convert. Reject-busy
requires exact prior-target cancellation before another logical dispatch. Keep immutable caller
resume/message IDs, readable durable replay logs, concrete model handles and fail-closed provider
and tool invocation hooks. `model.called` is pre-provider: staged input stays claimed/unknown
until durable response proof; never infer unread. End updates must compare the concrete run ID.
Reference: `packages/little-harness/docs/contracts/dispatch-delivery.md`.

## Immutable snapshots (private source draft)

Use `createHarnessSnapshotRegistry` with actual installed tools/canonical validators,
fixed hook handlers, owner rules/ceilings and code digests. `executionRegistry` installs
it on `createHarness`; `executionSnapshot` selects immutable per-turn JSON data.
Read `packages/little-harness/docs/execution-snapshots.md` before using it. The current
qualified route requires a concrete model, inline files and `bash:false`. A managed
owner registry can also install individually pinned read-only MCP operations over its
gateway, read-only attached memory, and `humanInput:{tool:false}` for named installed
tools. Use `registry.capabilityPins` and a current authorizer. Keep generic MCP,
writable memory, model-facing human input and implicit task controls refused.
Continuations check their original live authority and authorized memory revisions.
With `triggers: true` and a prepared session store, format 1, 2 and 3 model turns
also offer the four host trigger tools. Reviewer code cannot call them through
`io.callTool`. Set `triggerMode: "test"` on shadow hosts to refuse trigger writes.
Format 2 code tools use `admitCode`, `codeSnapshot`, a host-installed
`CodeToolInstallation` and a qualified `CodeRunner`. Use `registry.capabilityPins`
when the registry installs managed capabilities. `calls` narrows the live host
grant, including enabled MCP and memory reads, and `hides` removes optional raw
tools from the model catalog. Named installed tools can `ask` on direct model
calls. Check current installation and operation authority on each invocation.
Saved pins carry identity. Grants come from the host. Do not add ad hoc call-level loop
or tool overrides: use admitted tool choices and registered bounded hook profiles.

For format 3 host integration, use the invocation store and the installed
authority's settlement lookup described in
`packages/little-harness/docs/execution-snapshots.md`. Reopen with the same
invocation identity and pre-module inputs. A pending child requires a matching
terminal receipt before the parent can continue. For reviewer code, `Date.now()`,
`new Date()` and `Date()` read a frozen invocation clock. Use it for timestamps.
An elapsed-time polling loop will exhaust the guest's CPU or wall budget.

For format 2 read-only code hooks, see
`packages/little-harness/docs/reviewer-code-hooks.md`. Bind
`createHarnessCodeHooks` to the owner registry and use a qualified `CodeRunner`.
`afterToolResult` gets a projected tool result. `beforeReply` selects a declared
output or owner-approved chat. Read `declaredOutput` on completed generate or
stream results and handle `data-declared-output` for a stream presentation.

- Soft completion while still calling tools returns `stopReason: "step-limit"` for the harness step cap or `"stop-condition"` for a caller `stopWhen` (generate and stream); natural completion omits it, hard `turnLimits` still interrupt.
- Trace `previewTruncated` concerns only the preview string; `truncated` concerns full-content spill (check `unavailableReason` for unavailable storage). Older refs may omit the new flag.
- Synthetic `/dev/zero` and `/dev/urandom` return finite 64 KiB buffers per read, not host-device or infinite-stream access.
- Tool budgets: `workflowBudgets.maxToolCallsPerTurn` (100) counts attempts across a turn, including failed/custom/bash/bridge calls; completed replays do not count. `maxConcurrentToolCalls` (10) gates execution chains per turn on every host; nested bridge children share the parent slot and serialize siblings. `toolDeadlineMs` bounds queue wait plus execution, propagates abort and discards late results, but cannot stop arbitrary JavaScript or undo side effects. Non-cooperative executions retain slots until settled. Workflow-run concurrency/queue knobs remain workflow-only. Removed unused fields: `maxAutonomousTurns`, `workflowDeadlineMs`, `maxDynamicWorkflowTokens`, `maxDynamicWorkflowOutputBytes`.
- Tier-0 qualification uses just-bash 3.6.0 with the `^3.0.3` package range unchanged. Classification unions collector names with literal AST command names (including quotes/escapes), and inspects process-substitution inner commands. The virtual shell has an in-memory `/tmp` that lasts one turn (16 MiB in total, never an artifact or a file event); `mktemp` and `mktemp -d` with no destination run there, while an explicit or dynamic destination or a `TMPDIR` assignment escalates. A real-shell tier has its own `/tmp`. Do not infer complete POSIX support.

## Trace spill storage

Built-in hosts keep large trace content/diffs in host-owned `trace-content/`, outside
bash mounts and artifacts. Resolve logical `/.little-harness/trace/...` refs using
`session.traceContent?.read(contentRef)`, not `session.files.read`. The reader also
supports legacy `/artifacts/trace/...`; existing artifacts remain listed. Default
model-readable tool spools are `/session/.tool-results` (custom outputDir supported)
and their file events carry no stored diff. Consume trace events for trace spill refs,
not source=trace file/artifact events. The writable store is held in an internal registry,
never on `FileWriter`; no public attach API is exported (a first-party host with its own
`FileWriter` attaches one through `@little-stack/harness/internals`). Custom hosts may omit the
session reader (optional read returns undefined); unregistered custom FileWriters
retain legacy artifact-backed spill behavior. Storage-limited diffs retain their preview.

## Experimental context policy

The SDK enables context compression with a policy object. Use `compressAt` (default
`"90%"` of a known model window), `keepRecentTokens`, `summaries` (default on), and
`maxSummaryCostUsdPerChat`. Set `prepareAt` to a lower token count or percentage, or
`false` to disable early preparation. The default is eight ninths of the compression
point in tokens. A prepared summary can finish during a turn or via `prepareContext`
between turns. Between-turn callers supply a reload of canonical messages and their
store generation from the same read. The
harness checks tokens before each model call and preserves the current request and
latest tool round. It can trim, summarize, drop older rounds, or clip oversized text.
Provider overflow can trigger a single retry before the failing step emits output.

Use `summaryModel` to select an admitted model through the host, or pass a concrete
`contextSummaryModel` for local Harness. The turn model is the fallback. Put up to 4,000
characters of extra guidance in `summaryInstructions`. Summary output is bounded by
model limits, window space, and source length. Supported providers receive reasoning
`none` for summaries. The stream has a five-minute inactivity
limit. See `packages/little-harness/docs/context-policy.md` for host admission,
transactional checkpoint writes, calibration and learned limits.

`trace.redaction.values: string[]` masks known secret strings as `[redacted]` in trace previews,
spilled content and event metadata. Values are literal and non-empty; harness and turn lists merge;
`bytes`/`sha256` describe the masked text and the capture carries `redactionReason: "value"`. It
masks the trace only: model input, tool results and files keep the original value.

Scaffolds include a local `skills/answer-clearly/SKILL.md`. For existing non-Next projects use `npm create @little-stack@alpha -- --here --template existing-node`; `--littledb` leaves deployed model selection to LittleDB while local verification remains keyless. These additions shipped in alpha.4.
