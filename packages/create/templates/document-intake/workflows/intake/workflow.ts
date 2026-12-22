import { tool, type LanguageModel } from "ai";
import { defineWorkflow, model, output } from "@little-stack/workflow";
import { z } from "zod";
import { contentSchema, modelSlot, type IntakeContent } from "./content.ts";
import { invoiceSchema, resultSchema, validate, type Accounts, type IntakeResult } from "./validate.ts";

export const subject = "intake";
export const inputSchema = z.object({ document: z.string().min(1).max(100), text: z.string().max(8000).nullable() });
export type IntakeInput = z.infer<typeof inputSchema>;
export type IntakeModels = Record<z.infer<typeof modelSlot>, LanguageModel>;
export type IntakeWorld = {
  readDocument(document: string): Promise<string>;
  accounts(): Promise<Accounts>;
  save(result: IntakeResult): Promise<void>;
};

const { schema: invoiceShape } = output.object({ schema: invoiceSchema });

export function buildIntake(content: IntakeContent, models: IntakeModels, world: IntakeWorld) {
  const config = contentSchema.parse(content);
  return defineWorkflow({
    id: subject,
    input: inputSchema,
    output: resultSchema,
    models: modelSlot.options.map(id => model(models[id], { id })),
    tools: {
      read: tool({
        description: "Read a fictional invoice.",
        inputSchema,
        execute: async ({ document, text }) => {
          const invoice = text ?? await world.readDocument(document);
          if (!invoice.startsWith("Pebble Bikes | FICTIONAL INVOICE\n") || invoice.length > 8000) {
            throw new Error("Use a fictional Pebble Bikes invoice from this example.");
          }
          return invoice;
        },
      }),
      validate: tool({
        description: "Check the invoice against the suppliers, orders and ledger.",
        inputSchema: invoiceSchema,
        execute: async record => validate(record, await world.accounts()),
      }),
      record: tool({
        description: "Write the result to the ledger or review list.",
        inputSchema: resultSchema,
        execute: async result => {
          await world.save(result);
          return result;
        },
      }),
    },
    plan: {
      steps: [
        { id: "read", uses: "tool.call", with: { tool: "read", args: "{{ input }}" }, output: { mode: "text" } },
        {
          id: "extract", uses: "ai.generate", needs: ["read"], input: "{{ steps.read.output }}",
          with: { ...config.steps.extract, maxOutputTokens: 4096 },
          output: { mode: "object", schema: invoiceShape },
        },
        {
          id: "validate", uses: "tool.call", needs: ["extract"],
          with: { tool: "validate", args: "{{ steps.extract.output }}" }, output: { mode: "json", schema: true },
        },
        {
          id: "record", uses: "tool.call", needs: ["validate"],
          with: { tool: "record", args: "{{ steps.validate.output }}" }, output: { mode: "json", schema: true },
        },
      ],
    },
  });
}
