import { createOpenAI } from "@ai-sdk/openai";
import { littleDBFromEnv, type LittleDB } from "@little-stack/littledb";
import { readFile } from "node:fs/promises";
import { bootstrap, contentSchema, type IntakeContent } from "../workflows/intake/content.ts";
import type { Invoice } from "../workflows/intake/validate.ts";
import { buildIntake, subject, type IntakeModels, type IntakeWorld } from "../workflows/intake/workflow.ts";
import { mockModel } from "./mock-model.ts";

export function connect() {
  return littleDBFromEnv();
}

export async function modelSet(offline: boolean): Promise<IntakeModels> {
  if (offline) {
    const canned = JSON.parse(await readFile(new URL("../world/mock-records.json", import.meta.url), "utf8")) as Record<string, Invoice>;
    const mock = mockModel(canned);
    return { fast: mock, careful: mock };
  }

  const root = process.env.LITTLEDB_GATEWAY_URL;
  const apiKey = process.env.LITTLEDB_GATEWAY_KEY;
  if (!root || !apiKey) throw new Error("Set LITTLEDB_GATEWAY_URL and LITTLEDB_GATEWAY_KEY. `npx littledb gateway-keys create --label intake` prints both.");
  const url = new URL(root);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      url.pathname.replace(/\/$/u, "") !== "/v1/gateway") {
    throw new Error("Use the approved HTTPS Agents gateway URL ending in /v1/gateway.");
  }
  const openai = createOpenAI({
    apiKey,
    baseURL: `${url.origin}/v1/gateway/openai`,
    headers: { "x-littledb-paid-by": "credits" },
    fetch: (input, init) => fetch(input, { ...init, redirect: "error" }),
  });
  return { fast: openai.responses("gpt-6.2-sol"), careful: openai.responses("gpt-6.2-astra") };
}

export function prepareIntake(db: LittleDB, models: IntakeModels, data: IntakeWorld, trace?: { sessionId: string; userId: string }) {
  return db.managedWorkflow<IntakeContent>({
    slug: subject,
    bootstrap,
    schema: contentSchema,
    workflow: buildIntake(bootstrap, models, data),
    trace,
  }).prepare({ stickyKey: trace?.sessionId });
}
