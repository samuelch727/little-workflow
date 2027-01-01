import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { startAgentServer, type AgentServer } from "@little-stack/harness/server";
import { agentFolder, localAssistant } from "./agents/assistant/local.ts";
import { addressHere, cannotCall, passesOn, passOn } from "./connect.ts";
import { signAppToken } from "./lib/app-token.ts";
import { answersHere } from "./lib/assistants.ts";
import { company } from "./lib/brand.ts";
import { watchApp } from "./lib/built-apps/watch.ts";
import { db } from "./lib/db.ts";
import { connection } from "./lib/littledb.ts";
import { noteTaught } from "./lib/local-memory.ts";
import { assistantFolder, pageAnswer, saveTriggerAnswer } from "./lib/local.ts";
import { model } from "./model.ts";

// `npm run dev` starts two programs: the app, and beside it the assistant. The assistant has its own,
// because its triggers go on while no page is open. Once it is deployed, LittleDB runs it. Beside the app
// is then `littledb listen`, which passes LittleDB's calls on to the app, so it needs no address on the internet.

const port = process.env.PORT ?? "3000";
const env: NodeJS.ProcessEnv = { ...process.env };
let assistant: AgentServer | undefined;
let line: ChildProcess | undefined;

// Makes the tables before the two programs open the file at the same time.
db();

if (!connection()) {
  const answering = model;
  if (!answering) {
    console.error("No model answers here yet. Put one into model.ts, or run npm start to let LittleDB run the assistant.");
    process.exit(1);
  }
  // Only these two programs know these secrets.
  env.LOCAL_AGENT_TOKEN = randomBytes(32).toString("base64url");
  process.env.APP_TOOL_SECRET = env.APP_TOOL_SECRET = randomBytes(32).toString("base64url");
  process.env.APP_URL = `http://127.0.0.1:${port}`;
  assistant = await startAgentServer({
    agentDir: agentFolder,
    agentName: "assistant",
    dataDir: assistantFolder,
    port: 0,
    token: env.LOCAL_AGENT_TOKEN,
    log: line => { if (/fail|could not/iu.test(line)) console.error(line); },
    loadHarness: () => localAssistant({
      dataDir: assistantFolder,
      company, model: answering,
      answers: answersHere,
      onTaught: noteTaught,
      helpers: person => ({ url: `${process.env.APP_URL}/api/agent`, token: signAppToken(person), here: true }),
      watchApp,
      askPage: pageAnswer,
      onAnswer: saveTriggerAnswer,
    }),
  });
  env.LOCAL_AGENT_URL = assistant.url;
}

const next = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "--hostname", "127.0.0.1", "--port", port], { stdio: "inherit", env });
if (connection() && passesOn(process.env.APP_URL)) void addressHere().then(address => {
  if (address === process.env.APP_URL) line = passOn();
  else console.log(`${cannotCall} Run npm run connect to change that.`);
}, (error: Error) => console.error(`${cannotCall} ${error.message}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => next.kill(signal));
next.on("exit", async code => {
  line?.kill();
  await assistant?.close();
  process.exit(code ?? 0);
});
