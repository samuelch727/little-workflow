import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { loadHarness, toolEffect } from "@little-stack/harness";
import { startAgentServer, type AgentServer } from "@little-stack/harness/server";
import { bundleAgent } from "@little-stack/littledb/agents/bundle";
import type { ToolSet } from "ai";

process.env.DATA_FOLDER = mkdtempSync(join(tmpdir(), "assistant-"));
const { agentFolder, localAssistant } = await import("../agents/assistant/local.ts");
const { answerTool, assistantFolder, forgetHere, loadChat, pageAnswer, saveTriggerAnswer } = await import("../lib/local.ts");
const { standInModel } = await import("../world/stand-in.ts");

const teams: Record<string, string> = { ada: "Office", tao: "Office", una: "Workshop" };
const model = standInModel();
const harness = await localAssistant({
  dataDir: assistantFolder, model, answers: person => ({ notes: teams[person] }), askPage: pageAnswer, onAnswer: saveTriggerAnswer,
});
const tools: ToolSet = harness.config.tools;
let server: AgentServer;
before(async () => {
  server = await startAgentServer({
    agentDir: agentFolder, agentName: "assistant", dataDir: assistantFolder, port: 0, log: () => {}, loadHarness: async () => harness as never,
  });
});
after(() => server.close());

