# Little Workflow

A TypeScript library for jobs that take many steps. You say what goes in, what must come out and
which tools the job may use. A model plans the steps, or you write them yourself. Each finished
step is saved on disk, so a run can stop, resume and be replayed.

- **New project:** run `npm create @little-stack@alpha my-app -- --workflow`. See the [Create guide](https://little-stack.dev/docs/get-started/setup).
- **Docs:** [little-stack.dev/docs/workflow](https://little-stack.dev/docs/workflow).
- **See and improve your runs:** connect the workflow to [LittleDB](https://little-stack.dev/docs/littledb/workflow), which needs an account. Workflow runs without it.

> **Alpha.** Public APIs and the saved formats can change between releases. See the [release status](https://little-stack.dev/docs/releases).

## Install

```sh
pnpm add @little-stack/workflow@alpha ai@^7 zod @ai-sdk/anthropic   # or any AI SDK 7 provider
```

- **Node.js 22 or later.**
- **AI SDK 7.** `ai` is a peer dependency (`^7.0.0`), so install it alongside the package.
- **pnpm 10** skips dependency build scripts unless allowed. The Local World event store needs `better-sqlite3`'s native build, so add this to your app's `package.json`:

  ```json
  { "pnpm": { "onlyBuiltDependencies": ["better-sqlite3"] } }
  ```

**Using a coding agent?** The package ships the skill for this exact version at `node_modules/@little-stack/workflow/skills/little-workflow/SKILL.md`. Point the agent at that file so its guidance matches the version you installed.

## Example

```ts
import { anthropic } from "@ai-sdk/anthropic";
import { tool } from "ai";
import { z } from "zod";
import { defineWorkflow, runWorkflow } from "@little-stack/workflow";

const summarizeTicket = defineWorkflow({
  id: "support.summarize-ticket",
  description: "Summarize a support ticket and classify its severity.",
  input: z.object({ accountId: z.string(), transcript: z.string() }),
  output: z.object({
    summary: z.string(),
    severity: z.enum(["low", "medium", "high"]),
  }),
  model: anthropic("claude-sonnet-4-6"),
  tools: {
    lookupCustomer: tool({
      description: "Look up a customer's plan by account id.",
      inputSchema: z.object({ accountId: z.string() }),
      execute: async ({ accountId }) => ({ accountId, plan: "enterprise" }),
    }),
  },
});

const result = await runWorkflow(summarizeTicket, {
  accountId: "acct_42",
  transcript: "Billing exports fail intermittently since Tuesday...",
});

result.output;        // { summary, severity }, typed from the output schema
result.usage.costUsd; // real USD from the bundled model registry, or null if unpriced
result.runId;         // inspect with `little events <runId>` or `little report <runId> --table`
```

`runWorkflow(workflow, input, options?)` is the one way to run a workflow; `summarizeTicket.run(input, options?)` is the same call. Runs are stored in `.little-workflow/` by default; pass `{ world: localWorld({ dataDir }) }` to choose another directory. Calling `runWorkflow` again with the same `runId` replays the recorded result without calling models or tools again. A failed run throws an error that `isRunFailedError(err)` recognizes.

To skip the planner, give the workflow a fixed `plan` instead of a model:

```ts
const echo = defineWorkflow({
  id: "echo",
  input: z.object({ value: z.string() }),
  tools: {
    echo: tool({
      inputSchema: z.object({ value: z.string() }),
      execute: async ({ value }) => ({ echoed: value }),
    }),
  },
  plan: {
    steps: [
      {
        id: "echo",
        uses: "tool.call",
        with: { tool: "echo", args: { value: "{{ input.value }}" } },
        output: { mode: "json", schema: true },
      },
    ],
  },
});

await runWorkflow(echo, { value: "hi" }); // output: { echoed: "hi" }, no model call
```

To give workflows to an agent as typed tools, adapt them with `asHarnessWorkflow` and pass them to `createHarness({ workflows })` from [`@little-stack/harness`](https://github.com/samuelch727/little-workflow/tree/main/packages/little-harness).

## Docs

- Docs ship in the package under [`docs/`](./docs/README.md) (`node_modules/@little-stack/workflow/docs`).
- [Quickstart](./docs/getting-started/quickstart.mdx), [Compose With Little Harness](./docs/authoring/compose-with-harness.mdx), [API reference](./docs/reference/api-reference.mdx), [CLI](./docs/reference/cli.mdx), [Changelog](./docs/reference/changelog.mdx)
- Runnable demos: [`demos/`](https://github.com/samuelch727/little-workflow/tree/main/demos)
- Source and issues: [github.com/samuelch727/little-workflow](https://github.com/samuelch727/little-workflow)

## Entry Points

| Import | For |
|---|---|
| `@little-stack/workflow` | Defining, running and replaying workflows, and handing them to Little Harness: `defineWorkflow`, `runWorkflow`, `localWorld`, `asHarnessWorkflow`, `loadWorkflow`, `isRunFailedError`, and their types. |
| `@little-stack/workflow/lwir` | Validating and versioning LWIR plan documents: `validateLwir`, `assertValidLwir`, `registerWorkflowVersion`. |
| `@little-stack/workflow/eval` | Eval sets: validate, content-address and store eval items in a World. |
| `@little-stack/workflow/internals` | Unstable building blocks for the CLI, Little Harness, LittleDB and tests (the lower-level `createLittleWorkflow`, the runtime, world storage functions, pricing). No semver guarantees. |

## Storage Note

A World stores a run's events and artifacts: `world.appendEvent`, `world.listEvents`, `world.writeArtifact`, `world.readArtifact`. The local alpha implementation from `localWorld()` stores events in `<dataDir>/events/events.db` using SQLite WAL mode. `little events <runId>` prints newline-delimited JSON for inspection, but raw event files are not part of the storage contract.

## License

Licensed under the [Apache License 2.0](./LICENSE).
