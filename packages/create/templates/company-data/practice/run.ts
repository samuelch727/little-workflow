import type { LittleDB } from "@little-stack/littledb";
import { harnessSender, readScenarios, runPractice } from "@little-stack/littledb/practice";
import { pathToFileURL } from "node:url";
import { paramsSchema, staffFor } from "../agents/data-assistant/access";
import { createAssistant } from "../agents/data-assistant/agent";
import { createDB } from "../src/db";
import { loadLocalEnv } from "../src/env";

export async function playPractice(db: LittleDB, options: { stateDir?: string; dataDir?: string } = {}) {
  const scenarios = await readScenarios(new URL("./scenarios.jsonl", import.meta.url));
  for (const scenario of scenarios) {
    const parsed = paramsSchema.safeParse(scenario.params);
    const person = parsed.success ? staffFor({ params: parsed.data }) : undefined;
    if (!person || person.alias !== scenario.user) {
      throw new Error(`Practice scenario ${scenario.id} must name its own fictional staff member.`);
    }
  }
  const { harness, managed } = createAssistant(db, options.dataDir);
  if (!managed.tracer) throw new Error("The practice sender needs the assistant's tracer.");
  return runPractice({ db, scenarios, send: harnessSender({ harness, tracer: managed.tracer }), stateDir: options.stateDir });
}

async function main() {
  loadLocalEnv();
  const db = createDB();
  try {
    await playPractice(db);
  } finally {
    await db.shutdown();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
