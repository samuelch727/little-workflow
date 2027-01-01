import assert from "node:assert/strict";
import test, { before, beforeEach, mock } from "node:test";
import { call, connect, cookieOf, member } from "./app.ts";
import { skillsInLittleDB } from "./littledb.ts";

const { personFrom } = await import("../lib/people.ts");
const { appsPage } = await import("../lib/apps.ts");
const { skillsPage } = await import("../lib/skills.ts");

type Member = Awaited<ReturnType<typeof member>>;
let ada = "", tao: Member, una: Member, eva: Member;
before(async () => {
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  [tao, una, eva] = [await member(ada, "Tao"), await member(ada, "Una"), await member(ada, "Eva", { team: "Field" })];
});

let littledb: ReturnType<typeof skillsInLittleDB>;
beforeEach(() => { littledb = skillsInLittleDB(); });
mock.method(globalThis, "fetch", (url: string | URL | Request, init?: RequestInit) => littledb.answer(new Request(url, init)));
const inLittleDB = (t: Parameters<typeof connect>[0]) => connect(t, { LITTLEDB_URL: "https://littledb.example", LITTLEDB_API_KEY: "ldb_for_tests" });

const page = async (cookie: string) => (await appsPage((await personFrom(new Headers({ cookie })))!))!;
const status = async (method: string, path: string, cookie: string, body?: object) => (await call(method, path, { cookie, body })).status;
const mine = ({ id }: Member) => ({ kind: "person", id });
const workshop = { kind: "team", id: "Workshop" };

const calendar = { name: "calendar", title: "Calendar", description: "Your meetings", url: "https://calendar.example/mcp", signIn: "person" as const };
const books = { address: "https://books.example/mcp", title: "Books", signIn: "shared" };
const post = async (path: string, cookie: string, body: object) => {
  const response = await call("POST", path, { cookie, body });
  return { status: response.status, ...await response.json() as { id?: string; url?: string; message?: string } };
};
const apps = async (cookie: string) => {
  const { yours, team, company } = await page(cookie);
  return Object.fromEntries(Object.entries({ yours, team, company }).map(([part, { apps }]) => [part, apps.map(({ title, state }) => `${title}: ${state}`)]));
};

test("a person connects an app from the list, and only their own chats can use it", async t => {
  inLittleDB(t);
  littledb.policy.list = [calendar];
  assert.deepEqual((await page(tao.cookie)).offers, { listed: [{ name: "calendar", title: "Calendar", about: "Your meetings", signIn: "person" }], mine: "listed", others: "off" }, "where it is stays on the server");
  assert.equal((await post("/api/apps", tao.cookie, { owner: mine(tao), listed: "mail" })).status, 404);
  assert.equal((await post("/api/apps", tao.cookie, { owner: mine(tao), ...books })).message, "Pick a server from the project's list.");
  assert.equal((await post("/api/apps", tao.cookie, { owner: workshop, listed: "calendar" })).status, 403, "an app for others opens an account to all of them");
  const { id } = await post("/api/apps", tao.cookie, { owner: mine(tao), listed: "calendar" });
  assert.deepEqual(await apps(tao.cookie), { yours: ["Calendar: connect"], team: [], company: [] });

  // To the app's own page and back. The address to come back to is this app's, as the browser knows it.
  const { url } = await post(`/api/apps/${id}/sign-in`, tao.cookie, { owner: mine(tao), from: "/c/chat-1?say=hi" });
  const back = new URL(new URL(url!).searchParams.get("back")!);
  assert.equal(back.origin, "http://127.0.0.1:3000");
  const comes = async (cookie: string, more: object) => {
    const response = await call("GET", `${back.pathname}?${new URLSearchParams({ ...Object.fromEntries(back.searchParams), ...more })}`, { cookie });
    return [response.status, response.headers.get("location")];
  };
  assert.deepEqual(await comes(tao.cookie, { littledb_sign_in_error: "refused" }), [303, `/apps?failed=${id}`]);
  assert.deepEqual(await comes(una.cookie, { littledb_sign_in: `code-${id}` }), [303, `/apps?failed=${id}`], "somebody else can't take it");
  assert.deepEqual(await apps(tao.cookie), { yours: ["Calendar: connect"], team: [], company: [] });
  assert.deepEqual(await comes(tao.cookie, { littledb_sign_in: `code-${id}` }), [303, "/c/chat-1?say=hi"]);
  for (const elsewhere of ["https://evil.example/", "//evil.example", "/\\evil.example", "/.//evil.example", "javascript:alert(1)"]) {
    assert.deepEqual(await comes(tao.cookie, { littledb_sign_in: `code-${id}`, from: elsewhere }), [303, "/apps"], elsewhere);
  }
  assert.deepEqual(await apps(tao.cookie), { yours: ["Calendar: on"], team: [], company: [] });
  assert.deepEqual(await apps(una.cookie), { yours: [], team: [], company: [] });

  littledb.signedIn.set([...littledb.signedIn.keys()][0]!, "again");
  assert.deepEqual((await apps(tao.cookie)).yours, ["Calendar: again"]);
  assert.equal(await status("DELETE", `/api/apps/${id}`, una.cookie, { owner: mine(tao) }), 403);
  assert.equal(await status("DELETE", `/api/apps/${id}`, tao.cookie, { owner: mine(tao) }), 200);
  assert.deepEqual((await apps(tao.cookie)).yours, []);
});

