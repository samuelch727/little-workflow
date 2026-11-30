import type { UIMessage, UIMessageChunk } from "ai";
import { TURN_REPLAYED } from "./client.js";

type Part = UIMessage["parts"][number];
type ToolPart = Extract<Part, { toolCallId: string }>;

function* replayTool(part: ToolPart): Generator<UIMessageChunk> {
  const dynamic = part.type === "dynamic-tool";
  const toolName = part.type === "dynamic-tool" ? part.toolName : part.type.slice("tool-".length);
  const call = { toolCallId: part.toolCallId, dynamic, providerExecuted: true };
  const input = {
    ...call, toolName, input: part.input,
    ...(part.title === undefined ? {} : { title: part.title }),
    ...(part.toolMetadata === undefined ? {} : { toolMetadata: part.toolMetadata }),
    ...(part.callProviderMetadata === undefined ? {} : { providerMetadata: part.callProviderMetadata }),
  };
  // A saved tool is display-only. The AI SDK skips the page's onToolCall for
  // providerExecuted frames, including a tool whose result was never submitted.
  if (part.state === "input-streaming") {
    yield { ...input, type: "tool-input-start" };
    if (part.rawInput !== undefined) {
      yield { type: "tool-input-delta", toolCallId: part.toolCallId, inputTextDelta: part.rawInput };
    }
    return;
  }
  yield { type: "tool-input-available", ...input };
  if (part.approval !== undefined) {
    const { id: approvalId, approved, descriptor, inputSchemaInput, requestReason, isAutomatic, signature, reason } = part.approval;
    yield {
      type: "tool-approval-request", approvalId, toolCallId: part.toolCallId,
      ...(descriptor === undefined ? {} : { approvalDescriptor: descriptor }),
      ...(inputSchemaInput === undefined ? {} : { inputSchemaInput }),
      ...(requestReason === undefined ? {} : { reason: requestReason }),
      ...(isAutomatic === undefined ? {} : { isAutomatic }),
      ...(signature === undefined ? {} : { signature }),
    };
    if (approved !== undefined) {
      yield {
        type: "tool-approval-response", approvalId, approved, providerExecuted: true,
        ...(reason === undefined ? {} : { reason }),
      };
    }
  }
  if (part.state === "output-available") {
    yield {
      type: "tool-output-available", ...call, output: part.output,
      ...(part.preliminary === undefined ? {} : { preliminary: part.preliminary }),
      ...(part.resultProviderMetadata === undefined ? {} : { providerMetadata: part.resultProviderMetadata }),
    };
  } else if (part.state === "output-error") {
    yield {
      type: "tool-output-error", ...call, errorText: part.errorText,
      ...(part.resultProviderMetadata === undefined ? {} : { providerMetadata: part.resultProviderMetadata }),
    };
  } else if (part.state === "output-denied") {
    yield { type: "tool-output-denied", toolCallId: part.toolCallId };
  }
}

function* chunks(message: UIMessage): Generator<UIMessageChunk> {
  yield { type: "start", messageId: message.id, ...(message.metadata === undefined ? {} : { messageMetadata: message.metadata }) };
  for (const [index, part] of message.parts.entries()) {
    const id = String(index);
    const metadata = "providerMetadata" in part && part.providerMetadata !== undefined
      ? { providerMetadata: part.providerMetadata } : {};
    switch (part.type) {
      case "step-start":
        yield { type: "start-step" };
        break;
      case "text":
        yield { type: "text-start", id, ...metadata };
        yield { type: "text-delta", id, delta: part.text };
        yield { type: "text-end", id };
        break;
      case "reasoning":
        yield { type: "reasoning-start", id, ...metadata };
        yield { type: "reasoning-delta", id, delta: part.text };
        yield { type: "reasoning-end", id };
        break;
      case "custom":
      case "file":
      case "reasoning-file":
      case "source-document":
      case "source-url":
        yield part;
        break;
      default:
        if ("toolCallId" in part) yield* replayTool(part);
        else yield part;
    }
  }
  yield { type: "finish" };
}

export function replayResponse(
  message: UIMessage,
  createResponse: typeof import("ai").createUIMessageStreamResponse,
): Response {
  const frames = chunks(message);
  const stream = new ReadableStream<UIMessageChunk>({
    pull(controller) {
      const next = frames.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  });
  return createResponse({ stream, headers: { [TURN_REPLAYED]: "true" } });
}
