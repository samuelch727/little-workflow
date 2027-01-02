import { readFileSync } from "node:fs";
import { MockLanguageModelV3 } from "ai/test";
import { notInGroups, questionIn } from "../agents/assistant/group.ts";
import { addresses } from "../agents/assistant/network.ts";
import type { Who } from "../agents/assistant/who.ts";
import staff from "../agents/assistant/world/people.json" with { type: "json" };
import { budget, offer, plan, meeting as slidesForMeeting } from "./documents.ts";
import { bikeGame, byCity, customerMap, historyPage, orderPlan, stockPage, weeklySales } from "./drawings.ts";

/**
 * A stand-in for a language model, so the app runs with no keys. It follows the small script in
 * `answer` and calls the same tools a model would. To use a real one, see `dev.ts`.
 * With `slow` it takes the time a model takes to think and to write.
 */
export function standInModel({ slow = false } = {}) {
  const wait = (ms: number) => slow && new Promise(resolve => setTimeout(resolve, ms));
  return new MockLanguageModelV3({
    provider: "stand-in", modelId: "scripted",
    doGenerate: async ({ prompt, tools }) => {
      const step = possible(answer(prompt as Message[]), tools);
      return { content: contents(step), finishReason: finish(step), usage, warnings: [] };
    },
    doStream: async ({ prompt, tools }) => {
      const step = possible(answer(prompt as Message[]), tools);
      return { stream: new ReadableStream({
        async start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          await wait(900);
          controller.enqueue({ type: "reasoning-start", id: "thought" });
          for (const delta of thoughtBefore(step, prompt as Message[]).split(/(?<=\s)/u)) {
            controller.enqueue({ type: "reasoning-delta", id: "thought", delta });
            await wait(30);
          }
          controller.enqueue({ type: "reasoning-end", id: "thought" });
          for (const part of contents(step)) {
            if (part.type === "text") {
              controller.enqueue({ type: "text-start", id: "text" });
              for (const delta of part.text.split(/(?<=\s)/u)) {
                controller.enqueue({ type: "text-delta", id: "text", delta });
                await wait(35);
              }
              controller.enqueue({ type: "text-end", id: "text" });
            } else {
              // A model writes the input of a tool too, so an interface grows on the page.
              const { toolCallId: id, toolName, input } = part;
              controller.enqueue({ type: "tool-input-start", id, toolName });
              for (const delta of input.match(/[\s\S]{1,24}/gu)!) {
                controller.enqueue({ type: "tool-input-delta", id, delta });
                await wait(12);
              }
              controller.enqueue({ type: "tool-input-end", id });
              controller.enqueue(part);
            }
          }
          controller.enqueue({ type: "finish", finishReason: finish(step), usage });
          controller.close();
        },
      }) };
    },
  });
}

type Part = { type: string; text?: string; toolName?: string; output?: { type: string; value: unknown } };
type Message = { role: string; content: string | Part[] };
type Call = { tool: string; input: object };
type Step = string | Call | Call[];

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};
const contents = (step: Step) => typeof step === "string" ? [{ type: "text" as const, text: step }]
  : [step].flat().map(({ tool, input }) => ({ type: "tool-call" as const, toolCallId: crypto.randomUUID(), toolName: tool, input: JSON.stringify(input) }));
const finish = (step: Step) => typeof step === "string" ? { unified: "stop" as const, raw: "stop" } : { unified: "tool-calls" as const, raw: "tool-calls" };

/** What it thinks before it calls a tool. */
const thoughts: Record<string, string> = {
  write_todos: "This takes a few steps, one after the other. I'll write them down first, so they see where I am.",
  find_orders: "They want numbers, so I shouldn't answer from memory. The orders have them: every sale has its day, its bike and its price. "
    + "First I need the right days. A week starts on Monday here, and today is the last day I have data for.\n\nThen I add up the bikes and the euros myself, bike by bike. I'll watch for refunds, because they are in the same list.",
  stock_levels: "This is about the warehouse. What is there changes every day, so I'll look at it now and not trust what I saw before.",
  staff_directory: "The staff directory says who works here, and who is away until when. I'll read it there.",
  company_calendar: "The calendar has this. It belongs to the company, so I only read it.",
  ask_helper: "This has parts that don't need each other: the sales, the stock, the calendar and who is away. One helper for each can work at the same time. I'll wait for all of them and then put it together.",
  show_ui: "A picture says this better than a table. The weeks go from left to right, and the numbers have to stay readable on a phone.",
  make_document: "They want something to keep and to send, so it should be a real document and no text in the chat. I know what belongs in it, so I'll write it part by part.",
  read_document: "I should see what is in it now before I say anything about it.",
  change_document: "I know where that is. I'll change only this, and leave the rest as it is.",
  look: "It's written. Before I say so, I'll look at it once, as they see it.",
  try_page: "People will press this, so I'll use it once myself before I say that it's done.",
  save_page: "They want to keep this, so I'll save it as a page.",
  open_page: "I have to see the page as it is now before I change anything in it.",
  edit_ui: "Only one part has to change. The rest stays as it is.",
  bash: "This is worth keeping. I'll write it down in a few words, so I find it again next time.",
  test_trigger: "Before I rely on this check, I want to see that it is right: once with a bike that is low, and once with enough in stock.",
  set_trigger: "I can't wait here for it. I'll set it up, and then I hear of it at the right moment.",
  write_function: "The page has to go on without me. So I'll write a small function for it, and the page asks that each time somebody opens it.",
  ask_database: "What people entered is in the database of the page. It can count that by itself, so I ask it.",
  change_database: "This changes what people entered. I'll say exactly what, and it waits until they allow it.",
  define_workflow: "They will want this every week. A workflow does the same steps in the same order each time, so I'll make one and try it once.",
  add_order_note: "This changes an order. I may not do that alone, so I'll show exactly what I want to write and ask.",
};
function thoughtBefore(step: Step, prompt: Message[]) {
  if (typeof step === "string") return "That is all I need. I'll keep the answer short and put what they asked for first.";
  const { tool } = [step].flat()[0]!;
  if (parts(prompt.at(-1)).at(-1)?.toolName === tool) return "That is one part of it. The next one is the same, so I'll go on.";
  return thoughts[tool] ?? "I have done this before, so I know the steps.";
}