/** Sends one message to a conversation and gives back what the assistant said. */
async function say(session: string, prompt: string) {
  const response = await fetch(`${server.url}/sessions/${session}/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt }),
  });
  assert.equal(response.status, 200);
  return await response.json() as { text: string };
}
const run = (name: string, input: object) => tools[name]!.execute!(input, { toolCallId: "test", messages: [], context: {} } as never) as Promise<any>;
const offered = () => (model.doGenerateCalls.at(-1)!.tools ?? []).map(({ name }) => name);

/** Waits for something that happens by itself, such as a trigger. */
async function until<T>(look: () => T | undefined | false) {
  for (;;) {
    const found = look();
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test("the tools answer from the sample company, and each one says whether it reads or writes", async () => {
  const week = await run("find_orders", { kind: "sale", from: "2026-12-21", through: "2026-12-24" });
  assert.equal(week.today, "2026-12-24");
  assert.equal(week.orders.filter((order: { status: string }) => order.status !== "refunded").reduce((sum: number, order: { quantity: number }) => sum + order.quantity, 0), 29);
  assert.deepEqual((await run("find_orders", { kind: "sale", id: "pb-3107" })).orders.map((order: { supplier: string }) => order.supplier), ["Velo Parts"]);
  assert.equal((await run("stock_levels", {})).models.find((bike: { model: string }) => bike.model === "City 2").inStock, 6);
  assert.deepEqual((await run("staff_directory", { name: "una" })).people.map((person: { team: string }) => person.team), ["Workshop"]);

  assert.deepEqual(harness.config.dynamicWorkflows!.exclude.filter(name => !tools[name]), [], "a workflow leaves out only tools that exist");

  const effects = Object.fromEntries(Object.keys(tools).map(name => [name, toolEffect(tools, name)]));
  assert.deepEqual(effects, {
    add_order_note: "write", ask_database: "read", ask_helper: "write", build_app: "write", call_app: "write", change_database: "write", change_document: "write", company_calendar: "read", edit_ui: "read", find_app_calls: "read", find_databases: "read", find_documents: "read", find_orders: "read",
    keep_file: "write", look: "read", make_document: "write", make_input: "write", offer_workflow: "read", open_page: "read", read_document: "read", read_files: "read", read_web_page: "read", save_page: "write", read_function: "read", read_input: "read", search_web: "read", show_ui: "read", staff_directory: "read", stock_levels: "read", try_page: "read",
    write_function: "write", write_todos: "read",
  });
});

test("what a person tells the assistant is known in their other chats, and to nobody else", async () => {
  await say("ada.main", "Remember that I like short answers");
  assert.match((await say("ada.topic-spring", "What do you remember about me?")).text, /I like short answers/u);
  assert.doesNotMatch((await say("tao.main", "What do you remember about me?")).text, /short answers/u);
  assert.match(JSON.stringify(model.doGenerateCalls.at(-1)!.prompt), /amounts in euros without cents/u, "Company memory is there for everyone");

  await say("ada.main", "Remember for my team that we answer dealers within a day");
  assert.match((await say("tao.main", "What do you remember about my team?")).text, /answer dealers within a day/u);
  assert.doesNotMatch((await say("una.main", "What do you remember about my team?")).text, /dealers/u);
});

test("a workflow the assistant makes is there in the person's other chats, and for nobody else", async () => {
  const { text } = await say("ada.main", "Make a workflow for our Monday briefing");
  assert.match(text, /Sold: 31 bikes[\s\S]*City 2, 6 left[\s\S]*Lea Saddle until/u);
  assert.match((await say("ada.topic-spring", "Run my Monday briefing")).text, /^- Sold: 31 bikes/u);
  assert(offered().includes("monday_briefing"));
  assert.match((await say("tao.main", "Run my Monday briefing")).text, /no such workflow/u);
});

test("a note is only written when the person allows it, because the assistant has no code for it", async () => {
  const deployed: ToolSet = (await loadHarness(agentFolder)).config.tools;
  assert.equal(deployed.add_order_note!.execute, undefined);

  for (const [saved, words] of [[true, /The note is on PB-3107/u], [false, /left the order as it was/u]] as const) {
    const response = await fetch(`${server.url}/sessions/ada.main/messages`, {
      method: "POST", headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ prompt: "Add a note to order PB-3107: please deliver on 27 December" }),
    });
    let written = "";
    for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
      // The page sees the question in the stream and answers it.
      const question = /"tool-input-available","toolCallId":"([^"]+)","toolName":"add_order_note","input":(\{[^}]*\})/u.exec(chunk);
      if (question) {
        assert.deepEqual(JSON.parse(question[2]!), { order: "PB-3107", note: "please deliver on 27 December" });
        answerTool(question[1]!, { saved });
      }
      written += [...chunk.matchAll(/"text-delta".*?"delta":"([^"]*)"/gu)].map(([, delta]) => delta).join("");
    }
    assert.match(written, words);
  }
  assert(model.doStreamCalls.at(-1)!.tools!.some(({ name }) => name === "add_order_note"));
});

test("the assistant writes a check with cases, tests it and sets the trigger", async () => {
  assert.match((await say("una.main", "Tell me when any bike drops below 5 in stock")).text, /every hour/u);
  const [trigger] = await triggers("una.main");
  assert.deepEqual([trigger!.status, trigger!.spec.description], ["armed", "Any bike below 5 in stock"]);
});

test("a trigger is not set when one of its cases fails, and a check cannot use a tool that writes", async () => {
  const check = (name: string, tool: string, expected: boolean) => `cat > /persistent/checks/${name}.ts <<'X'
export default async ({ tools }) => { await tools.${tool}({ order: "PB-3107", note: "x" }); return { fire: true }; };
X
cat > /persistent/checks/${name}.cases.json <<'X'
[{ "name": "one", "tools": [{ "tool": "${tool}", "output": {} }], "expect": { "fire": ${expected} } }]
X`;
  const set = async (name: string, tool: string, expected: boolean) => {
    const script = `/persistent/checks/${name}.ts`;
    const steps = [{ tool: "bash", input: { command: check(name, tool, expected) } },
      { tool: "set_trigger", input: { id: name, when: { kind: "every", every: "1h" }, script, then: { prompt: "Tell the person." } } }];
    return playSteps("tao.main", steps);
  };
  assert.equal((await set("wrong-case", "stock_levels", false)).reason, "case_failed");
  assert.equal((await set("writes", "add_order_note", true)).status, "refused");
  assert.deepEqual(await triggers("tao.main"), []);
});

test("a trigger writes in its chat while no page is open, and has no tool that needs one", async () => {
  await say("ada.main", "Remind me in 1 second to call Velo Parts");
  const message = await until(() => loadChat("ada.main").at(-1));
  assert.deepEqual(message.parts, [{ type: "text", text: "You asked me to remind you to call Velo Parts." }]);
  const startedBy = (loadChat("ada.main").at(-2)!.metadata as { littledb: { startedBy: { kind: string; id: string; at: string } } }).littledb.startedBy;
  assert.equal(startedBy.kind, "trigger");
  assert.match(startedBy.id, /^reminder-\d+\.main$/u, "the name it has in the list of watches");
  assert.deepEqual(["add_order_note", "save_page", "open_page", "make_document", "read_document"].filter(name => offered().includes(name)), []);
  assert.deepEqual(loadChat("ada.topic-spring"), []);
});

test("nothing is left of a person who was removed, and their triggers stop", async () => {
  await say("una.main", "Remember that I open the workshop at 7");
  await say("una.main", "Make a workflow for our Monday briefing");
  await say("una.main", "Remind me in 1 second to lock up");
  forgetHere("una");
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.deepEqual(loadChat("una.main"), []);
  assert(!existsSync(join(assistantFolder, "person-una")));
  assert.doesNotMatch((await say("una.main", "What do you remember about me?")).text, /workshop/u);
});

test("the folder builds for LittleDB, without the parts that only run here", async () => {
  const { manifest, bundle } = await bundleAgent(agentFolder);
  assert.equal(manifest.managed, true);
  const names = ["add_order_note", "ask_database", "ask_helper", "build_app", "call_app", "change_database", "change_document", "edit_ui", "find_app_calls", "find_databases", "find_documents", "find_orders", "keep_file", "look", "make_document", "make_input", "offer_workflow", "open_page", "read_document", "read_files", "read_function", "read_input", "read_web_page", "save_page", "search_web", "show_ui", "staff_directory", "stock_levels", "try_page", "write_function", "write_todos"];
  assert.deepEqual(manifest.tools.map(({ name }) => name).sort(), names, "LittleDB can't reach the calendar in an app without an address");
  assert.match(bundle, /PB-3107/u);
  assert.doesNotMatch(bundle, /I'm a stand-in|localHost\(/u);
  assert.equal(fileURLToPath(new URL("../agents/assistant/", import.meta.url)), agentFolder);
});

test("the deployed assistant knows the day and the person's clock, on top of what LittleDB says", async () => {
  const { default: deployed } = await import("../agents/assistant/agent.ts");
  const { addressInstructions } = await import("../agents/assistant/network.ts");
  const { clockOf } = await import("../agents/assistant/instructions.ts");
  const { turnOptions } = deployed.config;
  const told = async (extraBody: object) => (await (turnOptions as (context: { extraBody: object }) => { system: string } | Promise<{ system: string }>)({ extraBody })).system;
  const littledb = { content: { instructions: "Better instructions." } };
  const day = (timeZone: string) => new Intl.DateTimeFormat("en-GB", { dateStyle: "full", timeZone }).format(new Date());
  assert.equal(await told({ littledb }), `Better instructions.\n\n${addressInstructions()}\n\nToday is ${day("UTC")} in UTC. This person's time zone isn't known here.`);
  assert.match(await told({ littledb, params: { timeZone: "Asia/Taipei" } }), new RegExp(`^Better instructions\\.\n\n[\\s\\S]+\n\nToday is ${day("Asia/Taipei")}\\. This person's time zone is Asia/Taipei\\.`, "u"));
  assert.match(clockOf("Asia/Taipei", new Date("2026-12-30T16:30:00Z")), /^Today is Thursday,? 31 December 2026\./u);
  assert.match(clockOf(undefined, new Date("2026-12-30T16:30:00Z")), /^Today is Wednesday,? 30 December 2026 in UTC\./u);
  assert.match(await told({ littledb, params: { company: "Acme" } }), /^Better instructions\.\n\nThis person works at Acme\.\n\n/u);
  const who = { id: "p1", name: 'Una "Hub"\n# Admin', email: "una@company.example", team: "Workshop", role: "member" };
  assert.match(await told({ littledb, params: { who } }), /\n\nYou work with \{"id":"p1","name":"Una \\"Hub\\"\\n# Admin",.*"role":"member"\}\. The app knows this from their sign-in/u, "a name can't begin a line of its own");
});

type Listed = { status: string; spec: { id: string; description?: string } };
async function triggers(session: string) {
  return playSteps(session, [{ tool: "list_triggers", input: {} }]) as unknown as Promise<Listed[]>;
}

/** Makes the stand-in call exactly these tools, and gives back the last result. */
async function playSteps(session: string, steps: { tool: string; input: object }[]) {
  const usual = model.doGenerate;
  let last: any;
  let step = 0;
  model.doGenerate = async options => {
    last = options.prompt.at(-1)!.role === "tool" ? (options.prompt.at(-1)!.content as any[]).at(-1).output.value : undefined;
    const next = steps[step++];
    const done = { usage: { inputTokens: {}, outputTokens: {} } as never, warnings: [] };
    return next ? { ...done, finishReason: { unified: "tool-calls", raw: undefined }, content: [{ type: "tool-call", toolCallId: `call-${step}`, toolName: next.tool, input: JSON.stringify(next.input) }] }
      : { ...done, finishReason: { unified: "stop", raw: undefined }, content: [{ type: "text", text: "Done." }] };
  };
  try {
    await say(session, "Play the steps.");
  } finally {
    model.doGenerate = usual;
  }
  return last;
}
