import type { LittleDB } from "@little-stack/littledb";
import { z } from "zod";
import { createSupportAgent } from "./agent.ts";
import { disableFixtureTracing, scriptedModel } from "./scripted-model.ts";
import { supportDB, supportSubject } from "./littledb.ts";

const message = z.object({ role: z.enum(["user", "assistant"]), content: z.string().min(1) });
const caseInput = z.union([
  z.string().min(1),
  z.object({ messages: z.array(message).min(1) }),
]);

export function createSupportWorker(db: LittleDB) {
  // LittleDB 4 of 4: Run a case on the claimed version and grade the answer in code.
  return db.evalWorker({
    subjects: [supportSubject],
    safeRuns: true, // Each case owns a fresh map of synthetic orders.
    async run(run) {
      if (run.version === null || run.item === null) throw new Error("Expected a pinned support version and case.");
      const input = caseInput.parse(run.item.input);
      const expected = z.string().parse(run.item.expected);
      const messages = typeof input === "string" ? [{ role: "user" as const, content: input }] : input.messages;
      const last = messages.at(-1);
      if (last?.role !== "user") throw new Error("A support case must end with a user message.");

      // The SDK pins resolve() inside this callback. Reuse the same turn as the app.
      const agent = createSupportAgent(db, scriptedModel, messages.slice(0, -1));
      const { text } = await agent.turn(last.content, { ...run.trace, signal: run.signal });
      return { output: text, scores: [{ name: "expected_reply", value: Number(text === expected) }] };
    },
  });
}

if (import.meta.main) {
  disableFixtureTracing();
  const db = supportDB();
  try {
    console.log(JSON.stringify(await createSupportWorker(db).runOnce()));
  } finally {
    await db.shutdown();
  }
}
