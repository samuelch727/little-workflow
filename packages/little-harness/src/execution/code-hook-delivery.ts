import { randomUUID } from "node:crypto";
import type { UIMessage, UIMessageChunk } from "ai";
import type { FilledCodeOutput } from "../reviewer-code-contract.js";

export function latestCodeHookUserText(messages: UIMessage[] | undefined): string | undefined {
  const latest = messages?.filter((message) => message.role === "user").at(-1);
  const text = latest?.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
  return text || undefined;
}

export function codeHookUiStream(
  reply: { text: string; declaredOutput?: FilledCodeOutput },
  generateMessageId = () => `msg_${randomUUID()}`,
): ReadableStream<UIMessageChunk> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue({ type: "start", messageId: generateMessageId() });
      const output = reply.declaredOutput;
      if (output && output.kind !== "none") {
        controller.enqueue({ type: "data-declared-output", data: output });
      } else if (reply.text) {
        controller.enqueue({ type: "text-start", id: "reply" });
        controller.enqueue({ type: "text-delta", id: "reply", delta: reply.text });
        controller.enqueue({ type: "text-end", id: "reply" });
      }
      controller.enqueue({ type: "finish", finishReason: "stop" });
      controller.close();
    },
  });
}
