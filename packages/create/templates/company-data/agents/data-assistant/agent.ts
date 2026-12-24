import { defaultSettingsMiddleware, wrapLanguageModel, type LanguageModel } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createHarness, localHost } from "@little-stack/harness";
import type { LittleDB } from "@little-stack/littledb";
import { createModelResolver } from "@little-stack/littledb/models";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { offlineModel } from "../../src/mock-model";
import { staffFor, type StaffContext } from "./access";
import { show_chart } from "./tools/chart";
import { query_people } from "./tools/people";
import { query_sales } from "./tools/sales";

const directory = join(process.cwd(), "agents", "data-assistant");
const system = readFileSync(join(directory, "instructions.md"), "utf8");

/** LittleDB credits never store a reply at OpenAI, so each call sends the chat so far in full. */
const openaiProvider = (settings: Parameters<typeof createOpenAI>[0]) => (id: string) => wrapLanguageModel({
  model: createOpenAI(settings)(id),
  middleware: defaultSettingsMiddleware({ settings: { providerOptions: { openai: { store: false } } } }),
});

export function createAssistant(client: LittleDB & { readonly offline?: boolean }, dataDir = ".little-harness/company-data") {
  const sample = offlineModel();
  const models: Record<string, LanguageModel> = { sample };
  const url = process.env.COMPANY_DATA_GATEWAY_URL;
  const apiKey = process.env.COMPANY_DATA_GATEWAY_KEY;
  const gateway = !client.offline && url && apiKey ? { baseURL: url, apiKey } : undefined;
  const resolveModel = createModelResolver<LanguageModel>({
    providers: { openai: openaiProvider },
    keys: {},
    credits: gateway,
  });
  const slot = gateway ? "openai/gpt-6.2-sol" : "sample";
  // Without this, a turn that can't reach LittleDB would get the stand-in model's canned answer.
  const model = gateway ? resolveModel({ id: slot, paidBy: "credits", source: "agent" }) : sample;
  const managed = client.managedHarness({
    slug: "data-assistant",
    bootstrap: { system, model: slot },
    schema: z.object({ system: z.string().min(1), model: z.string().optional() }),
    models,
    resolveModel,
    trace: { userId: ({ extraBody }: { extraBody?: StaffContext }) => staffFor(extraBody)?.alias },
  });
  const harness = createHarness({
    host: localHost<StaffContext>({ dataDir }),
    model,
    system,
    tools: { query_people, query_sales, show_chart },
    runtime: { bash: false },
    toolResultSpooling: false,
    skills: ["people-data", "sales-data"].map(name => join(directory, "skills", name)),
    turnOptions: managed.turnOptions,
    memory: client.memory.layers<StaffContext>({
      keys: ({ extraBody }) => {
        const person = staffFor(extraBody);
        return { person: person?.alias, team: person?.team };
      },
      roles: ({ extraBody }) => {
        const person = staffFor(extraBody);
        return person ? [person.role] : [];
      },
    }),
    trace: { content: { previewBytes: 16_384 } },
  });
  return { harness, managed };
}
