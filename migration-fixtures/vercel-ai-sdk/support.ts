import assert from "node:assert/strict";
import type { ModelMessage } from "ai";

assert.deepEqual(process.argv.slice(2), ["--run-project"], "Run only after trusting this checkout.");

const { generateText, tool } = await import("ai");
const { MockLanguageModelV4 } = await import("ai/test");
const { z } = await import("zod");

const instructions = "You are a support assistant. Look up orders and issue refunds only after explicit confirmation.";
const cases: [string, ...string[]][] = [
  ["lookup-shipped", "Where is order T-100?"],
  ["lookup-missing", "Where is order T-999?"],
  ["ask-before-refund", "Could I get a refund for order T-100?"],
  ["refund-confirmed", "Could I get a refund for order T-100?", "Yes, refund it."],
  ["refund-repeated", "Refund order T-100 now.", "Yes, refund it again."],
];

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
};
const orderInput = z.object({ orderId: z.string() });

for (const [id, ...turns] of cases) {
  const orders = new Map([["T-100", "shipped"]]);
  const toolCalls: { name: string; input: { orderId: string } }[] = [];

  const tools = {
    lookup_order: tool({
      description: "Read the status of a synthetic order.",
      inputSchema: orderInput,
      execute(input) {
        toolCalls.push({ name: "lookup_order", input });
        const status = orders.get(input.orderId);
        return status ? `Order ${input.orderId} has ${status}.` : `Order ${input.orderId} was not found.`;
      },
    }),
    issue_refund: tool({
      description: "Update the status of a synthetic order.",
      inputSchema: orderInput,
      execute(input) {
        toolCalls.push({ name: "issue_refund", input });
        const status = orders.get(input.orderId);
        if (!status) return `Order ${input.orderId} was not found.`;
        if (status === "been refunded") return `Order ${input.orderId} was already refunded.`;
        orders.set(input.orderId, "been refunded");
        return `Refund issued for ${input.orderId}.`;
      },
    }),
  };

  let callNumber = 0;
  const model = new MockLanguageModelV4({
    async doGenerate({ prompt }) {
      const reply = (text: string) => ({
        content: [{ type: "text" as const, text }],
        finishReason: { unified: "stop" as const, raw: undefined },
        usage,
        warnings: [],
      });
      const last = prompt.at(-1);
      if (last?.role === "tool") {
        const result = last.content.at(-1);
        assert(result?.type === "tool-result" && result.output.type === "text");
        return reply(result.output.value);
      }

      const userTurns = prompt.flatMap((message) => message.role === "user"
        ? message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
        : []);
      const userInput = userTurns.at(-1) ?? "";
      const orderId = userTurns.join(" ").match(/T-\d+/)?.[0];
      assert(orderId, "The scripted model expects a synthetic order ID in the conversation.");
      if (userInput.startsWith("Could")) return reply(`Please explicitly confirm the refund for ${orderId}.`);
      return {
        content: [{
          type: "tool-call",
          toolCallId: `call-${++callNumber}`,
          toolName: userInput.startsWith("Where") ? "lookup_order" : "issue_refund",
          input: JSON.stringify({ orderId }),
        }],
        finishReason: { unified: "tool-calls", raw: undefined },
        usage,
        warnings: [],
      };
    },
  });

  const messages: ModelMessage[] = [];
  for (const content of turns) {
    messages.push({ role: "user", content });
    const { text } = await generateText({
      model,
      instructions,
      tools,
      messages,
      stopWhen: ({ steps }) => steps.at(-1)?.finishReason === "stop",
    });
    assert(text, "The scripted turn must end with text.");
    messages.push({ role: "assistant", content: text });
  }
  const final = messages.pop();
  console.log(JSON.stringify({
    id,
    input: turns.length === 1 ? turns[0] : { messages },
    expected: { output: final?.content, toolCalls },
  }));
}
