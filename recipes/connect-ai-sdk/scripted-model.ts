import { MockLanguageModelV4 } from "ai/test";
import { decide, type SupportMessage } from "./support-world.ts";

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
};

export function scriptedModel(modelId: string, messages: readonly SupportMessage[]) {
  return new MockLanguageModelV4({
    modelId,
    async doGenerate({ prompt }) {
      const reply = (text: string) => ({
        content: [{ type: "text" as const, text }],
        finishReason: { unified: "stop" as const, raw: undefined },
        usage,
        warnings: [],
      });
      const last = prompt.at(-1);
      if (last?.role === "tool") {
        const result = last.content.at(-1);
        if (result?.type !== "tool-result" || result.output.type !== "text") {
          throw new Error("The support script expects a text tool result.");
        }
        return reply(result.output.value);
      }

      const input = last?.role === "user" ? last.content.find((part) => part.type === "text")?.text ?? "" : "";
      const action = decide(input, messages.at(-2)?.content);
      if ("text" in action) return reply(action.text);
      return {
        content: [{
          type: "tool-call",
          toolCallId: "support-tool",
          toolName: action.tool,
          input: JSON.stringify({ orderId: action.orderId }),
        }],
        finishReason: { unified: "tool-calls", raw: undefined },
        usage,
        warnings: [],
      };
    },
  });
}
