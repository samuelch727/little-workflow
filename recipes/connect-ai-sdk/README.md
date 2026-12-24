# Connect a Vercel AI SDK agent to LittleDB

Use Node 24.2 or later. This recipe pins Vercel AI SDK `ai@7.1.3`, `zod@4.6.7`,
and `@little-stack/littledb@0.2.0-alpha.16`.

```sh
npm install --ignore-scripts --no-audit --no-fund
npm start
npm test
```

`npm start` looks up a fictional order and prints the reply and trace ID.
`npm run worker` checks once for a case. Leave `LITTLEDB_URL` unset for the
keyless path. The fake model uses `MockLanguageModelV4` in the native `generateText()` tool loop.

| Step | Where | What to bring to your app |
| --- | --- | --- |
| 1. Resolve | [agent.ts, line 24](./agent.ts#L24) | Use your existing instructions and model name as the bootstrap. Keep a stable session ID for the conversation. |
| 2. Trace | [agent.ts, line 53](./agent.ts#L53) | Observe the framework's model and tool lifecycle. Send the resolve slug and version ID with the spans. |
| 3. Feedback | [agent.ts, line 133](./agent.ts#L133) | Save the turn's trace ID with the reply. Send the user's thumb from your server after checking access. |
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

Model start and end callbacks cover the local model invocation. `onToolExecutionEnd` covers local `execute()` calls. The model callbacks reuse a generation ID across steps, so the adapter assigns a distinct span ID per call. Provider-hosted tools fall outside the local execution hook. [AI SDK callbacks](https://ai-sdk.dev/docs/reference/ai-sdk-core/generate-text)

Tests queue [ten fictional cases](./cases/support-cases.jsonl) in
`testLittleDB()`. Each run owns a fresh order store. The fixture passes
versioned instructions to the framework and returns deterministic replies.
