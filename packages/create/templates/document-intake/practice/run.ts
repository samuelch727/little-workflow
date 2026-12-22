import { readScenarios, runPractice } from "@little-stack/littledb/practice";
import { z } from "zod";
import { connect, modelSet } from "../src/littledb.ts";
import { intake } from "../src/intake.ts";
import { isolatedWorld, readSeeds } from "../src/world.ts";
import { inputSchema } from "../workflows/intake/workflow.ts";

const scenarioFile = new URL("scenarios.jsonl", import.meta.url);

export async function playPractice(db: ReturnType<typeof connect>, options: { stateDir?: string } = {}) {
  const [scenarios, seed, models] = await Promise.all([readScenarios(scenarioFile), readSeeds(), modelSet(db.offline)]);
  return runPractice({
    db,
    scenarios,
    ...options,
    async send(scenario, session) {
      const text = z.string().parse(scenario.turns[0]);
      const input = inputSchema.parse({ document: scenario.id + ".txt", text });
      const { world, data } = isolatedWorld(seed);
      const result = await intake(db, models, input, world, data, { sessionId: session.sessionId, userId: scenario.user });
      return { sessionId: session.sessionId, ...result };
    },
  });
}

if (import.meta.main) {
  const db = connect();
  try {
    await playPractice(db);
  } finally {
    await db.shutdown();
  }
}
