import { randomUUID } from "node:crypto";
import { createSdkMcpServer, tool, type HookCallback, type Options, type SDKMessage, type SDKAssistantMessage } from "@anthropic-ai/claude-agent-sdk";
import type { EvalRun, LittleDB, SpanInput, TraceInput } from "@little-stack/littledb";
import { SpanSchema } from "@little-stack/littledb/contract";
import { z } from "zod";
import { supportDB, supportSubject } from "./littledb.ts";
import { createOrderStore, instructions, type SupportMessage, type SupportTool } from "./support-world.ts";

const bootstrap = { system: instructions, model: "support-script" };
const configSchema = z.object({ system: z.string().min(1), model: z.string().min(1) });
const orderInput = z.object({ orderId: z.string().regex(/^T-\d+$/u) });

type ExperimentTurn = EvalRun["trace"] & { signal: AbortSignal };

// The fixture supplies just the SDK message fields the adapter reads.
type AssistantFrame = Pick<SDKAssistantMessage, "type" | "error" | "parent_tool_use_id"> & {
  message: Pick<SDKAssistantMessage["message"], "id" | "model" | "content">;
};
export type SupportQuery = (request: {
  prompt: string;
  options: Options;
  messages: readonly SupportMessage[];
  execute: (name: SupportTool, orderId: string) => string;
}) => AsyncIterable<SDKMessage | AssistantFrame>;

// Keep the SDK tool names explicit so the sample can allow only these tools.
const lookupTool = "mcp__orders__lookup_order";
const refundTool = "mcp__orders__issue_refund";

