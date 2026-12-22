import { withGenerationSpan, type ModelRequest } from "@openai/agents";
import { ScriptedModel, assistantMessage, functionCall, modelResponder } from "@openai/agents/testing";
import { decide, type SupportMessage } from "./support-world.ts";

export function scriptedModel(name: string, messages: readonly SupportMessage[]) {
  const action = decide(messages.at(-1)?.content ?? "", messages.at(-2)?.content);
  const script = action.tool === undefined
    ? [[assistantMessage(action.text)]]
    : [[functionCall(action.tool, { orderId: action.orderId }, { callId: "support-tool" })], modelResponder(({ request }) => {
      const last = Array.isArray(request.input) ? request.input.at(-1) : undefined;
      if (last?.type !== "function_call_result" || typeof last.output !== "object" ||
          Array.isArray(last.output) || last.output.type !== "text") {
        throw new Error("The support script expects a text tool result.");
      }
      return [assistantMessage(last.output.text)];
    })];

  // Provider models create their own generation spans. Give the fixture the same lifecycle.
  return new class extends ScriptedModel {
    override async getResponse(request: ModelRequest) {
      const capture = request.tracing === true;
      const last = Array.isArray(request.input) ? request.input.at(-1) : undefined;
      const tools = last?.type === "function_call_result" && typeof last.output === "object" &&
        !Array.isArray(last.output) && last.output.type === "text"
        ? [{ role: "tool", content: last.output.text }] : [];
      return withGenerationSpan(async (span) => {
        const response = await super.getResponse(request);
        if (capture) span.spanData.output = response.output;
        return response;
      }, { data: { model: name, input: capture ? [...messages, ...tools] : undefined } });
    }
  }(script);
}
