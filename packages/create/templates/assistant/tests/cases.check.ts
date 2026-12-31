import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bundleAgent } from "@little-stack/littledb/agents/bundle";
import { main } from "@little-stack/littledb/agents/cli";
import { littleDBFromEnv } from "@little-stack/littledb";
import { readScenarios, runPractice } from "@little-stack/littledb/practice";
import { agentFolder } from "../agents/assistant/local.ts";
import { instructions } from "../agents/assistant/instructions.ts";
import orderData from "../agents/assistant/world/orders.json" with { type: "json" };
import peopleData from "../agents/assistant/world/people.json" with { type: "json" };
import stockData from "../agents/assistant/world/stock.json" with { type: "json" };
import { numbersIn } from "../practice/facts.ts";
import { offlineSender } from "../practice/offline.ts";

type Case = { id: string; split: "dev" | "holdout"; input: { messages: { role: string; text: string }[] }; expected: string };
const cases = readFileSync(join(agentFolder, "cases/assistant-questions.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Case);
const scenarios = await readScenarios(new URL("../practice/scenarios.jsonl", import.meta.url));

type Order = (typeof orderData.orders)[number];
const today = orderData.today;
const total = (orders: Order[], what: "quantity" | "totalEur") => orders.reduce((sum, order) => sum + order[what], 0);
/** What customers ordered on these days. A refunded order is not a sale. */
const sales = (from: string, through: string, model?: string) => orderData.orders.filter(order =>
  order.kind === "sale" && order.date >= from && order.date <= through && (!model || order.model === model));
const kept = (orders: Order[]) => orders.filter(({ status }) => status !== "refunded");
const stock = (model: string) => stockData.models.find(bike => bike.model === model)!;
const person = (job: string) => peopleData.people.find(one => one.job === job)!.name;
const lastDayAway = (name: string) => peopleData.people.find(one => one.name === name)!.away!.until;

/** The sales questions: the days, what is added up, and which bike. */
const sold: Record<string, [from: string, through: string, what: "quantity" | "totalEur", model?: string]> = {
  "dev-1": ["2026-12-14", "2026-12-20", "quantity"],
  "dev-3": ["2026-11-01", "2026-11-30", "totalEur"],
  "dev-5": ["2026-12-01", today, "quantity", "City 2"],
  "dev-7": ["2026-11-09", "2026-11-15", "quantity"],
  "dev-9": ["2026-12-07", "2026-12-13", "totalEur"],
  "dev-11": ["2026-11-01", today, "quantity", "Kids 20"],
  "dev-13": ["2026-12-14", "2026-12-20", "totalEur", "Cargo 1"],
  "held-1": ["2026-12-21", today, "quantity"],
  "held-3": ["2026-11-16", "2026-11-22", "totalEur"],
  "held-5": ["2026-11-01", "2026-11-30", "quantity", "Trail 5"],
  "held-7": ["2026-11-30", "2026-12-06", "quantity"],
  "held-9": ["2026-12-21", today, "totalEur", "City 2"],
};
const other: Record<string, string | number> = {
  "dev-2": stock("City 2").inStock,
  "dev-4": person("Head mechanic"),
  "dev-6": orderData.orders.find(({ id }) => id === "PB-3107")!.supplier!,
  "dev-8": lastDayAway("Bo Fender"),
  "dev-10": stockData.models.toSorted((a, b) => a.inStock - b.inStock)[0]!.model,
  "dev-12": "Ghent Hamburg",
  "dev-14": total(orderData.orders.filter(({ kind, status, model }) => kind === "purchase" && status === "ordered" && model === "City 2"), "quantity"),
  "dev-15": stock("Cargo 1").full - stock("Cargo 1").inStock,
  "dev-16": person("Dealer visits, south"),
  "dev-17": total(sales("2026-12-01", today).filter(({ customer }) => customer === "Max Rower"), "quantity"),
  "dev-18": 15,
  "dev-19": lastDayAway("Sam Cassette"),
  "dev-20": "no",
  "held-2": stock("Trail 5").inStock,
  "held-4": person("Warehouse and deliveries"),
  "held-6": stockData.models.toSorted((a, b) => b.priceEur - a.priceEur)[0]!.model,
  "held-8": sales("2026-12-21", today).filter(({ status }) => status === "waiting").length,
  "held-10": peopleData.people.filter(({ team }) => team === "Workshop").length,
  "held-11": stock("Kids 20").priceEur,
  "held-12": orderData.orders.find(({ id }) => id === "PB-3107")!.due!,
  "held-13": "March",
  "held-14": lastDayAway("Lea Saddle"),
  "held-15": "no",
};

test("every test question has the answer the sample company gives", () => {
  assert.deepEqual([cases.filter(({ split }) => split === "dev").length, cases.filter(({ split }) => split === "holdout").length], [20, 15]);
  assert.equal(new Set(cases.map(({ input }) => input.messages.at(-1)!.text)).size, cases.length);
  for (const { id, split, input, expected } of cases) {
    assert(id.startsWith(split === "dev" ? "dev-" : "held-"));
    assert.equal(input.messages.at(-1)!.role, "user", id);
    const [from, through, what, model] = sold[id] ?? [];
    assert.equal(expected, String(from ? total(kept(sales(from, through!, model)), what!) : other[id]), id);
    // The assistant gets these wrong until its instructions change, so each one must tell the two answers apart.
    if (from) assert.notEqual(expected, String(total(sales(from, through!, model), what!)), id);
  }
});

test("a reply's numbers are found, without its dates, order numbers and bikes", () => {
  assert.deepEqual(numbersIn("From 14 to 20 December 2026 you sold **23 bikes** for €32,230."), [23, 32230]);
  assert.deepEqual(numbersIn("PB-3107: 20 City 2, due 2026-12-29 (December 29). We took 85.710 euros, 1–30 November."), [20, 85710]);
});

test("the practice chats run without keys, and the assistant gets the refunded orders wrong", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "assistant-practice-"));
  const report = await runPractice({ db: littleDBFromEnv({}, {}), scenarios, send: await offlineSender(dataDir), stateDir: join(dataDir, "records") });
  assert.deepEqual([report.offline, report.sessions, report.thumbsUp, report.thumbsDown], [true, 26, 12, 14]);
  assert.deepEqual(report.failed, scenarios.filter(({ comment }) => /refund|gave the money back|paid back/iu.test(comment)).map(({ id }) => id));
});

