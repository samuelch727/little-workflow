import { randomUUID } from "node:crypto";
import { generateText, isStepCount, tool, type LanguageModel } from "ai";
import type { EvalRun, LittleDB } from "@little-stack/littledb";
import { z } from "zod";
import { supportDB, supportSubject } from "./littledb.ts";

import { createOrderStore, instructions, type SupportMessage } from "./support-world.ts";

const bootstrap = { system: instructions, model: "support-script" };
const configSchema = z.object({ system: z.string().min(1), model: z.string().min(1) });
const orderInput = z.object({ orderId: z.string().regex(/^T-\d+$/u) });

type ExperimentTurn = EvalRun["trace"] & { signal: AbortSignal };

type ModelFor = (name: string, messages: readonly SupportMessage[]) => LanguageModel;

export const connectSupport = (db: LittleDB) => db.aiSDK({ slug: supportSubject.slug, bootstrap, schema: configSchema });

export function createSupportAgent(db: LittleDB, modelFor: ModelFor, history: readonly SupportMessage[] = []) {
  const orders = createOrderStore();
  const sessionId = randomUUID();
  const messages: SupportMessage[] = [...history];

  // LittleDB 1 of 4: Resolve one version for this conversation.
  const support = connectSupport(db);

  async function turn(input: string, experiment?: ExperimentTurn) {
    const { resolution, content: config, telemetry, traceId } = await support.turn({ sessionId });
    if (experiment && (resolution.mode !== "pinned" || resolution.versionId !== experiment.versionId)) {
      throw new Error("The worker could not resolve its pinned support configuration.");
    }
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

    // LittleDB 2 of 4: Trace only this call, with its local tools and model steps.
    const { text } = await generateText({
      model,
      instructions: config.system,
      tools,
      messages: turnMessages,
      stopWhen: isStepCount(3),
      maxRetries: 0,
      abortSignal: experiment?.signal,
      telemetry,
    });
    messages.push(userMessage, { role: "assistant", content: text });
    return { text, traceId };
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
