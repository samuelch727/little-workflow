import { runWorkflow, type World } from "@little-stack/workflow";
import { runTraceId, type LittleDB } from "@little-stack/littledb";
import { connect, modelSet, prepareIntake } from "./littledb.ts";
import { isolatedWorld, readSeeds, withLocalWorld } from "./world.ts";
import { resultSchema } from "../workflows/intake/validate.ts";
import { buildIntake, type IntakeInput, type IntakeModels, type IntakeWorld } from "../workflows/intake/workflow.ts";

export async function intake(
  db: LittleDB, models: IntakeModels, input: IntakeInput, world: World, data: IntakeWorld,
  trace?: { sessionId: string; userId: string },
) {
  const run = await prepareIntake(db, models, data, trace);
  const result = await runWorkflow(buildIntake(run.content, models, data), input, { world: run.world(world) });
  // Feedback and outcomes require the trace to have arrived first.
  await db.flush();
  return { output: resultSchema.parse(result.output), traceId: runTraceId(result.runId) };
}

async function main(args: string[]) {
  const [argument] = args;
  if (args.length !== 1 || !argument || (argument !== "--register" && !/^world\/inbox\/inv-\d{4}\.txt$/u.test(argument))) {
    throw new Error("Usage: npm run intake -- world/inbox/inv-0007.txt");
  }
  const db = connect();
  try {
    const seed = await readSeeds();
    if (argument === "--register") {
      if (db.offline) throw new Error("Set LITTLEDB_URL and the ingest/read key before registering workflow:intake.");
      const { data } = isolatedWorld(seed);
      const run = await prepareIntake(db, await modelSet(true), data);
      if (run.resolution.fallback || !run.version.subjectId || !run.version.versionId) {
        throw new Error("LittleDB did not confirm registration. Check the project URL and ingest/read key.");
      }
      console.log("Registered workflow:intake.");
    } else {
      const models = await modelSet(db.offline);
      const input = { document: argument.slice("world/inbox/".length), text: null };
      const result = await withLocalWorld(seed, (world, data) => intake(db, models, input, world, data));
      console.log(JSON.stringify(result, null, 2));
    }
  } finally {
    await db.shutdown();
  }
}

if (import.meta.main) {
  await main(process.argv.slice(2));
}
