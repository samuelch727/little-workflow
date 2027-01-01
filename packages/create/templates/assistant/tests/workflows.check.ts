import assert from "node:assert/strict";
import test, { before } from "node:test";
import type { AgentWorkflowRun, AgentWorkflowStep } from "@little-stack/littledb/agents/client";
import { call, connect, cookieOf, member } from "./app.ts";

const { askedParts, betterWords, didIn, insideOf, isWorkflowChat, rowsOf, sentencesOf, sharingIn, tookWords, workflowTitle } = await import("../lib/workflows.ts");

let max: Awaited<ReturnType<typeof member>>;
before(async () => {
  const admin = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  max = await member(admin, "Max", { team: "Field" });
});

const share = (sharing: string, { agents = [] as string[], cookie = max.cookie } = {}) =>
  call("PATCH", "/api/workflows/monday_briefing", { cookie, body: { sharing, agents } });

test("a person shares a workflow through this app, with their own team or with everyone", async t => {
  assert.equal((await share("team")).status, 409, "the assistant is not in LittleDB yet");
  connect(t);
  const seen: { path: string; claims: Record<string, unknown>; body: unknown }[] = [];
  let answer = () => Response.json({ shared: null });
  t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
    const request = new Request(url, init);
    const claims = JSON.parse(Buffer.from(request.headers.get("x-little-user")!.split(".")[1]!, "base64url").toString());
    seen.push({ path: `${request.method} ${request.url}`, claims, body: await request.json() });
    return answer();
  });
  for (const [sharing, to] of [["team", { people: { company: "main", team: "Field" } }], ["all", { people: "everyone", across: ["team"] }], ["me", { people: null }]] as const) {
    assert.equal((await share(sharing)).status, 204);
    const { path, claims, body } = seen.pop()!;
    assert.equal(path, "POST https://agents.example/c/lc_test/workflows/monday_briefing/share");
    assert.deepEqual([claims.sub, claims.use, claims.keys, claims.name], [max.id, "share", { company: "main", team: "Field" }, "Max"]);
    assert.deepEqual(body, { ...to, agents: [] });
  }

  assert.equal((await share("team", { cookie: "" })).status, 401);
  assert.equal((await share("the world")).status, 400);
  assert.equal((await share("team", { agents: ["payroll"] })).status, 400, "only the agents in lib/workflows.ts");
  assert.equal(seen.length, 0);

  t.mock.method(console, "error", () => {});
  answer = () => Response.json({ error: "Someone else already shares a workflow with this name." }, { status: 409 });
  const taken = await share("team");
  assert.deepEqual([taken.status, /Someone else already/u.test(await taken.text())], [409, true]);
  for (const [theirs, ours] of [[404, 404], [401, 502], [503, 502]] as const) {
    answer = () => Response.json({ error: "Not for the page." }, { status: theirs });
    const response = await share("team");
    assert.equal(response.status, ours);
    assert.doesNotMatch(await response.text(), /Not for the page/u);
  }
});

const step = (id: string, ...needs: string[]): AgentWorkflowStep => ({ id, uses: "tool.call", needs });
const did = (path: string, output: unknown) =>
  ({ path, id: path.replace(/\.visit\[\d+\]$/u, "").split(".").at(-1)!, status: "completed", startedAt: "2026-12-27T09:00:00.000Z", endedAt: "2026-12-27T09:00:04.800Z", output }) as const;

test("the page draws the steps in the order they can run, with what each one did", () => {
  const steps = [step("stock"), step("staff"), step("week", "stock", "staff"), step("sales", "week"), step("briefing", "sales", "stock")];
  assert.deepEqual(rowsOf(steps).map(row => row.map(({ id }) => id)), [["stock", "staff"], ["week"], ["sales"], ["briefing"]]);
  assert.deepEqual(rowsOf([]), []);

  const run = { steps: [did("stock", 1), did("week", "first"), did("week.visit[2]", "second"), did("sales.city", 3)] } as unknown as AgentWorkflowRun;
  assert.equal(didIn(run, step("stock"))?.output, 1);
  assert.equal(didIn(run, step("week"))?.output, "second", "a step that ran again shows its last time");
  assert.equal(didIn(run, step("briefing")), undefined);
  assert.deepEqual(insideOf(run, step("sales")).map(({ path }) => path), ["sales.city"]);
  assert.deepEqual(insideOf(run, step("week")), []);
  assert.equal(tookWords(did("stock", 1)), "4.8 s");
  assert.equal(tookWords({ startedAt: "2026-12-27T09:00:00Z", endedAt: "2026-12-27T09:03:10Z" }), "3 min");
  assert.equal(tookWords({ startedAt: "2026-12-27T09:00:00Z", endedAt: null }), "");
});

test("names, prompts and sharing are in words a person reads", () => {
  assert.equal(workflowTitle("sales.monday_briefing"), "Sales monday briefing");
  assert.deepEqual(askedParts("Sum {{ steps.week_range.output }} for {{ input.team }}."),
    [{ text: "Sum ", from: false }, { text: "Week range", from: true }, { text: " for ", from: false }, { text: "Team", from: true }, { text: ".", from: false }]);
  const shared = (people: unknown) => sharingIn({ shared: { people, agents: [] } } as never);
  assert.deepEqual([shared({ team: "Field" }), shared("everyone"), shared(null), sharingIn({ shared: null })], ["team", "all", "me", "me"]);
  assert.equal(sharingIn({ shared: null, builtIn: true }), "all");
  assert(isWorkflowChat(`workflow-${"0a".repeat(16)}`) && !isWorkflowChat("workflow-ideas") && !isWorkflowChat("main"));
});

test("the card says what a better version was learned from, and finds what is new in its text", () => {
  const tried = (...states: ("done" | "running" | "failed")[]) => states.map((state, at) => ({ id: `${at}`, asked: "", before: "", state }));
  assert.equal(betterWords({ learnedFrom: 3, tries: tried("done", "done", "done") }), "Learned from 3 of your conversations. Tried there first.");
  assert.equal(betterWords({ learnedFrom: 3, tries: tried("done", "failed") }), "Learned from 3 of your conversations. Tried on 1 of them first.");
  assert.equal(betterWords({ learnedFrom: 1, tries: tried("running") }), "Learned from one of your conversations. It is being tried there now.");
  assert.equal(betterWords({ learnedFrom: 2, tries: [] }), "Learned from 2 of your conversations.");
  assert.deepEqual(sentencesOf("Read each CV. Say why.\n\nNo gaps of 1.5 years"), ["Read each CV.", "Say why.", "No gaps of 1.5 years"]);
});
