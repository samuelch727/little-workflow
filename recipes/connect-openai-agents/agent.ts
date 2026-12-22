import { randomUUID } from "node:crypto";
import { Agent, generateTraceId, Runner, setTraceProcessors, tool, type Model, type Span, type SpanData } from "@openai/agents";
import type { EvalRun, LittleDB, SpanInput, TraceInput } from "@little-stack/littledb";
import { SpanSchema } from "@little-stack/littledb/contract";
import { z } from "zod";
import { supportDB, supportSubject } from "./littledb.ts";
import { createOrderStore, instructions, type SupportMessage } from "./support-world.ts";

const bootstrap = { system: instructions, model: "support-script" };
const configSchema = z.object({ system: z.string().min(1), model: z.string().min(1) });
const orderInput = z.object({ orderId: z.string().regex(/^T-\d+$/u) });

type ExperimentTurn = EvalRun["trace"] & { signal: AbortSignal };

type ModelFor = (name: string, messages: readonly SupportMessage[]) => Model;
function toolArguments(input: string) {
  try {
    return orderInput.safeParse(JSON.parse(input)).data;
  } catch {
    return undefined;
  }
}

const messageParts = z.union([z.string(), z.array(z.unknown())]);
const modelMessage = z.object({ role: z.enum(["user", "assistant", "tool"]), content: messageParts });
const textPart = z.object({ type: z.enum(["text", "input_text", "output_text"]), text: z.string() });
const responseOutput = z.object({ output: z.array(z.unknown()) });
function textMessages(items: readonly unknown[]) {
  return items.flatMap((item) => {
    const message = modelMessage.safeParse(item).data;
    if (!message) return [];
    const { role, content } = message;
    const text = typeof content === "string" ? content : content.flatMap((part) =>
      textPart.safeParse(part).data?.text ?? []).join("");
    return text ? [{ role, content: text }] : [];
  });
}

const receivers = new Map<string, (span: Span<SpanData>) => void>();

export function installSupportTracing() {
  // The standalone recipe uses only a local processor. The OpenAI exporter is disabled.
  setTraceProcessors([{
    async onSpanEnd(span) { receivers.get(span.traceId)?.(span); },
    async onSpanStart() {},
    async onTraceStart() {},
    async onTraceEnd() {},
    async shutdown() {},
    async forceFlush() {},
  }]);
}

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
    const agent = new Agent({
      name: "Support desk",
      instructions: config.system,
      // In your app, select the provider model you already use with config.model.
      model: modelFor(config.model, turnMessages),
      tools: [
        tool({
          name: "lookup_order", description: "Read the status of a synthetic order.",
          parameters: orderInput, execute: ({ orderId }) => orders.lookup(orderId),
        }),
        tool({
          name: "issue_refund", description: "Refund a synthetic order after explicit confirmation.",
          parameters: orderInput, execute: ({ orderId }) => orders.refund(orderId, input, previous),
        }),
      ],
    });

    // LittleDB 2 of 4: Observe native generation and tool spans through a trace processor.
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
    const sdkTraceId = generateTraceId();
    receivers.set(sdkTraceId, (span) => {
      const data = span.spanData;
      if (data.type !== "generation" && data.type !== "response" && data.type !== "function") return;
      const isTool = data.type === "function";
      const modelInput = data.type === "generation" ? data.input : data.type === "response" ? data._input : undefined;
      const modelOutput = data.type === "generation" ? data.output : data.type === "response"
        ? responseOutput.safeParse(data._response).data?.output : undefined;
      spans.push({
        traceId, id: span.spanId, parentId: "turn",
        name: isTool ? data.name : "generate", type: isTool ? "tool" : "llm",
        model: isTool ? undefined : SpanSchema.shape.model.safeParse(data.type === "generation" ? data.model ?? config.model : config.model).data,
        status: span.error ? "error" : "ok", startTime: span.startedAt ?? startTime,
        endTime: span.endedAt ?? Date.now(),
        ...(capture && (isTool
          ? { input: toolArguments(data.input), output: data.output }
          : {
            input: typeof modelInput === "string" ? [{ role: "user", content: modelInput }] : textMessages(modelInput ?? []),
            output: textMessages(modelOutput ?? []).map(({ content }) => content).join(""),
          })),
      });
    });
    try {
      const runner = new Runner({ traceId: sdkTraceId, traceIncludeSensitiveData: capture, tracingDisabled: false });
      const { finalOutput: text } = await runner.run(agent, turnMessages.map((message) => ({
        type: "message" as const,
        ...(message.role === "assistant"
          ? { role: "assistant" as const, status: "completed" as const, content: [{ type: "output_text" as const, text: message.content }] }
          : { role: "user" as const, content: message.content }),
      })), { signal: experiment?.signal });
      if (typeof text !== "string") throw new Error("The support agent did not return text.");
      messages.push(userMessage, { role: "assistant", content: text });
      reply = text;
      status = "ok";
      return { text, traceId };
    } finally {
      receivers.delete(sdkTraceId);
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
  installSupportTracing();
  const db = supportDB();
  try {
    const { scriptedModel } = await import("./scripted-model.ts");
    const agent = createSupportAgent(db, scriptedModel);
    console.log(JSON.stringify(await agent.turn("Where is order T-100?")));
  } finally {
    await db.shutdown();
  }
}
