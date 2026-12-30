import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { littleDBFromEnv } from "@little-stack/littledb";
import { managedAgentSender, readScenarios, runPractice } from "@little-stack/littledb/practice";
import { numbersIn } from "./facts.ts";
import { offlineSender } from "./offline.ts";

// The app starts this too, for the setup guide, and then hears how far it is.
const onProgress = (finished: number, of: number) => void process.send?.({ finished, of });
process.on("disconnect", () => process.exit());

const db = littleDBFromEnv();
const scenarios = await readScenarios(new URL("./scenarios.jsonl", import.meta.url));

if (db.offline) {
  const dataDir = await mkdtemp(join(tmpdir(), "assistant-practice-"));
  try {
    await runPractice({ db, scenarios, send: await offlineSender(dataDir) });
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
} else {
  const { NEXT_PUBLIC_AGENT_URL: url, LITTLEDB_USER_SECRET: userSecret, LITTLEDB_PRACTICE_URL: authorizedTestUrl } = process.env;
  if (!url || !userSecret || !authorizedTestUrl) {
    throw new Error("Set NEXT_PUBLIC_AGENT_URL and LITTLEDB_USER_SECRET, and put the same address in LITTLEDB_PRACTICE_URL to allow practice there.");
  }
  const runId = process.argv[2] ?? new Date().toISOString();
  console.log(`If this run breaks off, go on with: npm run practice -- ${runId}`);
  await runPractice({
    db, scenarios, runId, onProgress, send: managedAgentSender({
      url, authorizedTestUrl, userSecret,
      facts: ({ messages }) => ({ numbers: numbersIn(textOf(messages.at(-1)?.parts ?? [])) }),
    }),
  });
}
process.disconnect?.();

function textOf(parts: readonly unknown[]) {
  return parts.flatMap(part => part && typeof part === "object" && "text" in part && "type" in part && part.type === "text" ? [String(part.text)] : []).join(" ");
}
