import { runWorkflow } from "@little-stack/workflow";
import type { LittleDB } from "@little-stack/littledb";
import { contentSchema } from "../workflows/intake/content.ts";
import { grade } from "../workflows/intake/grade.ts";
import { buildIntake, inputSchema, subject, type IntakeModels } from "../workflows/intake/workflow.ts";
import type { Accounts } from "../workflows/intake/validate.ts";
import { connect, modelSet } from "./littledb.ts";
import { isolatedData, isolatedWorld, readSeeds } from "./world.ts";

export function intakeWorker(db: LittleDB, models: IntakeModels, seed: Accounts) {
  return db.workflowEvalWorker({
    workflow: subject,
    // A new memory-only filesystem owns the workflow log, ledger and review list for each claim.
    world: () => isolatedWorld(seed).world,
    safeRuns: true,
    run: ({ content, input, world, signal }) => {
      const item = inputSchema.parse(input);
      if (item.text === null) throw new Error("The eval case must supply fictional invoice text.");
      if (!world.files) throw new Error("An eval run needs its own in-memory filesystem.");
      const workflow = buildIntake(contentSchema.parse(content), models, isolatedData(world.files, seed));
      return runWorkflow(workflow, item, { world, signal });
    },
    grade: ({ output, expected }) => grade(output, expected),
  });
}

async function main() {
  const db = connect();
  if (db.offline) throw new Error("Set LITTLEDB_URL and the ingest/read key before starting the worker.");
  try {
    const worker = intakeWorker(db, await modelSet(false), await readSeeds());
    let stopping: Promise<void> | undefined;
    const stop = () => { stopping ??= worker.stop(); };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    console.log("Waiting for workflow:intake experiments.");
    try {
      await worker.start();
    } finally {
      process.removeListener("SIGINT", stop);
      process.removeListener("SIGTERM", stop);
      await (stopping ?? worker.stop());
    }
  } finally {
    await db.shutdown();
  }
}

if (import.meta.main) await main();
