import { MockLanguageModelV3 } from "ai/test";
import type { Invoice } from "../workflows/intake/validate.ts";

export function fixtureRecord(text: string, useLetterhead: boolean): Invoice {
  function field(name: string): string {
    const line = text.split("\n").find(value => value.startsWith(name + ": "));
    if (!line) throw new Error("The model fixture is missing " + name);
    return line.slice(name.length + 2);
  }
  if (!text.startsWith("Pebble Bikes | FICTIONAL INVOICE\n")) throw new Error("Expected a fictional Pebble Bikes invoice.");
  const [first, second, year] = field("Date").split("/");
  const dayFirst = useLetterhead && ["FR", "NL"].includes(field("Country"));
  return {
    supplier: field("Supplier"),
    invoiceNumber: field("Invoice"),
    invoiceDate: dayFirst ? `${year}-${second}-${first}` : `${year}-${first}-${second}`,
    currency: field("Currency"),
    net: Number(field("Net")),
    tax: Number(field("Tax")),
    total: Number(field("Total")),
    poNumber: field("PO"),
    lines: text.split("\n").filter(line => line.startsWith("Line: ")).map(line => {
      const [description = "", quantity, amount] = line.slice(6).split(" | ");
      return { description, quantity: Number(quantity), amount: Number(amount) };
    }),
  };
}

export function mockModel(inbox: Record<string, Invoice>) {
  const response = (prompt: Parameters<MockLanguageModelV3["doGenerate"]>[0]["prompt"]) => {
    const message = prompt.flatMap(part => part.role === "user" ? part.content : [])
      .find(part => part.type === "text" && part.text.includes("Pebble Bikes | FICTIONAL INVOICE"));
    if (message?.type !== "text") throw new Error("No fictional invoice in the extraction request.");
    const marker = "Pebble Bikes | FICTIONAL INVOICE";
    const start = message.text.indexOf(marker);
    const text = message.text.slice(start);
    const useLetterhead = /day first|day-first|country on the letterhead/iu.test(message.text.slice(0, start));
    const record = fixtureRecord(text, useLetterhead);
    return JSON.stringify(useLetterhead ? record : inbox[record.invoiceNumber] ?? record);
  };
  const usage = { inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } };
  const finishReason = { unified: "stop", raw: "stop" } as const;
  return new MockLanguageModelV3({
    modelId: "fictional-invoice-mock",
    doGenerate: async ({ prompt }) => ({
      content: [{ type: "text", text: response(prompt) }],
      finishReason, usage, warnings: [],
    }),
    doStream: async ({ prompt }) => {
      const text = response(prompt);
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "invoice" });
            controller.enqueue({ type: "text-delta", id: "invoice", delta: text });
            controller.enqueue({ type: "text-end", id: "invoice" });
            controller.enqueue({ type: "finish", finishReason, usage });
            controller.close();
          },
        }),
      };
    },
  });
}