export function createSupportAgent(db: LittleDB, runQuery: SupportQuery, history: readonly SupportMessage[] = []) {
  const orders = createOrderStore();
  const sessionId = randomUUID();
  const messages: SupportMessage[] = [...history];

  async function turn(input: string, experiment?: ExperimentTurn) {
    // LittleDB 1 of 4: Resolve the app's instructions and model name.
    const resolution = await db.resolve({
      ...supportSubject,
      stickyKey: sessionId,
      bootstrap,
      schema: configSchema,
    });
    if (experiment && (resolution.mode !== "pinned" || resolution.versionId !== experiment.versionId)) {
      throw new Error("The worker could not resolve its pinned support configuration.");
    }
    const config = resolution.content ?? bootstrap;
    const previous = messages.at(-1)?.content;
    const userMessage = { role: "user", content: input } as const;
    const turnMessages = [...messages, userMessage];
    const execute = (name: SupportTool, orderId: string) => name === "lookup_order"
      ? orders.lookup(orderId) : orders.refund(orderId, input, previous);
    const mcpResult = (text: string) => ({ content: [{ type: "text" as const, text }] });
    const server = createSdkMcpServer({
      name: "orders",
      tools: [
        tool("lookup_order", "Read the status of a synthetic order.", orderInput.shape,
          async ({ orderId }) => mcpResult(execute("lookup_order", orderId))),
        tool("issue_refund", "Refund a synthetic order after explicit confirmation.", orderInput.shape,
          async ({ orderId }) => mcpResult(execute("issue_refund", orderId))),
      ],
    });

    // LittleDB 2 of 4: Observe Claude SDK assistant messages and tool hooks.
    const capture = db.captureContent !== false;
    const traceId = experiment?.traceId ?? randomUUID();
    const startTime = Date.now();
    const spans: SpanInput[] = [];
    const trace: TraceInput = {
      id: traceId,
      name: "support",
      kind: experiment ? "experiment" : "turn",
      harness: supportSubject.slug,
      versionId: resolution.versionId ?? undefined,
      sessionId,
      environment: experiment?.environment,
      experimentId: experiment?.experimentId,
      datasetItemId: experiment?.datasetItemId,
      startTime,
    };
    let status: "ok" | "error" = "error";
    let reply: string | undefined;
    const modelSpans = new Map<string, SpanInput>();
    const toolStarts = new Map<string, number>();
    const promptMessages: (SupportMessage | { role: "tool"; content: string })[] = [...turnMessages];
    let modelStart = startTime;
    const traceTool: HookCallback = async (event) => {
      if (event.hook_event_name !== "PreToolUse" && event.hook_event_name !== "PostToolUse" &&
          event.hook_event_name !== "PostToolUseFailure") return {};
      if (event.tool_name !== lookupTool && event.tool_name !== refundTool) return {};
      if (event.hook_event_name === "PreToolUse") {
        toolStarts.set(event.tool_use_id, Date.now());
        return {};
      }
      const endTime = Date.now();
      const result = event.hook_event_name === "PostToolUse" && typeof event.tool_response === "string" ? event.tool_response : undefined;
      const output = event.hook_event_name === "PostToolUse"
        ? z.object({ content: z.array(z.object({ type: z.literal("text"), text: z.string() })) })
          .safeParse(event.tool_response).data?.content.map(({ text }) => text).join("")
        : undefined;
      const toolText = result ?? output;
      if (capture && toolText !== undefined) promptMessages.push({ role: "tool", content: toolText });
      spans.push({
        id: event.tool_use_id, traceId, parentId: "turn", name: event.tool_name === lookupTool ? "lookup_order" : "issue_refund",
        type: "tool", status: event.hook_event_name === "PostToolUse" ? "ok" : "error",
        startTime: event.duration_ms === undefined ? toolStarts.get(event.tool_use_id) ?? endTime : endTime - event.duration_ms, endTime,
        ...(capture && { input: orderInput.safeParse(event.tool_input).data, output: toolText }),
      });
      modelStart = endTime;
      return {};
    };

    try {
      const abortController = new AbortController();
      const forwardAbort = () => abortController.abort(experiment?.signal.reason);
      if (experiment?.signal.aborted) forwardAbort();
      experiment?.signal.addEventListener("abort", forwardAbort, { once: true });
      let text = "";
      try {
        // In your app, pass the same request to query() with your existing permissions.
        for await (const frame of runQuery({
          prompt: JSON.stringify(turnMessages), messages: turnMessages, execute,
          options: {
            model: config.model, systemPrompt: config.system, abortController,
            tools: [], allowedTools: [lookupTool, refundTool], mcpServers: { orders: server },
            settingSources: [], persistSession: false, maxTurns: 3,
            hooks: {
              PreToolUse: [{ hooks: [traceTool] }],
              PostToolUse: [{ hooks: [traceTool] }],
              PostToolUseFailure: [{ hooks: [traceTool] }],
            },
          },
        })) {
          if (frame.type === "result" && frame.is_error) throw new Error("The support query failed.");
          if (frame.type !== "assistant" || frame.parent_tool_use_id !== null) continue;
          if (frame.error) throw new Error("The support query did not return a model response.");
          const part = frame.message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("");
          const prior = modelSpans.get(frame.message.id);
          if (prior) {
            prior.endTime = Date.now();
            if (capture) prior.output = String(prior.output) + part;
          } else {
            const span: SpanInput = {
              id: frame.message.id, traceId, parentId: "turn", name: "generate", type: "llm", status: "ok",
              model: SpanSchema.shape.model.safeParse(frame.message.model).data, startTime: modelStart, endTime: Date.now(),
              ...(capture && { input: promptMessages.slice(), output: part }),
            };
            spans.push(span);
            modelSpans.set(frame.message.id, span);
          }
          text += part;
        }
      } finally {
        experiment?.signal.removeEventListener("abort", forwardAbort);
      }
      if (!text) throw new Error("The support query did not return text.");
      messages.push(userMessage, { role: "assistant", content: text });
      reply = text;
      status = "ok";
      return { text, traceId };
    } finally {
      const endTime = Date.now();
      db.ingest({
        traces: [{ ...trace, status, endTime, ...(capture && { input, output: reply }) }],
        spans: [{ id: "turn", traceId, name: "support", type: "agent", status, startTime, endTime }, ...spans],
      });
    }
  }

  // LittleDB 3 of 4: Use the trace id returned by the turn the user rated.
  function feedback(traceId: string, thumbs: "up" | "down") {
    return db.feedback({ traceId, thumbs });
  }

  return { turn, feedback };
}

if (import.meta.main) {
  const db = supportDB();
  try {
    const { scriptedModel } = await import("./scripted-model.ts");
    const agent = createSupportAgent(db, scriptedModel);
    console.log(JSON.stringify(await agent.turn("Where is order T-100?")));
  } finally {
    await db.shutdown();
  }
}
