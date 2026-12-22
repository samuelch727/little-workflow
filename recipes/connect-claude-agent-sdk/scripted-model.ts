import type { PostToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";
import type { SupportQuery } from "./agent.ts";
import { lookupStream } from "./recorded-stream.ts";
import { decide } from "./support-world.ts";

// Fictional SDK frames. Replay drives the same hook callbacks and message loop as query().
export const scriptedModel: SupportQuery = async function* ({ options, messages, execute }) {
  const action = decide(messages.at(-1)?.content ?? "", messages.at(-2)?.content);
  const model = options.model ?? "support-script";
  const signal = options.abortController?.signal ?? AbortSignal.abort();
  signal.throwIfAborted();
  const assistant = (text: string, id: string) => ({
    type: "assistant" as const, parent_tool_use_id: null,
    message: { id, model, content: [{ type: "text" as const, text, citations: null }] },
  });
  if (action.tool === undefined) {
    yield assistant(action.text, "model-1");
    return;
  }

  const tool_name = "mcp__orders__" + action.tool;
  const tool_use_id = lookupStream.before.tool_use_id;
  const tool_input = { orderId: action.orderId };
  yield {
    ...lookupStream.request,
    message: { ...lookupStream.request.message, model, content: [
      { ...lookupStream.request.message.content[0], name: tool_name, input: tool_input },
    ] },
  };
  for (const { hooks } of options.hooks?.PreToolUse ?? []) {
    for (const hook of hooks) await hook({ ...lookupStream.before, tool_name, tool_input }, tool_use_id, { signal });
  }
  const text = execute(action.tool, action.orderId);
  const finished: PostToolUseHookInput = {
    ...lookupStream.after, tool_name, tool_input, tool_response: { content: [{ type: "text", text }] },
  };
  for (const { hooks } of options.hooks?.PostToolUse ?? []) {
    for (const hook of hooks) await hook(finished, tool_use_id, { signal });
  }
  yield assistant(text, lookupStream.reply.message.id);
};