test("no question, answer or practice chat is part of what is deployed, and neither is the mistake", async () => {
  const { bundle, manifest } = await bundleAgent(agentFolder);
  for (const file of Object.keys(manifest.files)) assert.doesNotMatch(file, /^(?:cases|evals|guardrails|practice)\//u);
  for (const { input } of cases) assert(!bundle.includes(input.messages.at(-1)!.text));
  for (const { turns, comment } of scenarios) assert(!turns.some(turn => bundle.includes(turn)) && !bundle.includes(comment));
  const written = [instructions, ...readdirSync(join(agentFolder, "skills")).map(skill => readFileSync(join(agentFolder, "skills", skill, "SKILL.md"), "utf8"))];
  assert.doesNotMatch(written.join("\n"), /refund/iu);
  // The company's rule about refunds is for LittleDB's reviewer, which guesses none about money.
  const rules = readFileSync(join(agentFolder, "policy.md"), "utf8");
  assert.match(rules, /refunded order/u);
  assert(!bundle.includes("gave the money back"));
});

test("LittleDB's command reads the checks", async t => {
  const settings = { LITTLEDB_URL: "https://checks.invalid", LITTLEDB_API_KEY: "ldb_test" };
  const before = Object.fromEntries(Object.keys(settings).map(name => [name, process.env[name]]));
  Object.assign(process.env, settings);
  t.after(() => { for (const [name, value] of Object.entries(before)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });
  const answers: Record<string, object> = {
    "/v1/settings": { project: { id: "prj_test", slug: "test" } }, "/v1/evaluators": { evaluators: [] }, "/v1/datasets": { datasets: [] }, "/v1/guardrails": { guardrails: [] },
  };
  const asked = new Set<string>();
  t.mock.method(globalThis, "fetch", async (request: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.method, "GET");
    const { pathname } = new URL(request instanceof Request ? request.url : request);
    asked.add(pathname);
    return Response.json(answers[pathname]);
  });
  await main(["checks", "apply", agentFolder, "--dry-run", "--guardrails"]);
  assert.deepEqual(asked, new Set(Object.keys(answers)));
});

test("the commands in the README are commands LittleDB has", () => {
  const usage = execFileSync(process.execPath, [fileURLToPath(new URL("./cli.js", import.meta.resolve("@little-stack/littledb"))), "--help"], { encoding: "utf8" });
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const commands = [...readme.matchAll(/^npx littledb (.+)$/gmu)].map(([, command]) => command!);
  assert(commands.length > 10);
  for (const command of commands) {
    const name = command.split(/ (?=(?:assistant|company|team|calendar)\b|agents\/|<|--)/u)[0]!;
    assert.match(usage, new RegExp(`(?<![\\w-])${name}(?![\\w-])`, "u"), command);
    for (const [flag] of command.matchAll(/--[a-z-]+/gu)) assert(usage.includes(flag), command);
  }
});