test("an admin connects an app for everyone, with one sign-in or one for each person", async t => {
  inLittleDB(t);
  littledb.policy.list = [calendar];
  const company = { kind: "company" };
  const state = async (cookie: string, id: string) => (await (await call("GET", `/api/apps/${id}?kind=company`, { cookie })).json() as { state: string }).state;
  const shared = (await post("/api/apps", ada, { owner: company, ...books })).id!, each = (await post("/api/apps", ada, { owner: company, listed: "calendar" })).id!;
  assert.deepEqual((await apps(ada)).company, ["Books: connect", "Calendar: connect"]);
  assert.deepEqual((await apps(eva.cookie)).company, ["Books: waiting", "Calendar: connect"]);
  assert.equal((await post(`/api/apps/${shared}/sign-in`, eva.cookie, { owner: company })).status, 403);
  assert.equal((await post(`/api/apps/${shared}/sign-in`, ada, { owner: company, key: "4711" })).message, "This key is too short or has characters that a key can't have.");
  assert.equal((await post(`/api/apps/${shared}/sign-in`, ada, { owner: company, key: "a long enough key" })).status, 200);
  assert.deepEqual([await state(ada, shared), await state(eva.cookie, shared), await state(eva.cookie, each)], ["on", "on", "connect"]);
  assert.equal((await post(`/api/apps/${each}/sign-in`, eva.cookie, { owner: company, key: "her own long key" })).status, 200);
  assert.deepEqual([await state(eva.cookie, each), await state(ada, each)], ["on", "connect"], "each person's own");
  assert.equal(await status("DELETE", `/api/apps/${shared}`, eva.cookie, { owner: company }), 403);
  assert.equal(await status("DELETE", `/api/apps/${each}/sign-in`, eva.cookie, { owner: company }), 200);
  assert.equal(await state(eva.cookie, each), "connect");
  assert.ok(!JSON.stringify([await page(ada), await page(eva.cookie)]).includes("example/mcp"));
});

test("skills and apps each have a page of their own", async t => {
  inLittleDB(t);
  littledb.policy.list = [calendar];
  assert.equal(await status("POST", "/api/skills", tao.cookie, { owner: mine(tao), title: "Be brief", what: "Two sentences at most." }), 200);
  await post("/api/apps", tao.cookie, { owner: mine(tao), listed: "calendar" });
  const skills = (await skillsPage((await personFrom(new Headers({ cookie: tao.cookie })))!))!;
  assert.deepEqual([skills.yours.skills.map(({ title }) => title), Object.keys(skills.yours)], [["Be brief"], ["owner", "change", "skills"]]);
  assert.deepEqual((await apps(tao.cookie)).yours, ["Calendar: connect"]);
});

