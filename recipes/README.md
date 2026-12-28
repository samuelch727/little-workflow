# Connect an agent you already have

Keep your framework, host, tools and state. Each TypeScript recipe uses the
same fictional support desk and ten cases, with four additions you can copy
into an existing app.

1. Resolve the instructions and model name before a turn. Supply the
   configuration already in your app as the bootstrap and fallback.
2. Observe your framework's model calls and tool executions. Use the resolve
   slug and version ID on the trace. These fixtures capture fictional
   content by default. Keep real content off until users opt in.
3. Store the trace ID with the reply and attach the user's feedback to it.
4. Use an eval worker to run a case on the version assigned to that run.
   Return the output and a score computed by code.

| Framework | Recipe | Keyless model path |
| --- | --- | --- |
| Vercel AI SDK | [connect-ai-sdk](./connect-ai-sdk/README.md) | `db.aiSDK` with a scripted model and local tools |
| OpenAI Agents SDK | [connect-openai-agents](./connect-openai-agents/README.md) | Scripted model inside the Agents SDK runner |
| LangGraph.js | [connect-langgraph](./connect-langgraph/README.md) | Fake chat model inside a compiled graph |
| Claude Agent SDK | [connect-claude-agent-sdk](./connect-claude-agent-sdk/README.md) | Fictional SDK messages and hooks replayed through the adapter |

Each folder installs on its own. See [Connect an agent you already have](https://little-stack.dev/docs/littledb/connect-existing-agent)
for the four calls and the access each needs.

## Build a page an agent can draw on

[openui-dashboards](./openui-dashboards/README.md) is a whole app instead: an HR team asks for a
dashboard, an agent lays it out with OpenUI, and the page fills it with the figures the person
looking at it may see. It runs without keys and installs on its own.
