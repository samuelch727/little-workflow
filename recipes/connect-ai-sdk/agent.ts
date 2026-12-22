import { randomUUID } from "node:crypto";
import { generateText, stepCountIs, tool, type LanguageModel } from "ai";
import type { EvalRun, LittleDB, SpanInput, TraceInput } from "@little-stack/littledb";
import { SpanSchema } from "@little-stack/littledb/contract";
import { z } from "zod";
import { supportDB, supportSubject } from "./littledb.ts";

import { createOrderStore, instructions, type SupportMessage } from "./support-world.ts";

const bootstrap = { system: instructions, model: "support-script" };
const configSchema = z.object({ system: z.string().min(1), model: z.string().min(1) });
const orderInput = z.object({ orderId: z.string().regex(/^T-\d+$/u) });

type ExperimentTurn = EvalRun["trace"] & { signal: AbortSignal };

type ModelFor = (name: string, messages: readonly SupportMessage[]) => LanguageModel;

export function createSupportAgent(db: LittleDB, modelFor: ModelFor, history: readonly SupportMessage[] = []) {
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
    const tools = {
      lookup_order: tool({
        description: "Read the status of a synthetic order.",
        inputSchema: orderInput,
        execute: ({ orderId }) => orders.lookup(orderId),
      }),
      issue_refund: tool({
        description: "Refund a synthetic order after explicit confirmation.",
        inputSchema: orderInput,
        execute: ({ orderId }) => orders.refund(orderId, input, previous),
      }),
    };
    // In your app, select the provider model you already use with config.model.
    const model = modelFor(config.model, turnMessages);

    // LittleDB 2 of 4: Capture AI SDK model calls and local tool executions.
    const capture = db.captureContent !== false;
    const traceId = experiment?.traceId ?? randomUUID();
    const startTime = Date.now();
    const spans: SpanInput[] = [];
    let activeModelSpan: SpanInput | undefined;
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
    try {
      const { text } = await generateText({
        model,
        instructions: config.system,
        tools,
        messages: turnMessages,
        stopWhen: stepCountIs(3),
        maxRetries: 0,
        abortSignal: experiment?.signal,
        onLanguageModelCallStart({ modelId, provider, messages }) {
          activeModelSpan = {
            id: `model-${spans.length + 1}`, traceId, parentId: "turn", name: "generate", type: "llm",
            model: SpanSchema.shape.model.safeParse(modelId).data, provider, startTime: Date.now(),
            ...(capture && { input: messages.flatMap(({ role, content }) => {
              const text = typeof content === "string" ? content : content.flatMap((part) => {
                if (part.type === "text") return [part.text];
                if (part.type === "tool-result" && part.output.type === "text") return [part.output.value];
                return [];
              }).join("");
              return text ? [{ role, content: text }] : [];
            }) }),
          };
          spans.push(activeModelSpan);
        },
        onLanguageModelCallEnd({ finishReason, content }) {
          if (activeModelSpan) {
            activeModelSpan.endTime = Date.now();
            activeModelSpan.status = finishReason === "error" ? "error" : "ok";
            if (capture) activeModelSpan.output = content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
            activeModelSpan = undefined;
          }
        },
        onToolExecutionEnd({ toolCall, toolOutput, toolExecutionMs }) {
          const endTime = Date.now();
          spans.push({
            id: `tool-${spans.length + 1}`, traceId, parentId: "turn",
            name: toolCall.toolName, type: "tool",
            status: toolOutput.type === "tool-error" ? "error" : "ok",
            startTime: Math.round(endTime - toolExecutionMs), endTime,
            ...(capture && { input: toolCall.input, output: toolOutput.type === "tool-result" ? toolOutput.output : undefined }),
          });
        },
      });
      messages.push(userMessage, { role: "assistant", content: text });
      reply = text;
      status = "ok";
      return { text, traceId };
    } finally {
      const endTime = Date.now();
      if (activeModelSpan) {
        activeModelSpan.endTime = endTime;
        activeModelSpan.status = "error";
      }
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
