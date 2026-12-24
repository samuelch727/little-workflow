import { generateHarness } from "@little-stack/harness";
import type { PracticeSender } from "@little-stack/littledb/practice";
import { localAssistant } from "../agents/assistant/local.ts";
import { standInModel } from "../world/stand-in.ts";
import { numbersIn } from "./facts.ts";

/** Plays the chats on your computer, with the stand-in model and with memory in `dataDir`. */
export async function offlineSender(dataDir: string): Promise<PracticeSender> {
  const harness = await localAssistant({
    dataDir, model: standInModel(), teamNotes: () => undefined, askPage: async () => ({ saved: false }), onAnswer: () => {},
  });
  return async ({ user, turns }, { sessionId }) => {
    let reply = "";
    for (const prompt of turns) {
      const result = await generateHarness({ harness, session: `${user}.${sessionId}`, prompt });
      if (result.status !== "completed") throw new Error("A practice chat did not finish.");
      reply = result.text;
    }
    return { sessionId, reply, facts: { numbers: numbersIn(reply) } };
  };
}
