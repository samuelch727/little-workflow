# Connect a Vercel AI SDK agent to LittleDB

Use Node 24.2 or later. This recipe pins Vercel AI SDK `ai@7.1.3`, `zod@4.6.7`,
and `@little-stack/littledb@0.2.0-alpha.33`. It runs a support desk with a
scripted model and fictional orders.

```sh
npm install --ignore-scripts --no-audit --no-fund
npm start
npm test
```

`npm start` prints a reply about order T-100 and its trace ID. The tests use
an in-memory LittleDB and [ten fictional cases](./cases/support-cases.jsonl).
They also check that a refund needs confirmation and cannot happen twice.

| Step | Where | What to bring to your app |
| --- | --- | --- |
| 1. Resolve | [agent.ts, line 24](./agent.ts#L24) | Give `db.aiSDK` your slug, bootstrap and schema. Call `turn({ sessionId })` once per reply. |
| 2. Trace | [agent.ts, line 50](./agent.ts#L50) | Use the resolved instructions and pass `telemetry` to your own `generateText` call. Keep your tools, stop conditions, retries and cancellation. |
| 3. Feedback | [agent.ts, line 65](./agent.ts#L65) | Save `traceId` with the reply. Check access on your server before sending a thumb. |
| 4. Evaluate | [worker.ts, line 8](./worker.ts#L8) | `evalWorker` gives your own code the case's messages and runs the version under test. Every case gets a fresh in-memory order store. |

On AI SDK 7, `streamText` and `ToolLoopAgent` take the same telemetry.
Only pass it to calls that belong to this reply. A tool's nested calls
appear under the local tool. The last top-level call with text supplies
the reply. Provider-hosted tools have no local execution span.

On AI SDK 6, use `system: turn.content.system` and
`experimental_telemetry: turn.experimental_telemetry`. Call
`turn.fail(error)` before rethrowing a failed call. Version 6 has no call
IDs, so use this telemetry sequentially and never forward it inside a tool.

On both versions, pass `onError: ({ error }) => turn.fail(error)` to
`streamText`. An error in the middle of a stream reaches only that callback.

The root span holds the last user message and reply. The first model span
holds the earlier chat. The client sends content by default. For real apps,
keep content off until the user opts in. This recipe reads
`LITTLEDB_CAPTURE_CONTENT=false` in [littledb.ts](./littledb.ts). Set
`captureContent: false` on the client or agent to keep names, timing and
usage only. The app's other integrations then leave content out of this
call too. Use opaque IDs and the client's `redact` hook for masking.
Keep secrets out of messages, tool values, errors and tags.

Keep `LITTLEDB_URL` and `LITTLEDB_API_KEY` on the server. App traces use
the resolved environment, and worker traces use the assigned experiment
and trace ID. `npm run worker` explicitly checks for work once. Only run
cases with isolated tools that cannot change anything outside the test.
