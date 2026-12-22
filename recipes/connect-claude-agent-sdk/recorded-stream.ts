// Hand-authored SDK fixture for fictional order T-100.
const session_id = "synthetic-support";
const tool_name = "mcp__orders__lookup_order";
const tool_use_id = "support-tool";
const tool_input = { orderId: "T-100" };
const hookContext = { session_id, transcript_path: "", cwd: ".", tool_name, tool_use_id, tool_input };

export const lookupStream = {
  request: {
    type: "assistant", parent_tool_use_id: null,
    message: {
      id: "model-1", model: "support-script",
      content: [{ type: "tool_use", id: tool_use_id, name: tool_name, input: tool_input }],
    },
  },
  before: { ...hookContext, hook_event_name: "PreToolUse" },
  after: {
    ...hookContext, hook_event_name: "PostToolUse",
    tool_response: { content: [{ type: "text", text: "Order T-100 has shipped." }] },
  },
  reply: {
    type: "assistant", parent_tool_use_id: null,
    message: {
      id: "model-2", model: "support-script",
      content: [{ type: "text", text: "Order T-100 has shipped.", citations: null }],
    },
  },
} as const;