test("people say what they use an app for, each for those they may speak for", async t => {
  inLittleDB(t);
  littledb.policy.list = [calendar];
  littledb.calls["hr-app"] = ["find_leave", "delete_person"];
  const company = { kind: "company" };
  type Note = { id: string; owner: object; text: string; hidden: string[]; by?: string; waiting?: true; change: boolean };
  const hr = (await post("/api/apps", ada, { owner: company, address: "https://hr.example/mcp", title: "HR app", signIn: "none", use: "Leave days and who works where." })).id!;
  const notes = async (cookie: string, id = hr) => (await (await call("GET", `/api/apps/${id}/notes?kind=company&team=Workshop`, { cookie })).json() as { notes: Note[] }).notes;
  const short = async (cookie: string) => (await notes(cookie)).map(({ owner, text, hidden, change }) => [Object.values(owner).join(" "), text, hidden, change]);
  const say = (cookie: string, to: object, more: object, id = hr) => status("POST", `/api/apps/${id}/notes`, cookie, { owner: company, for: to, text: "", hidden: [], ...more });
  assert.deepEqual(await short(ada), [["company", "Leave days and who works where.", [], true]]);

  assert.equal(await say(tao.cookie, company, { text: "Lunch" }), 403);
  assert.equal(await say(tao.cookie, workshop, {}), 400, "it says something, or hides a call");
  assert.equal(await say(tao.cookie, workshop, { text: "Our shifts are under Rota." }), 200);
  assert.equal(await say(tao.cookie, mine(una), { text: "Lunch" }), 403);
  assert.equal(await say(una.cookie, mine(una), { hidden: ["delete_person"] }), 200);
  assert.deepEqual(await short(una.cookie), [["company", "Leave days and who works where.", [], false], ["team Workshop", "Our shifts are under Rota.", [], true], [`person ${una.id}`, "", ["delete_person"], true]]);
  assert.deepEqual([(await notes(una.cookie)).map(({ by }) => by), (await short(tao.cookie)).length, (await short(eva.cookie)).length], [["Ada Spoke", "Tao", undefined], 2, 1], "nobody else sees a person's own");
  assert.deepEqual(await (await call("GET", `/api/apps/${hr}/calls?kind=company`, { cookie: una.cookie })).json(), { calls: ["find_leave", "delete_person"] });

  // Changed in its place, also by somebody who doesn't name it. Like a skill, it goes with a yes or a no to /api/skills.
  const ours = (await notes(una.cookie))[1]!.id;
  assert.equal(await say(una.cookie, workshop, { text: "Shifts are under Rota.", note: ours }), 200);
  assert.equal(await say(tao.cookie, workshop, { text: "Shifts: Rota.", hidden: ["delete_person"] }), 200);
  assert.deepEqual((await short(tao.cookie))[1], ["team Workshop", "Shifts: Rota.", ["delete_person"], true]);
  assert.equal(await say(ada, company, { text: "Lunch", note: hr }), 404, "an app is no note");
  assert.equal(await status("DELETE", `/api/skills/${ours}`, tao.cookie, { owner: workshop }), 200);

  // What it learned waits for a yes, beside the apps and not among the skills.
  const learned = { id: "add_learned", name: "rota", kind: "rule", title: "Shifts are under Rota", who: { company: "main", team: "Workshop" }, server: "hr-app", text: "Shifts are under Rota.", state: "proposed", version: 1, from: "reviewer" };
  littledb.rows.push({ ...littledb.rows[0]!, by: undefined, ...learned } as never);
  const [parts, skills] = await Promise.all([page(tao.cookie), personFrom(new Headers({ cookie: tao.cookie })).then(person => skillsPage(person!))]);
  assert.deepEqual([parts.team.learned, parts.team.change, parts.team.connect, skills!.team.skills], [[{ id: "add_learned", title: "Shifts are under Rota", server: "hr-app" }], true, false, []]);
  assert.equal((await notes(tao.cookie))[1]!.waiting, true);
  assert.equal(await status("PATCH", "/api/skills/add_learned", tao.cookie, { owner: workshop, use: true }), 200);
  assert.deepEqual([(await page(tao.cookie)).team.learned, (await notes(tao.cookie))[1]!.waiting], [[], undefined]);

  // What its owner said goes with the app.
  assert.equal(await status("DELETE", `/api/apps/${hr}`, ada, { owner: company }), 200);
  assert.deepEqual(littledb.rows.filter(({ state, server }) => state === "live" && server).map(({ who }) => who.person ?? who.team), [una.id, "Workshop"]);
});

test("a person tags an app in a chat, and only one that they can use there", async t => {
  inLittleDB(t);
  littledb.policy.list = [calendar];
  const company = { kind: "company" };
  const tags = async (cookie: string, where = "") => {
    const response = await call("GET", `/api/apps${where}`, { cookie });
    return response.ok ? (await response.json() as { apps: { name: string; signIn?: true }[] }).apps.map(({ name, signIn }) => signIn ? `${name}: sign in` : name) : response.status;
  };
  await post("/api/apps", tao.cookie, { owner: mine(tao), address: "https://hr.example/mcp", title: "HR app", signIn: "none" }).then(({ status }) => assert.equal(status, 403));
  const hr = (await post("/api/apps", ada, { owner: company, address: "https://hr.example/mcp", title: "HR app", signIn: "none" })).id!;
  const shared = (await post("/api/apps", ada, { owner: company, ...books })).id!;
  await post("/api/apps", tao.cookie, { owner: mine(tao), listed: "calendar" });
  assert.deepEqual([await tags(tao.cookie), await tags(una.cookie)], [["Calendar: sign in", "HR app"], ["HR app"]], "nobody has signed in to Books yet");
  await post(`/api/apps/${shared}/sign-in`, ada, { owner: company, key: "a long enough key" });
  assert.deepEqual(await tags(una.cookie), ["Books", "HR app"]);

  // In a group chat only what needs nobody's own sign-in.
  const { id: assistant } = await (await call("POST", "/api/assistants", { cookie: tao.cookie, body: { name: "Finance", does: "", stone: 1, people: [], team: false, writers: null } })).json() as { id: string };
  const { id: group } = await (await call("POST", "/api/groups", { cookie: tao.cookie, body: { name: "Month end", people: [una.id], assistants: [assistant] } })).json() as { id: string };
  assert.deepEqual([await tags(una.cookie, `?group=${group}`), await tags(eva.cookie, `?group=${group}`), await tags(tao.cookie, `?assistant=${assistant}`), await tags(una.cookie, `?assistant=${assistant}`)],
    [["Books", "HR app"], 404, ["Books", "Calendar: sign in", "HR app"], 404]);
  assert.equal(await status("DELETE", `/api/apps/${hr}`, ada, { owner: company }), 200);
  assert.deepEqual(await tags(una.cookie), ["Books"]);
});

test("without LittleDB there are no apps to show", async () => {
  assert.equal(await appsPage((await personFrom(new Headers({ cookie: tao.cookie })))!), null);
  assert.deepEqual(await (await call("GET", "/api/apps", { cookie: tao.cookie })).json(), { apps: [] });
});
