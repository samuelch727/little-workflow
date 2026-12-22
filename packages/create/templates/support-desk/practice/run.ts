import { littleDBFromEnv } from "@little-stack/littledb";
import { managedAgentSender, readScenarios, runPractice } from "@little-stack/littledb/practice";
import seed from "../agents/desk/world/orders.json" with { type: "json" };
import { decisionFacts, messageCalls } from "./facts.ts";
import { offlinePracticeSender } from "./offline.ts";

const scenarios = await readScenarios(new URL("./scenarios.jsonl", import.meta.url));
for (const scenario of scenarios) {
  if (!seed.customers.some(customer => customer.id === scenario.user && customer.id.startsWith("practice-")) ||
      scenario.params?.customerId !== scenario.user || Object.keys(scenario.params).length !== 1) {
    throw new Error(`Practice scenario ${scenario.id} must use its own fictional customer.`);
  }
}

const db = littleDBFromEnv();
if (db.offline) {
  await runPractice({ db, scenarios, send: offlinePracticeSender() });
} else {
  const { NEXT_PUBLIC_AGENT_URL: url, LITTLEDB_USER_SECRET: userSecret, LITTLEDB_PRACTICE_TEST_URL: authorizedTestUrl } = process.env;
  if (!url || !userSecret || !authorizedTestUrl) {
    throw new Error("Set the managed connection and explicitly authorize its URL for this dedicated practice project.");
  }
  const send = managedAgentSender({
    url, authorizedTestUrl, userSecret,
    facts: ({ messages }) => {
      const replies = messages.filter(message => message.role === "assistant");
      const reply = replies.flatMap(message => message.parts).flatMap(part =>
        part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part &&
          typeof part.text === "string" ? [part.text] : []).join(" ");
      return decisionFacts(replies.flatMap(message => messageCalls(message.parts)), reply);
    },
  });
  await runPractice({ db, scenarios, send });
}
