import { caseMessages, type LittleDB } from "@little-stack/littledb";
import { z } from "zod";
import { createSupportAgent, installSupportTracing } from "./agent.ts";
import { scriptedModel } from "./scripted-model.ts";
import { supportDB, supportSubject } from "./littledb.ts";

export function createSupportWorker(db: LittleDB) {
  // LittleDB 4 of 4: Run a case on the claimed version and grade the answer in code.
  return db.evalWorker({
    subjects: [supportSubject],
    safeRuns: true, // Each case owns a fresh map of synthetic orders.
    async run(run) {
      if (run.version === null || run.item === null) throw new Error("Expected a pinned support version and case.");
      const expected = z.string().parse(run.item.expected);
      const messages = caseMessages(run.item.input);
      const question = messages.pop()!; // A case always ends with the person's message.

      // The SDK pins resolve() inside this callback. Reuse the same turn as the app.
      const agent = createSupportAgent(db, scriptedModel, messages);
      const { text } = await agent.turn(question.content, { ...run.trace, signal: run.signal });
      return { output: text, scores: [{ name: "expected_reply", value: Number(text === expected) }] };
    },
  });
}

if (import.meta.main) {
  installSupportTracing();
  const db = supportDB();
  try {
    console.log(JSON.stringify(await createSupportWorker(db).runOnce()));
  } finally {
    await db.shutdown();
  }
}
