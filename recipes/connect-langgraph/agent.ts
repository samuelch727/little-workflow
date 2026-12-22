import { randomUUID } from "node:crypto";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { START, StateGraph, MessagesValue, StateSchema } from "@langchain/langgraph";
import { ToolNode, toolsCondition } from "@langchain/langgraph/prebuilt";
import type { EvalRun, LittleDB, SpanInput, TraceInput } from "@little-stack/littledb";
import { SpanSchema } from "@little-stack/littledb/contract";
import { z } from "zod";
import { supportDB, supportSubject } from "./littledb.ts";
import { createOrderStore, instructions, type SupportMessage } from "./support-world.ts";

const bootstrap = { system: instructions, model: "support-script" };
const configSchema = z.object({ system: z.string().min(1), model: z.string().min(1) });
const orderInput = z.object({ orderId: z.string().regex(/^T-\d+$/u) });

type ExperimentTurn = EvalRun["trace"] & { signal: AbortSignal };

type ModelFor = (name: string, messages: readonly SupportMessage[]) => {
  invoke(messages: BaseMessage[]): Promise<BaseMessage>;
};
const State = new StateSchema({ messages: MessagesValue });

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
    const tools = [
      tool(({ orderId }) => orders.lookup(orderId), {
        name: "lookup_order", description: "Read the status of a synthetic order.", schema: orderInput,
      }),
      tool(({ orderId }) => orders.refund(orderId, input, previous), {
        name: "issue_refund", description: "Refund a synthetic order after explicit confirmation.", schema: orderInput,
      }),
    ];
    // In your app, select the provider model with config.model and bind its tools.
    const model = modelFor(config.model, turnMessages);
    const graph = new StateGraph(State)
      .addNode("model", async ({ messages }) => {
        return { messages: [await model.invoke([new SystemMessage(config.system), ...messages])] };
      })
      .addNode("tools", new ToolNode(tools))
      .addEdge(START, "model")
      .addConditionalEdges("model", toolsCondition)
      .addEdge("tools", "model")
      .compile();

    // LittleDB 2 of 4: Observe the graph's model and tool events.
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
    const starts = new Map<string, number>();
    const modelInputs = new Map<string, { role: string; content: string }[]>();
    const toolInputs = new Map<string, { orderId: string }>();
    try {
      const initial = turnMessages.map(({ role, content }) => role === "user" ? new HumanMessage(content) : new AIMessage(content));
      const events = graph.streamEvents({ messages: initial }, {
        version: "v2", runName: "support", signal: experiment?.signal,
      });
      let text: string | undefined;
      for await (const { event, name, run_id: id, data } of events) {
        if (event === "on_chat_model_start") {
          starts.set(id, Date.now());
          if (capture) modelInputs.set(id, (data.input as { messages: BaseMessage[][] }).messages.flat()
            .flatMap((message) => message instanceof HumanMessage ? [{ role: "user", content: message.text }]
              : message instanceof AIMessage ? [{ role: "assistant", content: message.text }]
              : message instanceof ToolMessage ? [{ role: "tool", content: message.text }] : []));
        }
        if (event === "on_tool_start") {
          starts.set(id, Date.now());
          const args = capture ? orderInput.safeParse(data.input).data : undefined;
          if (args) toolInputs.set(id, args);
        }
        if (event === "on_chat_model_end") {
          spans.push({ id, traceId, parentId: "turn", name: "generate", type: "llm", model: SpanSchema.shape.model.safeParse(config.model).data,
            status: "ok", startTime: starts.get(id) ?? startTime, endTime: Date.now(),
            ...(capture && { input: modelInputs.get(id), output: (data.output as AIMessage).text }) });
        }
        if (event === "on_tool_end") {
          const output = data.output as ToolMessage | string;
          spans.push({ id, traceId, parentId: "turn", name, type: "tool",
            status: output instanceof ToolMessage && output.status === "error" ? "error" : "ok",
            startTime: starts.get(id) ?? startTime, endTime: Date.now(),
            ...(capture && { input: toolInputs.get(id), output: typeof output === "string" ? output : output.text }) });
        }
        if (event === "on_chain_end" && name === "support") {
          text = (data.output as { messages: BaseMessage[] }).messages.at(-1)?.text;
        }
      }
      if (text === undefined) throw new Error("The support graph did not return text.");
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
    const { scriptedModel, disableFixtureTracing } = await import("./scripted-model.ts");
    disableFixtureTracing();
    const agent = createSupportAgent(db, scriptedModel);
    console.log(JSON.stringify(await agent.turn("Where is order T-100?")));
  } finally {
    await db.shutdown();
  }
}