/** A model calls only the tools it has, and a group chat has fewer. */
const possible = (step: Step, tools: { name: string }[] = []): Step =>
  typeof step !== "string" && [step].flat().some(({ tool }) => notInGroups.includes(tool) && !tools.some(({ name }) => name === tool))
    ? "I can't do that in a group chat. Ask your own assistant for it." : step;

const parts = (message?: Message): Part[] => typeof message?.content === "string" ? [{ type: "text", text: message.content }] : message?.content ?? [];
const text = (message?: Message) => parts(message).map(part => part.text ?? "").join(" ");

/** The next step of this turn: some words, or tool calls. */
function answer(prompt: Message[]): Step {
  const asked = prompt.findLastIndex(({ role }) => role === "user");
  // A helper's instructions stand in front of its task.
  const whole = text(prompt[asked]), said = whole.replace(/^# You are a helper[\s\S]*\n# Your part\n\n/u, ""), helper = said !== whole;
  const results = prompt.slice(asked + 1).filter(({ role }) => role === "tool").flatMap(parts).filter(({ type }) => type === "tool-result");
  const system = prompt.filter(({ role }) => role === "system").map(message => text(message)).join("\n");
  // In a group chat the question stands under what the others wrote.
  const request = questionIn(said, sharedIn(system).name ?? "") ?? said;
  const values = results.map(({ output }) => output?.value as any);
  const result = values.at(-1);

  // The same model plans the steps of a workflow, and then takes the step that writes its result.
  if (system.includes(planning)) return JSON.stringify(briefingPlan(system));
  if (request.startsWith(briefingStep)) return briefing(JSON.parse(request.slice(request.indexOf("{"))));

  // A trigger started this turn. What the check found stands under its prompt.
  const fired = /^([\s\S]*)\n```json\n([\s\S]*)\n```$/u.exec(request);
  if (fired) return report(fired[1]!.trim(), JSON.parse(fired[2]!));

  // The helpers that it didn't wait for are done.
  const reported = /^Nobody wrote this\. Your helpers are done:\n\n(\[[\s\S]*\])$/u.exec(request);
  if (reported) return together(JSON.parse(reported[1]!));

  // A page woke it. What the page found stands under its first line.
  const woken = /^Nobody wrote this\.[\s\S]*\n(\{[\s\S]*\n\})\n/u.exec(request);
  if (woken) return `${JSON.parse(woken[1]!).waiting} requests are waiting, and it has been more than a minute. Start another copy of the model, or send some of the work somewhere else.`;

  // The name of a file stands in front of what is in it, or of its place. See `readUpTo` in `lib/local-files.ts`.
  const files = [...said.matchAll(/\bfile ("(?:[^"\\]|\\.)*")(?: \([^)]*\))?:/giu)].map(([, name]) => JSON.parse(name!));
  if (files.length) return `I got ${files.join(" and ")}. A language model would read ${files.length > 1 ? "them" : "it"} now. I'm a stand-in with a small script, so I can't.`;

  // Without a document in the words, they are about the one that the assistant worked on last.
  const known = /^(?:replace|change) "/iu.test(request)
    ? prompt.slice(0, asked).filter(({ role }) => role === "tool").flatMap(parts).findLast(({ output }) => (output?.value as any)?.document)?.output?.value as any : undefined;
  const about = known ? `(/documents/${known.document})${request}` : request;

  for (const [pattern, reply] of script) {
    const match = pattern.exec(about);
    if (match) return reply({ match, step: results.length, result, results: values, system, said, helper });
  }
  return "I can't answer that. I'm a stand-in with a small script, not a language model. Try one of these:\n\n"
    + "- How did we sell this week?\n- Remember that I like short answers\n- What do you remember about me?\n- Remember for my team that we answer dealers within a day\n- Tell me when any bike drops below 5\n"
    + "- Remind me in 1 minute to call Velo Parts\n- Add a note to order PB-3107: please deliver on 27 December\n- How does an order go through?\n- Who is away?\n- What is on the calendar?\n- Get me ready for Monday's meeting\n- Make a workflow for our Monday briefing\n- Run my Monday briefing\n"
    + "- Show me our sales as a chart\n- Make me a page of our sales, week by week\n- Make me a page that shows what to order\n- Make a page where each of us sees only their own target\n- Change my page \"Weekly sales\": show the cities too\n- Make me a 3D game\n- Show me our customers on a map"
    + (addresses.length ? "\n- Make me a dashboard of our model servers\n- Keep a history of our model servers" : "");
}

type Turn = { match: RegExpExecArray; step: number; result: any; results: any[]; system: string; said: string; /** It is a helper that is asked. */ helper: boolean };
type Order = { id: string; model: string; quantity: number; totalEur: number; status: string; city?: string; due?: string };
const euros = (amount: number) => `€${amount.toLocaleString("en-GB")}`;
const sum = (orders: Order[], what: "quantity" | "totalEur") => orders.reduce((total, order) => total + order[what], 0);
const bikes = ["City 2", "Trail 5", "Cargo 1", "Kids 20"];
const bike = new RegExp(bikes.join("|"), "u");

/** What the assistant gives to a helper. Where it has none, it does it itself. */
const byHelper = (name: string, does: (turn: Turn) => Step) => (turn: Turn): Step => {
  if (turn.helper) return does(turn);
  if (turn.step === 0) return { tool: "ask_helper", input: { name, task: turn.said } };
  const [asked, ...results] = turn.results;
  if (asked.started) return "A helper is on it. I'll tell you when it's done.";
  return asked.answer ?? does({ ...turn, step: turn.step - 1, results, result: results.at(-1) });
};

/** It follows the instructions, as a model would: every order counts until they leave refunds out. */
const leavesRefundsOut = (system: string) => /refund/iu.test(system);

/** The days a question is about. The sample ends on Thursday 24 December 2026. */
function days(request: string) {
  const day = (date: string, month: string) => `2026-${month === "November" ? "11" : "12"}-${date.padStart(2, "0")}`;
  const today = "2026-12-24";
  if (/this week/iu.test(request)) return { from: "2026-12-21", through: today };
  if (/last week/iu.test(request)) return { from: "2026-12-14", through: "2026-12-20" };
  const [, from, through = from, month] = /(\d+)(?: to (\d+))? (November|December)/u.exec(request) ?? [];
  if (from) return { from: day(from, month!), through: /since/iu.test(request) ? today : day(through!, month!) };
  if (/November/u.test(request)) return { from: "2026-11-01", through: "2026-11-30" };
  return { from: /December/u.test(request) ? "2026-12-01" : "2026-11-02", through: today };
}

/** The parts of a larger job. The assistant gives each one to a helper, and a helper finds its task in the script below. */
const meeting: [name: string, task: string][] = [
  ["Sales", "How did we sell in November and December, bike by bike?"],
  ["Stock", "Which bikes are lowest in the warehouse?"],
  ["Calendar", "What is on the calendar?"],
  ["Team", "Who is away, and until when?"],
];

const together = (parts: { name: string; answer?: string; pages?: object[] }[]) => parts.every(({ pages }) => pages) ? parts.map(({ answer }) => answer).join("\n\n") :
  `Here is what to know for Monday.\n\n${parts.map(({ name, answer }) => `**${name}**\n\n${answer ?? "This one was stopped."}`).join("\n\n")}`;

const week = { from: "2026-12-21", through: "2026-12-24" };
const briefingWorkflow = {
  id: "monday_briefing",
  description: "What to know on Monday: the week's sales, what is low in the warehouse and who is away.",
  inputSchema: { type: "object", properties: { from: { type: "string" }, through: { type: "string" } }, required: ["from", "through"], additionalProperties: false },
  outputSchema: { type: "string" },
  tools: ["find_orders", "stock_levels", "staff_directory"],
  runWith: week,
};
const planning = "Return ONLY the LWIR JSON";
const briefingStep = "Write the Monday briefing.";

/** Asks the tools side by side, then writes. The planner is shown a plan with one tool and the writing step. */
function briefingPlan(system: string) {
  const start = system.indexOf("\n{", system.indexOf(planning));
  const plan = JSON.parse(system.slice(start, system.indexOf("\n}", start) + 2));
  const { tools } = briefingWorkflow;
  const days = { from: "{{ input.from }}", through: "{{ input.through }}" };
  return { ...plan, steps: [
    ...tools.map(tool => ({ id: tool, uses: "tool.call", with: { tool, args: tool === "find_orders" ? days : {} }, output: { mode: "json", schema: true } })),
    { ...plan.steps.at(-1), needs: tools, input: Object.fromEntries(tools.map(tool => [tool, `{{ steps.${tool}.output }}`])), with: { ...plan.steps.at(-1).with, prompt: briefingStep } },
  ] };
}

function briefing({ find_orders: sales, stock_levels: stock, staff_directory: staff }: Record<string, any>) {
  const [low] = (stock.models as { model: string; inStock: number }[]).toSorted((a, b) => a.inStock - b.inStock);
  const away = (staff.people as { name: string; away?: { until: string } }[]).filter(person => person.away);
  return `- Sold: ${sum(sales.orders, "quantity")} bikes for ${euros(sum(sales.orders, "totalEur"))}\n- Lowest in stock: ${low!.model}, ${low!.inStock} left\n`
    + `- Away: ${away.map(({ name, away }) => `${name} until ${away!.until}`).join(", ")}`;
}

/** Which shared assistant it is in this conversation, and who can update the shared memory if this person can't. agents/assistant/shared.ts says it. */
const sharedIn = (system: string) => ({ name: /^# You are (.+)$/mu.exec(system)?.[1], writers: /Only (.+?) can update Team memory/u.exec(system)?.[1] });

const noteFile = (folder: "team" | "personal", fact: string) => `/persistent/memory/${folder}/${fact.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 40) || "note"}.md`;
const writeNote = (folder: "team" | "personal", fact: string) =>
  `cat > ${noteFile(folder, fact)} <<'MEMORY'\n---\ndescription: ${JSON.stringify(fact)}\n---\n\n${fact}\nMEMORY`;

const script: [RegExp, (turn: Turn) => Step][] = [
  [/\/documents\/([\da-f-]{36})\)([\s\S]*)/u, ({ match: [, document, words], step, result }) => {
    const [, old, next] = /\b(?:replace|change) "(.+?)" (?:with|to) "(.+?)"/iu.exec(words!) ?? [];
    if (step === 0) return { tool: "read_document", input: { document } };
    if (!result?.text && !result?.version) return `I can't open it. ${result?.error ?? ""}`.trim();
    if (old && step === 1) return { tool: "change_document", input: { document, changes: [cellOf(result.text, old, next!) ?? { replace: old, with: next }] } };
    return old ? `It says "${next}" now.` : `I read ${result.name}. Tell me what to change, as in: replace "Lyon" with "Paris".`;
  }],
  [/\b(?:make|write|draft|prepare)\b.*?\b(?:(word|offer|letter)|(excel|workbook|budget)|(slides|powerpoint|presentation)|(markdown|plan|notes))\b/iu, ({ match: [, word, sheet, slides], step, result }) => {
    if (step === 0) return { tool: "make_document", input: word ? offer : sheet ? budget : slides ? slidesForMeeting : plan };
    if (step === 1 && !result?.document) return `That didn't work. ${result?.error ?? ""}`.trim();
    if (step === 1) return { tool: "look", input: { at: result.document } };
    return word ? "It offers twelve City 2 for €9,360, with delivery on 20 January. Check the price and the dates before you send it."
      : sheet ? "It has three months with four kinds of costs, and adds them up by itself. The numbers are examples, so put in yours."
        : slides ? "It has four slides: the title, what sells, what to decide, and who does what." : "It has the goals with a chart, the way from a ride to a bike, who does what, and what is still open.";
  }],
  [/\bhow does an order\b/iu, () => "It waits only when a bike is out of stock.\n\n```mermaid\nflowchart TD\n  A([Order comes in]) --> B{In stock?}\n  B -->|Yes| C[The workshop packs it]\n  B -->|No| D[We order from the supplier]\n"
    + "  D --> E[We tell the dealer the new day]\n  E --> C\n  C --> F([It leaves on the next truck])\n```\n\nMost of the time goes into waiting for the supplier."],
  [/\bwhat did (?:we|they) (?:write|say|agree)\b/iu, ({ said }) => {
    const lines = [...said.matchAll(/^- (.+?), [^"]*: (".*")$/gmu)].map(([, who, text]) => `- ${who}: ${JSON.parse(text!)}`);
    return lines.length ? `Since you last asked me:\n\n${lines.join("\n")}` : "Nothing since you last asked me.";
  }],
  [/\bmake\b.*\bworkflow\b.*\bbriefing\b/iu, ({ step, result }) => {
    if (step === 0) return { tool: "define_workflow", input: briefingWorkflow };
    return result.run?.status === "completed" ? `${result.run.output}\n\nSay "Run my Monday briefing" when you want the next one, here or in another conversation.` : refused(result.run ?? result);
  }],
  [/\brun\b.*\bbriefing\b/iu, ({ step, result }) => {
    if (step === 0) return { tool: "monday_briefing", input: week };
    return result?.status === "completed" ? result.output : "There is no such workflow yet. Ask me to make a workflow for the Monday briefing.";
  }],
  [/\bask one helper about the sales\b/iu, ({ step, result }) => step === 0 ? { tool: "ask_helper", input: { name: meeting[0]![0], task: meeting[0]![1] } } : result.answer ?? "A helper looks into the sales."],
  [/\bready for\b.*\bmeeting\b/iu, ({ step, results }) => {
    if (step === 0) return meeting.map(([name, task]) => ({ tool: "ask_helper", input: { name, task } }));
    if (results.some(({ started }) => started)) return "Four helpers look into the sales, the stock, the calendar and who is away. I'll put it together when they are done.";
    return together((results as { answer?: string }[]).map(({ answer }, index) => ({ name: meeting[index]![0], answer })));
  }],
  // The function and the page are those of the for-each-person skill, with the person who asks in it.
  [/\bpage\b.*\bown targets?\b/iu, ({ step, result, system }) => {
    const title = "Targets", { code, page } = ownTargets(system);
    if (step === 0) return { tool: "write_function", input: { title, code, perPerson: true } };
    if (step === 1) return result.function ? { tool: "show_ui", input: { title, source: page.replace("fn_000000000000", result.function) } } : `The function doesn't work. ${result.error}`;
    if (step === 2) return { tool: "save_page", input: { uiId: result.uiId, title } };
    return "Each of you sees only their own target, and admins see all of them. I made the numbers up, so tell me yours. Share the page with the button on it.";
  }],
  // The function and the page are those of the pages-that-save skill, as they are there.
  [/\bpage\b.*\brepairs\b/iu, ({ step, result }) => {
    const title = "Repairs", [, code, page] = /```ts\n([\s\S]*?)```[\s\S]*?```\n([\s\S]*?)```/u.exec(skillOf("pages-that-save"))!;
    if (step === 0) return { tool: "write_function", input: { title, code, store: "repairs", saves: [{ add: { item: "Bike 14", problem: "The brake squeaks" } }, { done: 1 }, { remove: 1 }] } };
    if (step === 1) return result.function ? { tool: "show_ui", input: { title, source: page!.replace("fn_000000000000", result.function) } } : `The function doesn't work. ${result.error}`;
    if (step === 2) return { tool: "save_page", input: { uiId: result.uiId, title } };
    return "Everyone who can open the page can add a repair and mark one as done, and the list says who did it. Share it with the button on the page.";
  }],
  [/\bhow many repairs\b/iu, ({ step, result }) => {
    if (step === 0) return { tool: "ask_database", input: { database: "repairs", sql: "select count(*) as total, count(*) - count(done_at) as open from repairs" } };
    const [found] = result.rows ?? [];
    return found ? `${found.open} of ${found.total} are open.` : `I can't look into it. ${result.error ?? ""}`.trim();
  }],
  [/\ball repairs\b.*\bdone\b/iu, ({ step, result }) => {
    if (step === 0) return { tool: "change_database", input: { database: "repairs", what: "Mark every repair as done", statements: ["update repairs set done_by = 'Everyone', done_at = unixepoch('now') * 1000 where done_at is null"] } };
    return result.saved ? "All of them are done now. Who changed it is in the history of the database." : result.error ? `That didn't work. ${result.error}` : "I left the list as it was.";
  }],
  [/\bpage\b.*\bnotif(?:y|ies)\b.*\b(?:bikes?|left|stock|low)\b/iu, ({ step, result }) => {
    const title = "Stock";
    if (step === 0) return { tool: "write_function", input: { title: "What is left", code: runsLow, perPerson: true, notifies: { when: "a bike runs low", rule: "Fewer than 10 left" } } };
    if (step === 1) return result.function ? { tool: "show_ui", input: { title, source: stockPage.replace("fn_000000000000", result.function) } } : `The function doesn't work. ${result.error}`;
    if (step === 2) return { tool: "save_page", input: { uiId: result.uiId, title } };
    return "The page shows what is left of each bike. To get a notification when one runs low, open the ⋯ menu of the page. On an iPad or iPhone, choose \"Install as an app\" there first.";
  }],
  // The function and the page are those of the live-pages skill, for the servers in `network.ts`.
  [/\bhistory\b.*\bmodel servers\b/iu, ({ step, result }) => {
    if (!addresses.length) return "I can't read any server yet. Put its address into agents/assistant/network.ts, and start me again.";
    if (step === 0) return { tool: "write_function", input: { title: "History of the model servers", code: modelServers().history, store: "model servers", schedule: { every: "1m" } } };
    if (step === 1) return result.function ? { tool: "show_ui", input: { title: "History of the model servers", source: historyPage.replace("fn_000000000000", result.function) } } : `The function doesn't work. ${result.error}`;
    if (step === 2) return { tool: "save_page", input: { uiId: result.uiId, title: "History of the model servers" } };
    return "The page writes down the numbers of both servers every minute, also when nobody has it open. Its history begins now.";
  }],
  [/\b(?:page|dashboard)\b.*\bmodel servers\b/iu, ({ step, result }) => {
    if (!addresses.length) return "I can't read any server yet. Put its address into agents/assistant/network.ts, and start me again.";
    const { code, page } = modelServers();
    if (step === 0) return { tool: "write_function", input: { title: "Model servers", code, wakes: { when: "requests keep waiting", rule: "More than 5, for a minute" } } };
    if (step === 1) return result.function ? { tool: "show_ui", input: { title: "Model servers", source: page.replace("fn_000000000000", result.function) } } : `The function doesn't work. ${result.error}`;
    if (step === 2) return { tool: "save_page", input: { uiId: result.uiId, title: "Model servers" } };
    return "The page reads both servers every 5 seconds by itself. I can also tell you when requests keep waiting. Switch that on in the ⋯ menu of the page.";
  }],
  [/\bhow busy\b.*\bmodel servers\b/iu, ({ step, result }) => {
    if (!addresses.length) return "I can't read any server yet.";
    if (step === 0) return { tool: "bash", input: { command: addresses.map(({ name, url }) => `echo "${name}: $(curl -sS ${url}metrics 2>&1 | grep -E 'num_(requests_running|running_reqs)\\{|not in allow|refused' | grep -oE '[^ ]+$')"`).join("\n") } };
    return `Requests that run now:\n\n${(result.stdout as string).trim().split("\n").map(line => `- ${line}`).join("\n")}`;
  }],
  [/^change my page "(.+?)":/iu, byHelper("Cities in the chart", ({ match: [, title], step, results: [list, ...results] }) => {
    if (step === 0) return { tool: "open_page", input: {} };
    const pageId = (list.pages as { pageId: string; title: string }[]).find(page => page.title === title)?.pageId;
    return pageId ? addCities(pageId, step - 1, results) : `I can't find a page called "${title}".`;
  })],
  // Somebody pointed at a part of a page, or of what is in the conversation.
  [/^\[.*?\]\(\/pages\/(\S+) "/u, byHelper("Cities in the chart", ({ match: [, pageId], step, results }) => addCities(pageId!, step, results))],
  [/^\[.*?\]\(#(ui_\S+) "/u, ({ match: [, uiId], step, results }) => {
    if (step === 0) return { tool: "edit_ui", input: { uiId, edits: [byCity] } };
    return results[0].uiId ? withCities : onlyCities;
  }],
  [/\b(page\b.*)?\b(?:(game|3D)|map)\b/iu, ({ match: [, page, game], step, result }) => {
    const title = game ? "Parcel run" : "Our customers";
    if (step === 0) return { tool: "show_ui", input: { title, source: game ? bikeGame : customerMap } };
    if (step === 1 && page) return { tool: "save_page", input: { uiId: result.uiId, title } };
    return game ? "Collect the parcels and mind the cones. It gets faster with each one." : "Press a city to see how many bikes went there.";
  }],
  // A longer job, so it shows a to-do list and brings that up to date with each step.
  [/\bpage\b.*\bwhat to order\b/iu, ({ step, result }) => {
    const title = "What to order", done = step / 2;
    const job: [todo: string, call: Call][] = [
      ["Add up what sold in the last four weeks", { tool: "find_orders", input: { kind: "sale", from: "2026-11-27", through: "2026-12-24" } }],
      ["See what is left in the warehouse", { tool: "stock_levels", input: {} }],
      ["Work out what to order, for as many weeks as you like", { tool: "show_ui", input: { title, source: orderPlan } }],
      ["Save it as a page", { tool: "save_page", input: { uiId: result?.uiId, title } }],
    ];
    const todos = { tool: "write_todos", input: { todos: job.map(([text], index) => ({ text, status: index < done ? "completed" : index === done ? "in_progress" : "pending" })) } };
    if (done < job.length) return [todos, job[done]![1]];
    return done === job.length ? todos : "Move the slider to cover more weeks. The order comes from what sold in the last four.";
  }],
  [/\b(page|chart|show me)\b.*\b(?:(sales|sell|sold)|stock|order)\b/iu, ({ match: [, how, sales], step, result, system }) => {
    const title = sales ? "Weekly sales" : "What to order";
    if (step === 0) return { tool: "show_ui", input: { title, source: sales ? weeklySales({ withoutRefunds: leavesRefundsOut(system) }) : orderPlan } };
    if (step === 1 && how!.toLowerCase() === "page") return { tool: "save_page", input: { uiId: result.uiId, title } };
    return sales ? "This is the best week since the start of November. Switch to euros to see what it brought in."
      : "Move the slider to cover more weeks. The order comes from what sold in the last four.";
  }],
  [/remind me in (\d+) (second|minute|hour)s? to (.+?)[.?!]*$/iu, ({ match: [, count, unit, what], step, result }) => {
    const seconds = Number(count) * { second: 1, minute: 60, hour: 3600 }[unit!.toLowerCase() as "second" | "minute" | "hour"];
    if (step === 0) return { tool: "set_trigger", input: {
      id: `reminder-${Date.now()}`, when: { kind: "at", at: new Date(Date.now() + seconds * 1000).toISOString() },
      description: `Reminder: ${what}`, then: { prompt: `Remind the person to ${what}.` },
    } };
    return result.status === "armed" ? `I'll remind you to ${what} in ${count} ${unit}${count === "1" ? "" : "s"}.` : refused(result);
  }],
  [/tell me when .*(?:below|under) (\d+)/iu, ({ match: [, below], step, result }) => {
    const args = { below: Number(below) };
    if (step === 0) return { tool: "bash", input: { command: writeCheck } };
    if (step === 1) return { tool: "test_trigger", input: { script: checkFile, args, case: "low" } };
    if (step === 2) return { tool: "test_trigger", input: { script: checkFile, args, case: "enough" } };
    if (step === 3) return { tool: "set_trigger", input: {
      id: "stock", when: { kind: "every", every: "1h" }, script: checkFile, args,
      description: `Any bike below ${below} in stock`, then: { prompt: "Tell the person which bikes are low." },
    } };
    return result.status === "armed" ? `I'll check the stock every hour and write to you here when a bike drops below ${below}.` : refused(result);
  }],
  // What the two buttons under a shared memory say for the person.
  [/^(keep this only for me|undo this memory): (.+?)[.!]*$/iu, ({ match: [, what, fact], step }) => {
    const keep = /^keep/iu.test(what!);
    if (step > 0) return keep ? "Only I know that now, for you alone." : "I forgot it again. Nobody here has it now.";
    return { tool: "bash", input: { command: `rm -f ${noteFile("team", fact!)}${keep ? `\n${writeNote("personal", fact!)}` : ""}` } };
  }],
  // In an assistant that people share, what one of them says is for everyone who shares it.
  [/^(?:please )?remember (for (?:my|the) team |for me )?(?:that )?(.+?)[.!]*$/iu, ({ match: [, whom, said], step, system }) => {
    const { name, writers } = sharedIn(system);
    const fact = said!.charAt(0).toUpperCase() + said!.slice(1);
    const team = whom ? !/me/iu.test(whom) : name !== undefined;
    if (team && writers) return `Only ${writers} can update what I remember for ${name ? "everyone here" : "your team"}. Say "Remember for me" when it is only for you.`;
    if (step > 0) return !team ? `I'll remember that: ${fact}.` : name ? `Everyone who shares ${name} has it now.` : `Your team can read it now: ${fact}.`;
    return { tool: "bash", input: { command: writeNote(team ? "team" : "personal", fact) } };
  }],
  [/what do you (?:remember|know)(?: about (me|my team))?/iu, ({ match: [, who], system }) => {
    const shared = sharedIn(system).name !== undefined;
    const section = system.split(`## /persistent/memory/${who?.toLowerCase() === "me" || !who && !shared ? "personal" : "team"}`)[1]?.split("\n## ")[0] ?? "";
    const facts = [...section.matchAll(/^- [^:\n]+\.md: (.+)$/gmu)].map(([, fact]) => `- ${fact}`);
    return facts.length ? `${shared && !who ? "Everyone here taught me" : "I remember"}:\n\n${facts.join("\n")}` : "Nothing yet. Tell me something to remember.";
  }],
  [/add a note to (?:order )?(PB-\d+):? *(.+)$/isu, ({ match: [, order, note], step, result }) => {
    if (step === 0) return { tool: "add_order_note", input: { order: order!.toUpperCase(), note } };
    return result?.saved ? `The note is on ${order!.toUpperCase()}.` : "I left the order as it was.";
  }],
  [/\b(?:sell|sold|sales|take|bring in)\b/iu, ({ match: { input: request }, step, results, system }) => {
    const { from, through } = days(request);
    const model = bike.exec(request)?.[0];
    // More than two weeks at once is too long an answer to read here, so it asks for one bike at a time.
    const calls = model ? [{ model }] : Date.parse(through) - Date.parse(from) > 13 * 86_400_000 ? bikes.map(model => ({ model })) : [{}];
    if (step < calls.length) return { tool: "find_orders", input: { kind: "sale", from, through, ...calls[step] } };
    const city = /\bin (Amsterdam|Copenhagen|Ghent|Hamburg|Utrecht)\b/u.exec(request)?.[1];
    const withoutRefunds = leavesRefundsOut(system);
    const sold = results.flatMap(({ orders }) => orders as Order[]).filter(order => (!city || order.city === city) && !(withoutRefunds && order.status === "refunded"));
    const rows = [...Map.groupBy(sold, ({ model }) => model)].map(([model, orders]) => ({ model, count: sum(orders, "quantity") }));
    return `From ${from} through ${through} you sold ${sum(sold, "quantity")} bikes for ${euros(sum(sold, "totalEur"))}${withoutRefunds ? ", without refunds" : ""}.\n\n`
      + `| Bike | Sold |\n| --- | ---: |\n${rows.toSorted((a, b) => b.count - a.count).map(({ model, count }) => `| ${model} | ${count} |`).join("\n")}`;
  }],
  [/\bPB-\d+\b|\bVelo Parts\b/iu, ({ match: [found], step, result }) => {
    if (step === 0) return { tool: "find_orders", input: /^PB/iu.test(found) ? { id: found } : { kind: "purchase", status: "ordered" } };
    return (result.orders as Order[]).map(({ id, quantity, model, status, due }) => `- ${id}: ${quantity} ${model}, ${status}${due ? `, due ${due}` : ""}`).join("\n");
  }],
  [/\b(?:stock|warehouse|lowest|cost|how many (?:City|Trail|Cargo|Kids))\b/iu, ({ step, result }) => step === 0 ? { tool: "stock_levels", input: {} }
    : (result.models as { model: string; inStock: number; priceEur: number }[]).toSorted((a, b) => a.inStock - b.inStock)
      .map(({ model, inStock, priceEur }) => `- ${model}: ${inStock} in stock, ${euros(priceEur)}`).join("\n")],
  [/\b(?:away|back|mechanic|office|field|workshop)\b/iu, ({ match: { input: request }, step, result }) => {
    const team = /\b(Office|Field|Workshop)\b/iu.exec(request)?.[1];
    if (step === 0) return { tool: "staff_directory", input: team ? { team: team[0]!.toUpperCase() + team.slice(1).toLowerCase() } : {} };
    const people = result.people as { name: string; job: string; away?: { until: string } }[];
    if (/\b(?:away|back)\b/iu.test(request)) return people.filter(({ away }) => away).map(({ name, away }) => `- ${name}, until ${away!.until}`).join("\n");
    return `${people.length} people:\n\n${people.map(({ name, job }) => `- ${name}, ${job}`).join("\n")}`;
  }],
  [/\bcalendar\b/iu, ({ step, result }) => {
    if (step === 0) return { tool: "company_calendar", input: {} };
    return result?.events ? (result.events as { date: string; title: string }[]).map(({ date, title }) => `- ${date}: ${title}`).join("\n") : "I can't reach the calendar right now.";
  }],
];

/** In a workbook the assistant changes a cell. It reads the rows as `4 | Rent | 1200`. */
function cellOf(text: string, old: string, next: string) {
  const [, sheet] = /^## (.+), [A-Z]+\d+/mu.exec(text) ?? [], row = text.split("\n").find(line => /^\d+ \|/u.test(line) && line.split(" | ").includes(old))?.split(" | ");
  return sheet && row && { sheet, set: { [`${String.fromCharCode(64 + row.indexOf(old))}${row[0]}`]: next } };
}

/** The one thing that it can change in a page or an interface. */
const withCities = "It shows the cities too now, with their share of the total.";
const onlyCities = "I can only add the cities to the sales. I'm a stand-in with a small script.";
function addCities(pageId: string, step: number, [opened, edited]: any[]): Step {
  if (step === 0) return { tool: "open_page", input: { pageId } };
  if (!opened.source?.includes(byCity.find) || opened.source.includes(byCity.replace)) return onlyCities;
  if (step === 1) return { tool: "edit_ui", input: { uiId: opened.uiId, edits: [byCity] } };
  if (step === 2) return { tool: "save_page", input: { uiId: edited.uiId, title: opened.title, pageId } };
  return withCities;
}

const skillOf = (name: string) => readFileSync(new URL(`../agents/assistant/skills/${name}/SKILL.md`, import.meta.url), "utf8");

/** What a real model would copy from the skill, with the people it knows. */
function ownTargets(system: string) {
  const [, code, page] = /```ts\n([\s\S]*?)```[\s\S]*?```\n([\s\S]*?)```/u.exec(skillOf("for-each-person"))!;
  const me = JSON.parse(/^You work with (\{.*\})\. /mu.exec(system)![1]!) as Who;
  const rows = [me, ...staff.people.filter(({ team, email, name }) => team === "Office" && email !== me.email && name !== me.name)]
    .map(({ email, name }, index) => `  ${JSON.stringify({ email, name, target: 40 - 5 * index, sold: 31 - 2 * index })},`);
  return { page: page!, code: code!.replace(/const targets = \[[\s\S]*?\n\];/u, () => `const targets = [\n${rows.join("\n")}\n];`) };
}

/** What a real model would copy from the skill, and fit to the servers it knows. */
function modelServers() {
  const skill = skillOf("live-pages");
  const [, first, page, keeping] = /```ts\n([\s\S]*?)```[\s\S]*?```\n([\s\S]*?)```[\s\S]*?```ts\n([\s\S]*?)```/u.exec(skill)!;
  const code = addresses.reduce((code, { name, url }) => code.replace(new RegExp(`(name: "${name}", url: )"[^"]*"`, "u"), `$1${JSON.stringify(url.replace(/\/$/u, ""))}`), first!);
  return { page: page!, code, history: code.slice(0, code.indexOf("export default")) + keeping! };
}

const runsLow = `
export default async ({ data }) => {
  const { models } = await data.stock({});
  const low = models.filter(({ inStock }) => inStock < 10).map(({ model }) => model);
  return { models, notify: low.length ? "Fewer than 10 left: " + low.join(", ") : null };
};
`;

const refused = ({ message }: { message?: string }) => `I couldn't set that up. ${message ?? ""}`.trim();

function report(prompt: string, { data }: { data?: { low?: { model: string; inStock: number }[] } }): Step {
  if (data?.low) return `Stock is low.\n\n${data.low.map(({ model, inStock }) => `- ${model}: ${inStock} left`).join("\n")}`;
  return /^Remind the person to (.+)\.$/su.exec(prompt)?.[1]?.replace(/^/u, "You asked me to remind you to ").concat(".") ?? prompt;
}

const checkFile = "/persistent/checks/stock.ts";
const stockCase = (name: string, inStock: number, fire: boolean) => ({
  name, args: { below: 5 }, tools: [{ tool: "stock_levels", input: {}, output: { models: [{ model: "City 2", inStock }] } }], expect: { fire },
});
/** What a model would write for "tell me when any bike drops below 5". */
const writeCheck = `cat > ${checkFile} <<'CHECK'
import type { TriggerCheck } from "@little-stack/harness";

const check: TriggerCheck<{ below: number }> = async ({ tools, args }) => {
  const { models } = await tools.stock_levels({}) as { models: { model: string; inStock: number }[] };
  const low = models.filter(({ inStock }) => inStock < args.below);
  return { fire: low.length > 0, data: { low } };
};

export default check;
CHECK
cat > ${checkFile.replace(".ts", ".cases.json")} <<'CASES'
${JSON.stringify([stockCase("low", 4, true), stockCase("enough", 5, false)], null, 2)}
CASES`;
