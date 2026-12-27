import type { ModelMessage, StepResult, ToolSet } from "ai";
import { canonicalJson, sha256Digest } from "../events/durability.js";
import { isStoredToolContent, toolContentText } from "../tool-content.js";

export function progressConversation(messages: readonly ModelMessage[]) {
  const chat: { role: "user" | "assistant"; text: string }[] = [];
  let taskIndex = -1;
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const text = typeof message.content === "string" ? message.content
      : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    if (message.role === "user" && text.startsWith("[Automatic progress check:")) continue;
    if (message.role === "user") taskIndex = chat.length;
    if (text || message.role === "user") chat.push({ role: message.role, text });
  }
  return {
    task: chat[taskIndex]?.text ?? "",
    earlier: chat.slice(0, taskIndex < 0 ? chat.length : taskIndex)
      .map(({ role, text }) => `## ${role === "user" ? "User" : "Assistant"}\n\n${text}`).join("\n\n"),
  };
}

export function progressStep(step: StepResult<ToolSet>) {
  return {
    step: step.stepNumber + 1,
    text: step.text,
    finishReason: step.finishReason,
    calls: step.toolCalls.map(({ toolCallId, toolName, input }) => ({ toolCallId, toolName, input })),
    results: step.content.flatMap(part => {
      if (part.type === "tool-result") return [{ toolCallId: part.toolCallId, status: "result",
        value: isStoredToolContent(part.output) ? toolContentText(part.output) : part.output }];
      if (part.type !== "tool-error") return [];
      const value = part.error instanceof Error ? { name: part.error.name, message: part.error.message } : part.error;
      return [{ toolCallId: part.toolCallId, status: "error", value }];
    }),
  };
}

export type ProgressStep = ReturnType<typeof progressStep>;

function indexCell(value: string): string {
  return value.replaceAll("\t", "\\t").replaceAll("\r", "\\r").replaceAll("\n", "\\n");
}

export function progressRunFiles(task: string, earlier: string, instructions: string, tools: ToolSet, steps: readonly ProgressStep[]) {
  const index = ["step\ttool\tstatus\tresult_bytes\tresult_hash\tsame_call_first_made_at_step\targuments"];
  const firstCall = new Map<string, number>();
  const files: Record<string, string> = {
    "task.md": task,
    "earlier.md": earlier,
    "instructions.md": instructions,
    "tools.md": Object.entries(tools).map(([name, tool]) => `${name}\n${tool.description ?? ""}`).join("\n\n"),
  };
  const encoder = new TextEncoder();
  for (const step of steps) {
    const results = new Map(step.results.map(result => [result.toolCallId, result]));
    for (const call of step.calls) {
      const result = results.get(call.toolCallId);
      const serialized = result === undefined ? "" : canonicalJson(result.value ?? null);
      const key = sha256Digest([call.toolName, call.input ?? null]);
      if (!firstCall.has(key)) firstCall.set(key, step.step);
      index.push([
        step.step, indexCell(call.toolName), result?.status ?? "missing", encoder.encode(serialized).length,
        result === undefined ? "" : sha256Digest(result.value ?? null), firstCall.get(key),
        indexCell(canonicalJson(call.input ?? null)).slice(0, 140),
      ].join("\t"));
    }
    files[`steps/${String(step.step).padStart(4, "0")}.json`] = JSON.stringify(step, null, 2);
  }
  files["index.tsv"] = `${index.join("\n")}\n`;
  return files;
}
