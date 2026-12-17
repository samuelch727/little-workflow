# From Vercel AI SDK

The SDK repository's `migration-fixtures/vercel-ai-sdk/support.ts` uses
`generateText`, two AI SDK tools, and `MockLanguageModelV4`. It passes
conversation history from one turn to the next. The source fixture pins
`ai` 7.1.3. Check the project's own pinned version before reusing a tool
or adopting a different model interface.

| AI SDK | LittleDB or Little Harness |
| --- | --- |
| `generateText`, `streamText`, `ToolLoopAgent` | Keep the loop for connect. For move, use a Harness agent folder and the matching generate or stream entry point. |
| `instructions` and per-call messages | Put static instructions in `instructions.md`. Preserve per-turn context and the caller's history contract. |
| `tool({ inputSchema, execute })` | Use a Harness tool module where compatible. Mark `issue_refund` with `withEffect(tool, "write")`. |
| `stopWhen`, `prepareStep`, middleware | Map each policy at the relevant call boundary. Exercise termination and routing with the mock. |
| AI SDK telemetry | Add LittleDB trace hooks for connect, or use Harness tracing for a Harness agent. |

Provider-specific settings, AI SDK UI stream parts, custom middleware,
and app session storage have no automatic conversion. Keep the existing
caller interface until streaming, tool-call IDs, errors, and turn history
are verified. A provider model name alone rarely captures the full
configuration. Preserve the distinction between a fake model test and
developer-run preview evidence.

Source docs: [Testing](https://ai-sdk.dev/docs/ai-sdk-core/testing) and
[Tool Calling](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling).
