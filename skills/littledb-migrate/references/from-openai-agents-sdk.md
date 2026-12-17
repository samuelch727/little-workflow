# From OpenAI Agents SDK for TypeScript

The SDK repository's `migration-fixtures/openai-agents-sdk/support.ts`
uses an `Agent`, a `Runner`, `tool()`, and `ScriptedModel`. It sends
`result.history` into the next run and disables tracing. It pins
`@openai/agents` 0.23.1.

| Agents SDK | LittleDB or Little Harness |
| --- | --- |
| `Agent` and `Runner.run` | Keep the runner for connect. For move, port the instructions, model selection, and tool loop to a Harness agent folder. |
| Function tools with parameter schemas | Port the schemas and execution logic to Harness tools. Mark `issue_refund` with `withEffect(tool, "write")`. |
| `result.history` or session backend | Map conversation IDs and history in the app. Keep the current backend until resume and isolation are proven. |
| Tracing spans and run IDs | Map correlation IDs to LittleDB traces and spans at the app boundary. Keep provider tracing disabled during local tests. |

Handoff routing, guardrail tripwires, approval interruptions and resume
state, hosted tools, and Realtime sessions have no general direct
conversion. Keep those features on the old runtime or specify replacement
semantics with the developer. Test what must be checked before a write,
including who approves, which state survives across turns, and how a
denial reaches the caller.

Source docs: [Testing](https://openai.github.io/openai-agents-js/guides/testing/),
[Tools](https://openai.github.io/openai-agents-js/guides/tools/), and
[Tracing](https://openai.github.io/openai-agents-js/guides/tracing/).
