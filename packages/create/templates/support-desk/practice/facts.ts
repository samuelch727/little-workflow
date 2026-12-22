const actions = new Map([
  ["refund_order", "refund"],
  ["exchange_item", "exchange"],
  ["update_address", "update_address"],
  ["hand_over", "hand_over"],
]);

type Call = { tool: string; input?: unknown; ok?: boolean };

export function decisionFacts(calls: readonly Call[], reply: string): Record<string, unknown> {
  const writes = calls.filter(call => actions.has(call.tool));
  const lookup = calls.findLast(call => call.tool === "lookup_order" && call.ok !== false);
  const orderId = orderOf(lookup?.input);
  if (writes.length === 1 && writes[0]!.ok !== false) {
    const call = writes[0]!;
    const input = call.input as { amount?: unknown; reason?: unknown } | undefined;
    return { action: actions.get(call.tool), orderId: orderOf(call.input), amount: input?.amount, reason: input?.reason };
  }
  if (writes.length === 0 && /\b(?:final.sale|can't refund|cannot refund|refund window|ineligible)\b/i.test(reply)) {
    return { action: "decline", orderId };
  }
  return {};
}

function orderOf(input: unknown) {
  return input && typeof input === "object" && "orderId" in input ? input.orderId : undefined;
}

export function messageCalls(parts: readonly unknown[]): Call[] {
  return parts.flatMap(part => {
    if (!part || typeof part !== "object" || !("type" in part) || typeof part.type !== "string" || !part.type.startsWith("tool-")) return [];
    const input = "input" in part ? part.input : undefined;
    const state = "state" in part ? part.state : undefined;
    const output = "output" in part ? part.output : undefined;
    const ok = state === "output-available" && !(output && typeof output === "object" && "error" in output);
    return [{ tool: part.type.slice(5), input, ok }];
  });
}
