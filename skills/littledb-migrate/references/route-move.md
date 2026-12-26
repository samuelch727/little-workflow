# Move the loop and tools

## Packages and guides

Ask the person before you install anything. Use the release this skill names
(`metadata.version` in `SKILL.md`) for both Little packages:

```sh
npm install @little-stack/harness@<version> @little-stack/littledb@<version> ai@^7 zod
npm install -D tsx typescript @types/node
```

A project without `package.json`, such as a Python one, needs `npm init -y`
first and `"type": "module"` in the new `package.json`. After the install,
read the Harness skill at
`node_modules/@little-stack/harness/skills/little-harness/SKILL.md` for folder
structure and local execution, and the LittleDB skill's
`node_modules/@little-stack/littledb/skills/littledb/references/managed-agents.md`
for the hosted contract. Follow this migration skill's execution and
deployment boundaries when you consult either one. The installed
`node_modules/.bin/littledb` (`npx littledb`) is then the project's command.

## The agent folder

Create the new agent beside the old one, and keep the old entry point for its
callers.

```text
agents/support/
  agent.ts          default export: createHarness({ host: localHost() })
  instructions.md   the old composed system prompt
  tools/<name>.ts   one AI SDK tool() per file, default export
scripts/little-smoke.mts
tsconfig.json       (or tsconfig.little.json)
```

`agent.ts` names no model: the hosted runtime supplies the project's model.
Port the tool names, input schemas and the caller's message and session
contract. Mark every tool that can change something, even indirectly, with
`withEffect(tool, "write")`, and only read-only tools with `"read"`. A mark
leaves the tool executable, so write tools need a fake in the local test path.
Document any connector or state backend that stays with the original host.

Harness can offer the model tools the old agent did not have: a sandboxed
`bash`, and task tools when workflows or human input are set. If the old agent
had no shell, use `createHarness({ host: localHost(), runtime: { bash: false } })`.
Compare the offered tool list with the old agent's in the report.

Tool modules are shared by every chat in one process. State that the old tools
shared in memory can live in one module they both import for local tests.
Write in the plan that it is not durable on the hosted service.

## A scripted model for smoke and replay

Local smoke and parity replays give the loaded agent a scripted model, with no
key and no provider call:

```ts
import { loadHarness, localHost, streamHarness } from "@little-stack/harness";
import { MockLanguageModelV3 } from "ai/test";

const harness = await loadHarness("agents/support", { host: localHost({ dataDir }) });
harness.config.model = new MockLanguageModelV3({ doStream: async () => ({ stream }) });
const result = streamHarness({ harness, messages });
```

Script the stream from the old agent's recorded behaviour: a tool call, then a
text answer. `messages` are UI messages
(`{ id, role, parts: [{ type: "text", text }] }`). For a follow-up turn, pass
the whole conversation so far in `messages`: a local replay does not rebuild
history from a session ID. Start every parity case from the same state: a new
`dataDir`, and shared module state reset, so one case's writes don't reach the
next. Collect the tool calls from each streamed turn, in the scope that
`parity.jsonl` names (the full exchange or only the final turn).
`scripts/little-smoke.mts` runs one such turn and fails on a wrong answer. The `smoke` check runs it with the local `tsx`.

## Checks

From the project root, run the static checks for the new folder, and the
parity check at the root:

```sh
littledb migrate check agents/support --only folder,instructions,connectors
littledb migrate check --only parity
```

Only after the person explicitly trusts the checkout and understands the
filesystem and network permissions, run the two `--run-project` commands in
[checks.md](checks.md). Record a skipped build when trust is pending.

## Preview deploy

Deploy only when the person asks, and only to a preview branch they name.
Always pass `--branch`. Without it the deploy goes to the default branch,
which may be production.

```sh
littledb deploy agents/support --branch migrate --dry-run
littledb deploy agents/support --branch migrate -m "Migration preview"
littledb chat support --branch migrate
```

Send one parity input through `chat` and record the answer in the report.
Production deploys, secrets and traffic changes stay with the person.
