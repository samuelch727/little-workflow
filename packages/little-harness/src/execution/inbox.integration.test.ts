import { tool, type ModelMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { expect, it } from "vitest";
import { z } from "zod";
import { createHarness } from "../create-harness.js";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import { callerDelivery } from "../server/caller-delivery.js";
import { dispatchRunId } from "../server/delivery-ledger.js";
import { withTempDir } from "../test/temp.js";
import { virtualHost } from "../virtual-host/virtual-host.js";
import { generateHarness, type GenerateHarnessOptions } from "./generate-harness.js";
import type { HarnessInbox } from "./inbox.js";
import { createParkedToolResult } from "./park-resume.js";
import { streamHarness } from "./stream-harness.js";

const modes = ["generate", "stream"] as const;
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function run(mode: typeof modes[number], options: GenerateHarnessOptions) {
  return mode === "generate" ? generateHarness(options) : streamHarness(options).finished;
}

function scriptedHarness(toolSteps: number, options: {
  park?: boolean;
  beforeReply?: (step: number) => Promise<void>;
} = {}) {
  const requests: string[][] = [];
  const reply = async (prompt: Parameters<typeof conversation>[0]) => {
    const step = requests.length;
    requests.push(conversation(prompt));
    await options.beforeReply?.(step);
    if (step < toolSteps) {
      const toolName = options.park && step === toolSteps - 1 ? "wait_for_work" : "work";
      return {
        content: [{ type: "tool-call" as const, toolName, toolCallId: `call-${step}`, input: "{}" }],
        finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
      };
    }
    return {
      content: [{ type: "text" as const, text: "done" }],
      finishReason: { unified: "stop" as const, raw: "stop" },
    };
  };
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => ({ ...(await reply(prompt)), usage, warnings: [] }),
    doStream: async ({ prompt }) => {
      const { content, finishReason } = await reply(prompt);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of content) {
              if (part.type === "tool-call") {
                controller.enqueue(part);
              } else {
                controller.enqueue({ type: "text-start", id: "text" });
                controller.enqueue({ type: "text-delta", id: "text", delta: part.text });
                controller.enqueue({ type: "text-end", id: "text" });
              }
            }
            controller.enqueue({ type: "finish", finishReason, usage });
            controller.close();
          }
        }),
      };
    },
  });
  const sessionLog = inMemorySessionLog();
  const harness = createHarness({
    host: virtualHost(), model, sessionLog, runtime: { bash: false },
    tools: {
      work: tool({ inputSchema: z.object({}), execute: async () => "worked" }),
      wait_for_work: tool({
        inputSchema: z.object({}),
        execute: async () => createParkedToolResult({ continuationId: "park-test", pending: { taskIds: ["task-test"] } }),
      }),
    },
  });
  return { harness, sessionLog, requests };
}

function conversation(messages: readonly { role: string; content: unknown }[]): string[] {
  return messages.flatMap(({ role, content }) => {
    if (role === "user" && typeof content === "string") return [`user:${content}`];
    if (!Array.isArray(content)) return [];
    return content.flatMap((part: { type: string; text?: string; toolCallId?: string }) => {
      if (role === "user" && part.type === "text") return [`user:${part.text}`];
      if (role === "assistant" && part.type === "tool-call") return [`call:${part.toolCallId}`];
      if (role === "tool" && part.type === "tool-result") return [`result:${part.toolCallId}`];
      return [];
    });
  });
}

function expectedRequest(step: number, arrivals: ReadonlyMap<number, string>): string[] {
  const messages = ["user:initial"];
  for (let i = 0; i <= step; i++) {
    if (i > 0) messages.push(`call:call-${i - 1}`, `result:call-${i - 1}`);
    const arrival = arrivals.get(i);
    if (arrival !== undefined) messages.push(`user:${arrival}`);
  }
  return messages;
}

function inboxForSteps(arrivals: ReadonlyMap<number, string>): HarnessInbox {
  return {
    take: (step) => {
      const arrival = arrivals.get(step!.stepNumber);
      return arrival === undefined ? [] : [arrival];
    },
  };
}

