import { generateHarness } from "@little-stack/harness";
import type { PracticeSender } from "@little-stack/littledb/practice";
import { readDeskState } from "../agents/desk/state.ts";
import { createDemoDesk } from "../world/demo.ts";
import { decisionFacts } from "./facts.ts";

export function offlinePracticeSender(): PracticeSender {
  const harness = createDemoDesk();
  return async (scenario, { sessionId }) => {
    let reply = "";
    let actions: Awaited<ReturnType<typeof readDeskState>>["actions"] = [];
    for (const prompt of scenario.turns) {
      const result = await generateHarness({ harness, session: sessionId, prompt,
        extraBody: { params: { customerId: scenario.user } } });
      if (result.status !== "completed") throw new Error("The offline practice turn did not finish.");
      reply = result.text;
      actions = (await readDeskState(result.session.files)).actions;
    }
    return { sessionId, reply, facts: decisionFacts(actions, reply) };
  };
}
