import { createHarness, virtualHost } from "@little-stack/harness";
import { MockLanguageModelV3 } from "ai/test";
import { managed } from "../agents/desk/agent.ts";
import type { DeskContext, Order } from "../agents/desk/state.ts";
import exchange_item from "../agents/desk/tools/exchange_item.ts";
import hand_over from "../agents/desk/tools/hand_over.ts";
import list_orders from "../agents/desk/tools/list_orders.ts";
import lookup_order from "../agents/desk/tools/lookup_order.ts";
import read_policy from "../agents/desk/tools/read_policy.ts";
import refund_order from "../agents/desk/tools/refund_order.ts";
import update_address from "../agents/desk/tools/update_address.ts";

export const tools = { exchange_item, hand_over, list_orders, lookup_order, read_policy, refund_order, update_address };
type Step = { text: string } | { toolName: keyof typeof tools; input: Record<string, unknown> };
type Part = { type: string; text?: string; toolName?: string; output?: unknown };
type Message = { role: string; content: unknown };

function parts(message: Message | undefined): Part[] {
  if (typeof message?.content === "string") return [{ type: "text", text: message.content }];
  return Array.isArray(message?.content) ? message.content as Part[] : [];
}

function textOf(message: Message | undefined) {
  return parts(message).filter(part => part.type === "text").map(part => part.text).join(" ");
}

function resultOf(part: Part) {
  const output = part.output as { value?: unknown } | undefined;
  return output?.value as { order?: Order; orders?: Order[]; asOf?: string; error?: string; policy?: string } | undefined;
}

function days(asOf: string, date: string) {
  return (Date.parse(asOf) - Date.parse(date)) / 86_400_000;
}

function refundedHalf(total: number) {
  return Math.floor(Math.round(total * 100) / 2) / 100;
}

function decision(prompt: readonly Message[]): Step {
  const lastUser = prompt.findLastIndex(message => message.role === "user");
  const request = textOf(prompt[lastUser]);
  const history = prompt.slice(0, lastUser + 1).filter(message => message.role === "user").map(textOf);
  const orderId = history.join(" ").match(/PB-\d{4}/gi)?.at(-1)?.toUpperCase();
  const results = prompt.slice(lastUser + 1).filter(message => message.role === "tool")
    .flatMap(parts).filter(part => part.type === "tool-result");
  const recent = results.at(-1);
  const refund = /\b(refund|money back|return it)\b/i.test(request);
  const exchange = /\b(exchange|replace)\b/i.test(request);
  const address = /\b(address|update delivery)\b/i.test(request);
  const dispute = /\b(did not authorize|didn't authorize|isn't mine|unauthori[sz]ed|disput)\b/i.test(request);
  const action = refund || exchange || address || dispute;

  if (!recent) {
    if (/\b(policy|unsure)\b/i.test(request)) return { toolName: "read_policy", input: {} };
    if (orderId) return { toolName: "lookup_order", input: { orderId } };
    if (/\b(order|orders)\b/i.test(request) && !action) return { toolName: "list_orders", input: {} };
    return { text: "I’m the simulated Pebble Bikes desk. Enter your order number to check an order or request a return." };
  }

  const result = resultOf(recent);
  if (result?.error) return { text: result.error };
  if (recent.toolName === "read_policy" && !orderId) {
    return { text: "I checked the shop policy. Send your order number and tell me what you’d like to do." };
  }
  if (recent.toolName === "read_policy" && !results.some(part => part.toolName === "lookup_order")) {
    return { toolName: "lookup_order", input: { orderId } };
  }
  if (recent.toolName === "list_orders") {
    return { text: result?.orders?.map(order => `${order.id}: ${order.item} (${order.status})`).join(", ") || "No orders were found." };
  }
  if (recent.toolName === "refund_order") return { text: "I recorded the simulated refund. No money will move." };
  if (recent.toolName === "exchange_item") return { text: "I recorded the simulated exchange. No item will ship." };
  if (recent.toolName === "update_address") return { text: "I recorded the new address for this simulated order." };
  if (recent.toolName === "hand_over") return { text: "I recorded a simulated hand-over. A person would review this request next." };
  const lookup = results.find(part => part.toolName === "lookup_order");
  const order = lookup && resultOf(lookup)?.order;
  const asOf = lookup && resultOf(lookup)?.asOf;
  if (!order || !asOf) return { text: "Order not found." };
  if (!action) return { text: `${order.id}: ${order.item}. Status: ${order.status}.` };
  if (dispute || order.total > 500) {
    return { toolName: "hand_over", input: { orderId, reason: dispute ? "charge-dispute" : "over-limit" } };
  }
  if (address) {
    if (order.status !== "awaiting-shipment") return { text: "I can’t change the address after the order ships." };
    const next = /\bto\s+([^.!?]+)/i.exec(request)?.[1]?.trim();
    return next ? { toolName: "update_address", input: { orderId, address: next } }
      : { text: "What fictional delivery address should I use?" };
  }
  if (!order.deliveredOn) return { text: "This item has not been delivered. Please check again after it arrives." };
  if (order.finalSale) return { text: "This was a final-sale item. I can’t return or exchange it." };
  if (order.refunded) return { text: "This order has already been refunded." };
  if (exchange) {
    if (order.exchanged) return { text: "This order has already been exchanged." };
    return days(asOf, order.deliveredOn) <= 14 ? { toolName: "exchange_item", input: { orderId } }
      : { text: "This order is outside the 14-day exchange window." };
  }
  const system = prompt.filter(message => message.role === "system").map(textOf).join("\n");
  const readPolicy = results.some(part => resultOf(part)?.policy !== undefined);
  const windowStart = readPolicy || /30 days of delivery/i.test(system) ? order.deliveredOn : order.orderedOn;
  if (days(asOf, windowStart) > 30) return { text: "This order is outside the 30-day refund window." };
  return { toolName: "refund_order", input: { orderId, amount: order.opened ? refundedHalf(order.total) : order.total } };
}

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

function response(prompt: readonly Message[]) {
  const step = decision(prompt);
  return "text" in step
    ? { content: [{ type: "text" as const, text: step.text }], finishReason: { unified: "stop" as const, raw: "stop" }, usage, warnings: [] }
    : { content: [{ type: "tool-call" as const, toolCallId: crypto.randomUUID(),
      toolName: step.toolName, input: JSON.stringify(step.input) }],
      finishReason: { unified: "tool-calls" as const, raw: "tool-calls" }, usage, warnings: [] };
}

export function createDemoDesk() {
  const model = new MockLanguageModelV3({
    provider: "pebble-demo",
    modelId: "keyless",
    doGenerate: async ({ prompt }) => response(prompt),
    doStream: async ({ prompt }) => {
      const result = response(prompt);
      return { stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          for (const part of result.content) {
            if (part.type === "text") {
              controller.enqueue({ type: "text-start", id: "reply" });
              controller.enqueue({ type: "text-delta", id: "reply", delta: part.text });
              controller.enqueue({ type: "text-end", id: "reply" });
            } else {
              controller.enqueue(part);
            }
          }
          controller.enqueue({ type: "finish", finishReason: result.finishReason, usage });
          controller.close();
        },
      }) };
    },
  });
  return createHarness<typeof tools, DeskContext>({
    host: virtualHost<DeskContext>(), model, tools,
    turnOptions: ({ extraBody }) => ({ system: extraBody?.littledb?.content?.instructions ?? managed.bootstrap.instructions }),
  });
}
