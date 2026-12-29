# Little Stack

**Agents that get better from the conversations they have.**

> ⚠️ **Alpha.** The `0.x` alpha releases are an early phase: the LWIR wire format,
> public APIs, and persistence formats may change between releases. Not yet
> recommended for production. See the [changelog](./CHANGELOG.md) for release notes.

Little Stack is a set of TypeScript packages for building AI agents, and a service that
helps those agents get better after you ship them.

| | What it is | Use it to |
|---|---|---|
| **Little Harness** | An open-source agent runtime | Build an agent that chats, uses tools and works with files |
| **Little Workflow** | An open-source workflow library | Run a long job as saved steps, so it can stop, resume and be replayed |
| **LittleDB** | A service with a web app (needs an account) | See what your agents did, score it, test a better version and put it live |

Each one works without the others. Harness and Workflow run on your machine or your server
with no account. LittleDB also works with agents built on the AI SDK or another framework.

**Start here**

- [Create a project](https://little-stack.dev/docs/get-started/setup) with an agent that already runs.
- [Build an agent](https://little-stack.dev/docs/harness) with Little Harness.
- [Connect an agent you already have](https://little-stack.dev/docs/littledb/connect-existing-agent) to LittleDB.
- [How the parts fit together](https://little-stack.dev/docs/how-they-fit).

The LittleDB server is not open source. Its client, which your app uses to talk to it, is in
this repository.

## Packages

| Package | Description |
|---|---|
| [`@little-stack/harness`](./packages/little-harness) | Build and run agents: sessions, tools, skills, files, sandboxes and chat connectors. |
| [`@little-stack/workflow`](./packages/little-workflow) | Define, run, resume and replay workflows. Includes the `little` command. |
| [`@little-stack/littledb`](./packages/littledb-client) | The LittleDB client and the `littledb` command. Needs a LittleDB account. |
| [`@little-stack/create`](./packages/create) | The project generator behind `npm create @little-stack@alpha`. |

You need **Node.js 22 or newer** and **AI SDK 7** (`ai` is a peer dependency):

```sh
pnpm add @little-stack/harness@alpha ai@^7 zod @ai-sdk/anthropic    # agents
pnpm add @little-stack/workflow@alpha ai@^7 zod @ai-sdk/anthropic   # workflows
```

Create a project with an agent and a durable example workflow:

```sh
npm create @little-stack@alpha my-app -- --template node --workflow --yes --install --allow-native-build --verify
```

Little Workflow's Local World event store uses `better-sqlite3`. pnpm 10 skips
dependency build scripts unless they are allowed, so approve that native build at
your app root when installing manually:

```yaml
# pnpm-workspace.yaml
onlyBuiltDependencies:
  - better-sqlite3
```

## Why Little Workflow

Most workflow libraries need a person to write every step. With Little Workflow, you can give a
goal, some tools and a budget, and a model plans the steps. You can also write the steps yourself.

- **It resumes after a crash.** Each finished step is saved, so a restarted run does not repeat it.
- **It runs steps in parallel, within limits you set.** A strong model can plan once while cheaper
  models do the work.
- **You can replay any run.** Every run is a list of saved events that you can read and play back.
- **It uses the [AI SDK](https://ai-sdk.dev).** Bring a `LanguageModel` from any provider.

## Demos

Examples you can run are in [`demos/`](./demos/README.md). A few of them:

| Demo | What it shows | Needs an API key? |
|---|---|---|
| [`kill-resume`](./demos/kill-resume) | Kill-and-resume durability across a mid-run `SIGKILL`. | No |
| [`remote-resume`](./demos/remote-resume) | Sandboxed bash in a child process and a remote session log; a killed harness resumes in a fresh process. | No |
| [`real-planner`](./demos/real-planner) | An agent designs a bounded parallel workflow from a goal. | Live: yes; stub: no |
| [`support-command-center`](./demos/support-command-center) | One agent over CLI chat, a web UI, and Chat SDK connectors. | Yes (`DEEPSEEK_API_KEY`) |
| [`kb-chatbot`](./demos/kb-chatbot) | A knowledge-base chatbot with attachments, citations, and outcome capture. | Yes (`DEEPSEEK_API_KEY`) |

See [`demos/README.md`](./demos/README.md) for the full list and what each one needs.

```sh
pnpm install
pnpm --filter @little-stack/harness build && pnpm --filter @little-stack/workflow build
pnpm --filter kill-resume demo   # keyless durability proof
```

## Repository layout

```
packages/little-harness     # the agent runtime primitives
packages/little-workflow    # the workflow SDK + `little` CLI
packages/littledb-client    # the LittleDB client (LittleDB account required)
packages/create             # the project generator
demos/                      # runnable demos
apps/                       # documentation sites
skills/                     # authored agent skills for the packages
```

## Development

Requires Node.js `>=22` and `pnpm@10`.

```sh
pnpm install
pnpm verify     # build + lint + typecheck + test across the monorepo
```

Individual steps: `pnpm build`, `pnpm lint`, `pnpm typecheck`, `pnpm test`.

## Contributing

Contributions are welcome; see [`CONTRIBUTING.md`](./CONTRIBUTING.md). By
participating you agree to the [Code of Conduct](./CODE_OF_CONDUCT.md). To report a
security issue, see [`SECURITY.md`](./SECURITY.md).

## License

Licensed under the [Apache License 2.0](./LICENSE).
