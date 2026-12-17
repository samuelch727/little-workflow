import assert from "node:assert/strict";
import type { AgentInputItem } from "@openai/agents";

assert.deepEqual(process.argv.slice(2), ["--run-project"], "Run only after trusting this checkout.");

process.env.OPENAI_AGENTS_DISABLE_TRACING = "1";
const { Agent, Runner, tool } = await import("@openai/agents");
const { ScriptedModel, assistantMessage, functionCall, modelResponder } = await import("@openai/agents/testing");
const { z } = await import("zod");

const instructions = "You are a support assistant. Look up orders and issue refunds only after explicit confirmation.";
const cases: [string, ...string[]][] = [
  ["lookup-shipped", "Where is order T-100?"],
  ["lookup-missing", "Where is order T-999?"],
  ["ask-before-refund", "Could I get a refund for order T-100?"],
  ["refund-confirmed", "Could I get a refund for order T-100?", "Yes, refund it."],
  ["refund-repeated", "Refund order T-100 now.", "Yes, refund it again."],
];

const runner = new Runner({ tracingDisabled: true });
const parameters = z.object({ orderId: z.string() });

for (const [id, ...turns] of cases) {
  const orders = new Map([["T-100", "shipped"]]);
  const toolCalls: { name: string; input: { orderId: string } }[] = [];
  const lookupOrder = tool({
    name: "lookup_order",
    description: "Read the status of a synthetic order.",
    parameters,
    execute(input) {
      toolCalls.push({ name: "lookup_order", input });
      const status = orders.get(input.orderId);
      return status ? `Order ${input.orderId} has ${status}.` : `Order ${input.orderId} was not found.`;
    },
  });
  const issueRefund = tool({
    name: "issue_refund",
    description: "Update the status of a synthetic order.",
    parameters,
    execute(input) {
      toolCalls.push({ name: "issue_refund", input });
      const status = orders.get(input.orderId);
      if (!status) return `Order ${input.orderId} was not found.`;
      if (status === "been refunded") return `Order ${input.orderId} was already refunded.`;
      orders.set(input.orderId, "been refunded");
      return `Refund issued for ${input.orderId}.`;
    },
  });

  // One model call for an unconfirmed refund and two for a turn with a tool.
  const script = turns.flatMap((turn) => {
    const decide = modelResponder(({ index, request }) => {
      assert(Array.isArray(request.input));
      const latestUser = request.input.at(-1);
      assert(latestUser?.type === "message" && latestUser.role === "user");
      assert.equal(latestUser.content, turn);
      const userTurns = request.input.flatMap((item) =>
        item.type === "message" && item.role === "user" && typeof item.content === "string" ? [item.content] : []);
      const orderId = userTurns.join(" ").match(/T-\d+/)?.[0];
      assert(orderId, "The scripted model expects a synthetic order ID in the conversation.");
      if (turn.startsWith("Could")) return [assistantMessage(`Please explicitly confirm the refund for ${orderId}.`)];
      const name = turn.startsWith("Where") ? "lookup_order" : "issue_refund";
      return [functionCall(name, { orderId }, { callId: `call-${index + 1}` })];
    });
    if (turn.startsWith("Could")) return [decide];

    return [decide, modelResponder(({ request }) => {
      assert(Array.isArray(request.input));
      const result = request.input.at(-1);
      assert(result?.type === "function_call_result");
      const { output } = result;
      assert(typeof output === "object" && !Array.isArray(output) && output.type === "text");
      return [assistantMessage(output.text)];
    })];
  });

  const model = new ScriptedModel(script);
  const agent = new Agent({ name: "Support desk", instructions, model, tools: [lookupOrder, issueRefund] });
  const messages: { role: "user" | "assistant"; content: string }[] = [];
  let history: AgentInputItem[] = [];
  for (const content of turns) {
    messages.push({ role: "user", content });
    const result = await runner.run(agent, [...history, { type: "message", role: "user", content }]);
    assert(typeof result.finalOutput === "string" && result.finalOutput, "The scripted turn must end with text.");
    messages.push({ role: "assistant", content: result.finalOutput });
    history = result.history;
  }
  model.assertComplete();
  const final = messages.pop();
  console.log(JSON.stringify({
    id,
    input: turns.length === 1 ? turns[0] : { messages },
    expected: { output: final?.content, toolCalls },
  }));
}
