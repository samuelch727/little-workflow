import assert from "node:assert/strict";
import test, { before } from "node:test";
import { call, connect, cookieOf, member } from "./app.ts";
import { skillsInLittleDB } from "./littledb.ts";

let max: Awaited<ReturnType<typeof member>>, mia: typeof max;
before(async () => {
  const admin = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  [max, mia] = [await member(admin, "Max", { team: "Field" }), await member(admin, "Mia", { team: "Field" })];
});

test("a better version waits for the yes of the person whose workflow it is", async t => {
  const littledb = skillsInLittleDB();
  t.mock.method(globalThis, "fetch", (url: string | URL, init: RequestInit) => littledb.answer(new Request(url, init)));
  const list = async (cookie: string) => await (await call("GET", "/api/better-workflows", { cookie })).json() as { id: string; forOthers: boolean }[];
  assert.deepEqual(await list(max.cookie), [], "the assistant is not in LittleDB yet");
  connect(t, { LITTLEDB_URL: "https://littledb.example", LITTLEDB_API_KEY: "ldb_for_tests" });

  const workflow = { handle: "applicant_report", from: "a".repeat(64), revision: 2, changes: ["It says why somebody is not invited."], id: "applicant.report", description: "Reads every CV.", inputSchema: {}, outputSchema: {}, tools: ["read_files"], policy: "Judge each CV by itself." };
  const row = { name: "applicant-report", kind: "workflow", state: "proposed", version: 1, from: "reviewer", workflow } as const;
  const tried = { id: "exp_1", status: "done", error: null, of: "trc_1", traceId: "trc_2", asked: "Who should we invite?", before: "Ana.", after: "Ana. Not Max." } as const;
  littledb.rows.push(
    { ...row, id: "add_1", who: { company: "main", person: max.id }, tries: [tried, { ...tried, id: "exp_2", status: "running", after: null }] },
    { ...row, id: "add_2", who: { company: "main", team: "Field" } },
  );
  const { handle, policy, from, changes, description, tools } = workflow;
  const better = { workflow: handle, from, changes, description, rules: policy, tools };
  assert.deepEqual(await list(max.cookie), [{ id: "add_1", ...better, forOthers: false }, { id: "add_2", ...better, forOthers: true }]);
  assert.deepEqual((await list(mia.cookie)).map(({ id }) => id), ["add_2"], "nobody else hears of what was learned from one person's chats");

  const tries = (cookie: string, id = "add_1") => call("GET", `/api/better-workflows/${id}`, { cookie });
  assert.deepEqual(await (await tries(max.cookie)).json(), { learnedFrom: 2, tries: [
    { id: "exp_1", asked: tried.asked, before: "Ana.", after: "Ana. Not Max.", state: "done" }, { id: "exp_2", asked: tried.asked, before: "Ana.", state: "running" },
  ] });
  assert.deepEqual([(await tries(mia.cookie)).status, (await tries(max.cookie, "add_2")).status], [404, 403]);

  const decide = async (cookie: string, id: string, use: boolean) => (await call("PATCH", `/api/better-workflows/${id}`, { cookie, body: { use } })).status;
  assert.deepEqual([await decide(mia.cookie, "add_1", true), await decide("", "add_1", true)], [404, 401]);
  assert.deepEqual([await decide(max.cookie, "add_1", true), await decide(mia.cookie, "add_2", false)], [200, 200]);
  assert.deepEqual(littledb.rows.map(({ state }) => state), ["live", "removed"]);
  assert.equal(await decide(max.cookie, "add_1", false), 404, "the card of another tab can't take back that yes");
  assert.deepEqual(await list(max.cookie), []);
});
