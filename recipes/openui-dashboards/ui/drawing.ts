import type { UIMessage } from "ai";
import type { DashboardToolOutput, RenderDashboardInput } from "../dashboard/api.ts";

export type ToolPart = { type: `tool-${string}`; toolCallId: string; state: string; input?: unknown; output?: unknown };
export const isTool = (part: UIMessage["parts"][number]): part is ToolPart & typeof part => part.type.startsWith("tool-");

export type Drawing = {
  ui: string;
  /** Still being written or checked: show it, but don't fill it with data, save it or send it back. */
  streaming: boolean;
};

/**
 * What the agent has drawn so far in this chat. A new dashboard shows while it is being written.
 * A change, a refused dashboard or a stopped one leaves the last checked dashboard in place.
 */
export function drawingFrom(messages: UIMessage[], busy: boolean): Drawing | null {
  let checked: Drawing | null = null;
  let writing: Drawing | null = null;
  for (const part of messages.flatMap(message => message.parts)) {
    if (!isTool(part) || (part.type !== "tool-render_dashboard" && part.type !== "tool-edit_dashboard")) continue;
    writing = null;
    if (part.state === "output-available") {
      const output = part.output as DashboardToolOutput;
      if (output.ok) checked = { ui: output.ui, streaming: false };
    } else if (part.type === "tool-render_dashboard" && part.state !== "output-error") {
      const ui = (part.input as Partial<RenderDashboardInput> | undefined)?.ui;
      if (ui) writing = { ui, streaming: true };
    }
  }
  return (busy ? writing : null) ?? checked;
}