it.each(modes)("delivers arrivals once through 12 tool calls and preserves completed history (%s)", async (mode) => {
  const { harness, sessionLog, requests } = scriptedHarness(12);
  const arrivals = new Map([[2, "note A"], [4, "note B"], [6, "note C"], [8, "note D"]]);
  const result = await run(mode, {
    harness, prompt: "initial", runId: "complete-run", inbox: inboxForSteps(arrivals),
  });
  expect(result.status).toBe("completed");
  const expected = Array.from({ length: 13 }, (_, step) => expectedRequest(step, arrivals));
  expect(requests).toEqual(expected);

  const events = await sessionLog.priorEvents({ runId: "complete-run" });
  const modelCalls = events.filter((event) => event.type === "harness.model.called");
  expect(modelCalls.map((event) => {
    const request = event.payload?.request as { messages: ModelMessage[] };
    return conversation(request.messages);
  })).toEqual(expected);
  expect(events.at(-1)?.type).toBe("harness.session.completed");
});

it.each(modes)("saves a parked conversation with arrivals in their original positions (%s)", async (mode) => {
  const { harness } = scriptedHarness(3, { park: true });
  const arrivals = new Map([[1, "park note A"], [2, "park note B"]]);
  const result = await run(mode, {
    harness, prompt: "initial", inbox: inboxForSteps(arrivals),
  });
  expect(result).toMatchObject({ status: "parked", continuationId: "park-test" });
  const snapshot = await harness.config.host.durable!.results.getByIdempotencyKey({
    sessionId: result.session.id, idempotencyKey: "parked-turn:park-test",
  });
  expect(snapshot?.record.committedAt).toBeDefined();
  const stored = snapshot!.value as { messages: ModelMessage[] };
  expect(conversation(stored.messages)).toEqual([...expectedRequest(2, arrivals), "call:call-2", "result:call-2"]);
});

it.each(modes)("handles cumulative claims from the caller inbox (%s)", async (mode) => withTempDir(async (dir) => {
  const sessionId = "session", dispatchId = "dispatch", runId = dispatchRunId(sessionId, dispatchId);
  const arrivals = new Map([[1, "identified A"], [3, "identified B"]]);
  const { harness, requests } = scriptedHarness(4, { beforeReply: async (step) => {
    const arrival = arrivals.get(step + 1);
    if (arrival !== undefined) await delivery.ledger.stage(sessionId, dispatchId, `message-${step}`, arrival);
  } });
  const delivery = callerDelivery(harness, dir);
  await delivery.ledger.admit(sessionId, dispatchId, "input");
  const result = await run(mode, {
    harness, session: sessionId, prompt: "initial", runId, inbox: delivery.inbox(sessionId, dispatchId, runId),
  });
  expect(result.status).toBe("completed");
  expect(requests).toEqual(Array.from({ length: 5 }, (_, step) => expectedRequest(step, arrivals)));
  expect(await delivery.ledger.messages(sessionId, dispatchId)).toMatchObject([
    { messageId: "message-0", state: "read", claim: { stepNumber: 1, at: 3 } },
    { messageId: "message-2", state: "read", claim: { stepNumber: 3, at: 8 } },
  ]);
}));

it.each(modes)("restores both first-step claims for completed-response replay (%s)", async (mode) => withTempDir(async (dir) => {
  const sessionId = "session", dispatchId = "dispatch", runId = dispatchRunId(sessionId, dispatchId);
  const { harness, requests } = scriptedHarness(0);
  const delivery = callerDelivery(harness, dir);
  await delivery.ledger.admit(sessionId, dispatchId, "input");
  await delivery.ledger.stage(sessionId, dispatchId, "first", "replay note A");
  await delivery.ledger.stage(sessionId, dispatchId, "second", "replay note B");
  const runTurn = () => run(mode, {
    harness, session: sessionId, prompt: "initial", runId, inbox: delivery.inbox(sessionId, dispatchId, runId),
  });
  expect((await runTurn()).status).toBe("completed");
  expect((await runTurn()).status).toBe("completed");
  expect(requests).toEqual([["user:initial", "user:replay note A", "user:replay note B"]]);
}));
