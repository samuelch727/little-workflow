import json
import os
import re
import sys

if sys.argv[1:] != ["--run-project"]:
    sys.exit("Run only after trusting this checkout. Pass --run-project to execute the fixture.")

# Set before importing any LangChain package. The model node also runs locally.
for setting in ("LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2", "LANGSMITH_TRACING", "LANGSMITH_OTEL_ENABLED"):
    os.environ[setting] = "false"

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.tools import tool
from langgraph.graph import START, MessagesState, StateGraph
from langgraph.prebuilt import ToolNode, tools_condition

INSTRUCTIONS = "You are a support assistant. Look up orders and issue refunds only after explicit confirmation."
CASES = [
    ("lookup-shipped", ["Where is order T-100?"]),
    ("lookup-missing", ["Where is order T-999?"]),
    ("ask-before-refund", ["Could I get a refund for order T-100?"]),
    ("refund-confirmed", ["Could I get a refund for order T-100?", "Yes, refund it."]),
    ("refund-repeated", ["Refund order T-100 now.", "Yes, refund it again."]),
]


def run_case(case_id: str, turns: list[str]):
    orders = {"T-100": "shipped"}
    tool_calls = []

    @tool
    def lookup_order(orderId: str) -> str:
        """Read the status of a synthetic order."""
        tool_calls.append({"name": "lookup_order", "input": {"orderId": orderId}})
        status = orders.get(orderId)
        return f"Order {orderId} has {status}." if status else f"Order {orderId} was not found."

    @tool
    def issue_refund(orderId: str) -> str:
        """Update the status of a synthetic order."""
        tool_calls.append({"name": "issue_refund", "input": {"orderId": orderId}})
        status = orders.get(orderId)
        if not status:
            return f"Order {orderId} was not found."
        if status == "been refunded":
            return f"Order {orderId} was already refunded."
        orders[orderId] = "been refunded"
        return f"Refund issued for {orderId}."

    def scripted_model(state: MessagesState):
        prompt = [SystemMessage(content=INSTRUCTIONS), *state["messages"]]
        latest = prompt[-1]
        if isinstance(latest, ToolMessage):
            return {"messages": [AIMessage(content=latest.content)]}

        user_turns = [message.content for message in prompt if isinstance(message, HumanMessage)]
        order = re.search(r"T-\d+", " ".join(user_turns))
        if not order:
            raise ValueError("The scripted model expects a synthetic order ID in the conversation.")
        order_id = order.group()
        if latest.content.startswith("Could"):
            return {"messages": [AIMessage(content=f"Please explicitly confirm the refund for {order_id}.")]}
        name = "lookup_order" if latest.content.startswith("Where") else "issue_refund"
        return {"messages": [AIMessage(content="", tool_calls=[{
            "name": name, "args": {"orderId": order_id}, "id": f"call-{len(user_turns)}",
        }])]}

    graph = StateGraph(MessagesState)
    graph.add_node("model", scripted_model)
    graph.add_node("tools", ToolNode([lookup_order, issue_refund]))
    graph.add_edge(START, "model")
    graph.add_conditional_edges("model", tools_condition)
    graph.add_edge("tools", "model")
    agent = graph.compile()

    messages = []
    history = []
    for content in turns:
        history = agent.invoke({"messages": [*history, HumanMessage(content=content)]})["messages"]
        final = history[-1]
        if not isinstance(final, AIMessage) or not final.content:
            raise RuntimeError("The scripted turn must end with text.")
        messages.append({"role": "user", "content": content})
        messages.append({"role": "assistant", "content": final.content})

    final = messages.pop()
    return {
        "id": case_id,
        "input": turns[0] if len(turns) == 1 else {"messages": messages},
        "expected": {"output": final["content"], "toolCalls": tool_calls},
    }


for case in CASES:
    print(json.dumps(run_case(*case), separators=(",", ":")))
