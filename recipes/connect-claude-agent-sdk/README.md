# Connect a Claude Agent SDK agent to LittleDB

Use Node 24.2 or later. This recipe pins Claude Agent SDK `@anthropic-ai/claude-agent-sdk@0.3.353`, `zod@4.6.7`,
and `@little-stack/littledb@0.2.0-alpha.11`.

```sh
npm install --ignore-scripts --no-audit --no-fund
npm start
npm test
```

`npm start` looks up a fictional order and prints the reply and trace ID.
`npm run worker` checks once for a case. Leave `LITTLEDB_URL` unset for the
keyless path. The keyless path replays [fictional SDK frames](./recorded-stream.ts) and drives the actual adapter's message loop and hooks. The SDK's in-process MCP tool definitions contain the synthetic order actions.

| Step | Where | What to bring to your app |
| --- | --- | --- |
| 1. Resolve | [agent.ts, line 36](./agent.ts#L36) | Use your existing instructions and model name as the bootstrap. Keep a stable session ID for the conversation. |
| 2. Trace | [agent.ts, line 63](./agent.ts#L63) | Observe the framework's model and tool lifecycle. Send the resolve slug and version ID with the spans. |
| 3. Feedback | [agent.ts, line 169](./agent.ts#L169) | Save the turn's trace ID with the reply. Send the user's thumb from your server after checking access. |
| 4. Evaluate | [worker.ts, line 14](./worker.ts#L14) | Reuse the turn on a pinned version, send its spans to the assigned trace ID, and return the output and a code score. |

The recipe leaves the app-turn environment unset, so LittleDB uses its
default. Worker traces use the experiment environment and assigned trace ID.
Direct ingest supports the worker's `exp_…` ID and experiment and case tags.

The SDK default captures fictional turn text, model messages and tool
payloads. Set `LITTLEDB_CAPTURE_CONTENT=false` in the environment or pass
`captureContent: false` on your client to keep trace structure and timing
without those fields. Use your app's own consent settings and the client's
`redact` option when adapting this recipe. Keep provider headers, credentials
and private data out of trace payloads. `littledb.ts` reads server-side
`LITTLEDB_URL` and `LITTLEDB_API_KEY` through `littleDBFromEnv()`.

Claude's tool hooks give arguments, results and timing. Assistant frames give visible text and the model ID. Model inputs are reconstructed from the conversation and observed tool results, and model timings are inferred from frame arrival. The adapter cannot see the complete provider request or exact model start time. A host with an existing SDK agent can pass `({ prompt, options }) => query({ prompt, options })` through the same adapter, with its own permissions. [Claude Agent SDK hooks](https://code.claude.com/docs/en/agent-sdk/hooks) · [TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript)

Tests queue [ten fictional cases](./cases/support-cases.jsonl) in
`testLittleDB()`. Each run owns a fresh order store. The fixture passes
versioned instructions to the framework and returns deterministic replies.
