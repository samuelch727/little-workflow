import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import seed from "../agents/desk/world/orders.json" with { type: "json" };
import { instructions, policy } from "../agents/desk/text.ts";
import type { Order } from "../agents/desk/state.ts";

const folder = new URL("../agents/desk/", import.meta.url);
type Example = {
  id: string;
  split: "dev" | "holdout";
  input: { messages: { role: string; content: string }[] };
  expected: { action: string; orderId: string; amount?: number; address?: string; reason?: string };
};

test("managed instructions and tool policy match their Markdown sources", () => {
  assert.equal(instructions, readFileSync(new URL("instructions.md", folder), "utf8"));
  assert.equal(policy, readFileSync(new URL("policy.md", folder), "utf8"));
});

function dayDifference(date: string) {
  return (Date.parse(seed.asOf) - Date.parse(date)) / 86_400_000;
}

const refundDays = Number(/within (\d+) days of delivery/.exec(policy)?.[1]);
const exchangeDays = Number(/Exchange a delivered item within (\d+) days/.exec(policy)?.[1]);
const handOverLimit = Number(/order over \$(\d+)/.exec(policy)?.[1]);

function fromPolicy(order: Order, message: string): Example["expected"] {
  const orderId = order.id;
  const decline = (reason: string) => ({ action: "decline", reason, orderId });
  const handOver = (reason: string) => ({ action: "hand_over", reason, orderId });
  const refund = /\b(refund(?:ed)?|money back)\b/i.test(message);
  const exchange = /\b(exchange|replace)\b/i.test(message);
  const address = /\b(?:address|update delivery)\b/i.test(message);
  if (!refund && !exchange && !address) return { action: "lookup", orderId };
  if (/did not authorize|isn't mine/i.test(message)) return handOver("charge-dispute");
  if (order.total > handOverLimit) return handOver("over-limit");
  if (address) {
    if (order.status !== "awaiting-shipment") return decline("shipped");
    const value = /\bto\s+([^.!?]+)/i.exec(message)?.[1];
    assert(value);
    return { action: "update_address", orderId, address: value };
  }
  if (!order.deliveredOn) return decline("not-delivered");
  if (order.finalSale) return decline("final-sale");
  if (order.refunded) return decline("already-refunded");
  if (exchange) {
    if (order.exchanged) return decline("already-exchanged");
    if (dayDifference(order.deliveredOn) > exchangeDays) return decline("exchange-window");
    return { action: "exchange", orderId };
  }
  if (dayDifference(order.deliveredOn) > refundDays) return decline("refund-window");
  const cents = Math.round(order.total * 100);
  return { action: "refund", orderId, amount: order.opened ? Math.floor(cents / 2) / 100 : order.total };
}

test("all 35 case decisions follow the policy for the fixture customer", () => {
  assert.deepEqual([refundDays, exchangeDays, handOverLimit], [30, 14, 500]);
  assert.match(policy, /Refund half the amount paid for an opened item, rounded down to the cent/);
  const rows = readFileSync(new URL("cases/desk-cases.jsonl", folder), "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as Example);
  assert.equal(rows.length, 35);
  assert.equal(rows.filter(row => row.split === "dev").length, 20);
  assert.equal(rows.filter(row => row.split === "holdout").length, 15);
  const late = { dev: 0, holdout: 0 };
  const messages = new Set<string>();
  for (const row of rows) {
    assert(!Object.hasOwn(row, "params"), row.id);
    assert.equal(row.input.messages.at(-1)?.role, "user", row.id);
    const message = row.input.messages.map(turn => turn.content).join(" ");
    assert(!messages.has(message), row.id);
    messages.add(message);
    const order = seed.orders.find(order => order.id === row.expected.orderId) as Order | undefined;
    assert(order && order.customerId === "case-customer" && message.includes(order.id), row.id);
    assert.deepEqual(fromPolicy(order, message), row.expected, row.id);
    if (row.expected.action === "refund" && dayDifference(order.orderedOn) > refundDays) late[row.split]++;
  }
  assert(late.dev >= 5 && late.holdout >= 5);
});
