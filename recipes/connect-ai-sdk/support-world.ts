export type SupportMessage = { role: "user" | "assistant"; content: string };
export type SupportTool = "lookup_order" | "issue_refund";

export const instructions = "You are a support assistant. Look up orders and issue refunds only after explicit confirmation.";
const confirmation = (orderId: string) => "Please explicitly confirm the refund for " + orderId + ".";
const confirmed = /^yes, refund it[.!]?$/iu;

type SupportAction = { text: string; tool?: never } | { tool: SupportTool; orderId: string };

export function decide(input: string, previous?: string): SupportAction {
  const orderId = input.match(/\bT-\d+\b/u)?.[0] ?? previous?.match(/\bT-\d+\b/u)?.[0];
  if (!orderId) return { text: "Please provide a synthetic order ID." };
  if (/\brefund\b/iu.test(input) && !confirmed.test(input)) return { text: confirmation(orderId) };
  const tool: SupportTool = confirmed.test(input) ? "issue_refund" : "lookup_order";
  return { tool, orderId };
}

export function createOrderStore() {
  const orders = new Map([["T-100", "has shipped"], ["T-101", "is processing"], ["T-102", "has been delivered"]]);
  return {
    lookup(orderId: string) {
      const status = orders.get(orderId);
      return status ? "Order " + orderId + " " + status + "." : "Order " + orderId + " was not found.";
    },
    refund(orderId: string, input: string, previous?: string) {
      if (!confirmed.test(input) || previous !== confirmation(orderId)) return confirmation(orderId);
      const status = orders.get(orderId);
      if (!status) return "Order " + orderId + " was not found.";
      if (status === "has been refunded") return "Order " + orderId + " was already refunded.";
      orders.set(orderId, "has been refunded");
      return "Refund issued for " + orderId + ".";
    },
  };
}
