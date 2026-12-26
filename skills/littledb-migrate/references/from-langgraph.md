# From LangGraph for Python

This guide is tested on a small support agent that uses
`StateGraph(MessagesState)`, a scripted model node, `ToolNode`, and
`tools_condition`. It passes the previous messages into the next graph
invocation and pins `langgraph` 1.3.0.

| LangGraph | LittleDB or Little Harness |
| --- | --- |
| Model node with `SystemMessage` | Port a simple model loop to a Harness agent folder with `instructions.md`. Keep branching graphs in LangGraph when their behavior matters. |
| `ToolNode` and LangChain tool schemas | Recreate simple tools in TypeScript or wrap the Python services. Mark the Harness refund wrapper with `withEffect(tool, "write")`. |
| `MessagesState` and thread ID | Map conversation history and authenticated application session IDs explicitly. A local replay passes the whole history in `messages` ([route-move.md](route-move.md)). |
| LangSmith traces | Keep the graph for connect. Verify Python client availability, or evaluate the existing OTLP pipeline for traces only. |

Reducers, graph checkpoints, interrupts and resume semantics, parallel
branches, and graph time travel have no automatic translation to an
agent folder or LittleDB traces. Leave those behaviors in the graph until
the developer approves a replacement. For wrap, preserve the tool server's
Python state and check how retries affect writes. The tested agent uses in-memory
messages and tools and covers no checkpoint migration.

Source docs: [Quickstart](https://docs.langchain.com/oss/python/langgraph/quickstart)
and [Graph API](https://docs.langchain.com/oss/python/langgraph/graph-api).
