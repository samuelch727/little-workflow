import { AIMessage, ToolMessage } from "@langchain/core/messages";
import { fakeModel } from "@langchain/core/testing";
import { decide, type SupportMessage } from "./support-world.ts";

export function disableFixtureTracing() {
  for (const setting of [
    "LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2", "LANGSMITH_TRACING",
    "LANGSMITH_TRACING_V2", "LANGSMITH_OTEL_ENABLED", "LANGCHAIN_VERBOSE",
  ]) process.env[setting] = "false";
}

export function scriptedModel(_name: string, messages: readonly SupportMessage[]) {
  const action = decide(messages.at(-1)?.content ?? "", messages.at(-2)?.content);
  const model = fakeModel();
  if (action.tool === undefined) return model.respond(new AIMessage(action.text));
  return model.respondWithTools([{ name: action.tool, args: { orderId: action.orderId } }]).respond((input) => {
    const last = input.at(-1);
    if (!(last instanceof ToolMessage) || typeof last.content !== "string") {
      throw new Error("The support graph expects a text tool result.");
    }
    return new AIMessage(last.content);
  });
}
