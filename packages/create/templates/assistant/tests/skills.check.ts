import assert from "node:assert/strict";
import test, { before, beforeEach, mock } from "node:test";
import { call, connect, cookieOf, member } from "./app.ts";
import { skillsInLittleDB } from "./littledb.ts";

const { personFrom } = await import("../lib/people.ts");
const { nameOf } = await import("../lib/additions.ts");
const { skillsPage } = await import("../lib/skills.ts");

type Member = Awaited<ReturnType<typeof member>>;
let ada = "", tao: Member, una: Member, eva: Member;
before(async () => {
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@pebble-bikes.example", password: "wheels and gears" } }));
  [tao, una, eva] = [await member(ada, "Tao"), await member(ada, "Una"), await member(ada, "Eva", { team: "Field" })];
});

let littledb: ReturnType<typeof skillsInLittleDB>;
let asked: { path: string; key: string | null }[];
beforeEach(() => { littledb = skillsInLittleDB(); asked = []; });
mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
  const request = new Request(url, init);
  asked.push({ path: new URL(request.url).pathname, key: request.headers.get("authorization") });
  return littledb.answer(request);
});
const inLittleDB = (t: Parameters<typeof connect>[0]) => connect(t, { LITTLEDB_URL: "https://littledb.example", LITTLEDB_API_KEY: "ldb_for_tests" });

const me = async (cookie: string) => (await personFrom(new Headers({ cookie })))!;
const page = async (cookie: string, team?: string) => (await skillsPage(await me(cookie), team))!;
const titles = (part: { skills: { title: string }[] }) => part.skills.map(({ title }) => title);
/** Everything somebody finds on their page, under each heading. */
const sees = async (cookie: string) => {
  const { yours, team, company, assistants } = await page(cookie);
  return { yours: titles(yours), team: titles(team), company: titles(company), ...assistants.length && { assistants: assistants.map(titles) } };
};
const status = async (method: string, path: string, cookie: string, body?: object) => (await call(method, path, { cookie, body })).status;
const write = (cookie: string, owner: object, skill: object) => status("POST", "/api/skills", cookie, { owner, ...skill });
const mine = ({ id }: Member) => ({ kind: "person", id });
const workshop = { kind: "team", id: "Workshop" }, company = { kind: "company" };
const short = { title: "Answer in two sentences", what: "Two sentences at most." };
const tyres = { title: "Order more tyres", when: "A tyre runs low", what: "Look up the last order first." };

test("skills are for one person, a team or the company, and LittleDB hears who each one is for", async t => {
  assert.equal(await skillsPage(await me(tao.cookie)), null, "the assistant is not in LittleDB yet");
  inLittleDB(t);
  assert.equal(await write(tao.cookie, mine(tao), short), 200);
  assert.equal(await write(tao.cookie, workshop, tyres), 200);
  assert.equal(await write(ada, company, { ...short, title: "Say prices in euros" }), 200);
  assert.deepEqual(littledb.rows.map(({ name, title, kind, who }) => ({ name, title, kind, who })), [
    { name: "answer-in-two-sentences", title: short.title, kind: "rule", who: { company: "main", person: tao.id } },
    { name: "order-more-tyres", title: tyres.title, kind: "skill", who: { company: "main", team: "Workshop" } },
    { name: "say-prices-in-euros", title: "Say prices in euros", kind: "rule", who: { company: "main" } },
  ]);
  assert.equal(littledb.rows[1]!.description, "Order more tyres: A tyre runs low", "the assistant chooses by this line");

  const all = ["Say prices in euros"];
  assert.deepEqual(await sees(tao.cookie), { yours: [short.title], team: [tyres.title], company: all });
  assert.deepEqual(await sees(una.cookie), { yours: [], team: [tyres.title], company: all });
  assert.deepEqual(await sees(eva.cookie), { yours: [], team: [], company: all });
  assert.deepEqual([(await page(una.cookie)).team.skills[0]!.by, (await page(tao.cookie)).team.skills[0]!.by], ["Tao", "You"]);
  assert.ok(asked.every(({ path, key }) => path.startsWith("/v1/additions") && key === "Bearer ldb_for_tests"));
});

test("nobody reads or changes a skill of another person or another team", async t => {
  inLittleDB(t);
  await write(tao.cookie, mine(tao), short);
  await write(tao.cookie, workshop, tyres);
  const read = (cookie: string, id: string, owner: Record<string, string>) => status("GET", `/api/skills/${id}?${new URLSearchParams(owner)}`, cookie);
  assert.equal(await read(tao.cookie, "add_1", mine(tao)), 200);
  for (const cookie of [una.cookie, eva.cookie, ada]) {
    assert.equal(await read(cookie, "add_1", mine(tao)), 404, "an admin is not let in either");
    assert.equal(await read(cookie, "add_1", mine(cookie === una.cookie ? una : eva)), 404, "and the skill's own number does not help");
    assert.equal(await status("DELETE", "/api/skills/add_1", cookie, { owner: mine(tao) }), 403);
    assert.equal(await write(cookie, mine(tao), { ...short, title: "Not mine" }), 403);
  }
  assert.equal(await read(eva.cookie, "add_2", workshop), 404);
  assert.equal((await page(eva.cookie, "Workshop")).shown, "Field", "she can't choose another team");
  assert.equal((await page(ada, "Field")).shown, "Field", "an admin can");
  assert.equal(await write(eva.cookie, workshop, tyres), 403);
  assert.equal(await write(una.cookie, company, tyres), 403, "only an admin writes for everyone");
  assert.equal(await status("POST", "/api/skills", "", { owner: workshop, ...tyres }), 401);
  assert.deepEqual(littledb.rows.map(({ state }) => state), ["live", "live"]);
});

test("a skill can change, go to other people and go away", async t => {
  inLittleDB(t);
  await write(tao.cookie, mine(tao), tyres);
  const change = (id: string, body: object) => status("PATCH", `/api/skills/${id}`, tao.cookie, body);
  const what = async (id: string, owner: Record<string, string>) => (await call("GET", `/api/skills/${id}?${new URLSearchParams(owner)}`, { cookie: tao.cookie })).json();
  assert.deepEqual(await what("add_1", mine(tao)), tyres);

  const later = { ...tyres, title: "Order tyres", when: "Fewer than five are left" };
  assert.equal(await change("add_1", { owner: mine(tao), to: mine(tao), ...later }), 200);
  assert.deepEqual([await what("add_1", mine(tao)), littledb.rows.length], [later, 1]);
  // LittleDB keeps who gets one, and what kind it is, for good. So another one is written, and the old one goes.
  assert.equal(await change("add_1", { owner: mine(tao), to: workshop, ...later }), 200);
  assert.deepEqual(littledb.rows.map(({ who, state }) => [Object.keys(who).at(-1), state]), [["person", "removed"], ["team", "live"]]);
  assert.equal(await change("add_2", { owner: workshop, to: workshop, title: later.title, what: "Always look up the last order." }), 200);
  assert.deepEqual((await page(una.cookie)).team.skills.map(({ title, always }) => [title, always]), [[later.title, true]]);
  assert.equal(await change("add_3", { owner: workshop, to: company, ...later }), 403, "he is no admin");
  assert.equal(await status("DELETE", "/api/skills/add_3", una.cookie, { owner: workshop }), 200);
  assert.deepEqual(await sees(tao.cookie), { yours: [], team: [], company: [] });
  assert.deepEqual([await write(tao.cookie, workshop, tyres), await write(una.cookie, workshop, tyres)], [200, 409], "one name for the same people");
});

test("what it learned waits for a yes, and what comes with the assistant can't be changed here", async t => {
  inLittleDB(t);
  const row = (id: string, more: object) => littledb.rows.push({
    id, kind: "rule", version: 1, state: "live", createdAt: "2026-12-30T08:00:00.000Z", updatedAt: "2026-12-30T08:00:00.000Z", text: "Say it plainly.", ...more,
  } as never);
  row("add_a", { name: "ask-for-the-frame-number", who: { company: "main", team: "Workshop" }, from: "reviewer", state: "proposed" });
  row("add_b", { name: "be-kind", who: {}, from: "developer" });
  row("add_c", { name: "another-team", who: { company: "main", team: "Office" }, from: "people", by: { person: "u_9" } });
  const { team, company: everyone } = await page(una.cookie);
  assert.deepEqual([team.skills.map(({ title, waiting }) => [title, waiting]), everyone.skills.map(({ title, fixed }) => [title, fixed])], [[["Ask for the frame number", true]], [["Be kind", true]]]);
  assert.equal(await status("PATCH", "/api/skills/add_a", una.cookie, { owner: workshop, use: true }), 200);
  assert.equal(littledb.rows[0]!.state, "live");
  assert.equal(await status("DELETE", "/api/skills/add_b", ada, { owner: company }), 409);
  assert.equal(await status("GET", "/api/skills/add_c?kind=company", ada), 404, "another team's is not the company's");
});

test("a shared assistant has skills of its own, which go with it", async t => {
  inLittleDB(t);
  const made = await call("POST", "/api/assistants", { cookie: tao.cookie, body: { name: "Finance", does: "Invoices", stone: 2, people: [eva.id], team: false, writers: null } });
  const { id } = await made.json() as { id: string };
  assert.equal(await write(eva.cookie, { kind: "assistant", id }, { ...short, title: "Ask for the receipt" }), 200);
  assert.deepEqual([(await sees(tao.cookie)).assistants, (await sees(una.cookie)).assistants], [[["Ask for the receipt"]], undefined]);
  assert.equal(await write(una.cookie, { kind: "assistant", id }, short), 403);
  assert.deepEqual(littledb.rows[0]!.who, { company: "main", team: `assistant-${id}` });
});

test("a title in any script gets a name", () => {
  assert.deepEqual(["Order more tyres!", "Größe zuerst", "先問尺寸"].map(nameOf), ["order-more-tyres", "gro-e-zuerst", `skill-${Buffer.from("先問尺寸").toString("hex").slice(0, 32)}`]);
});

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
  assert.deepEqual(await comes(tao.cookie, { littledb_sign_in_error: "refused" }), [303, `/skills?failed=${id}`]);
  assert.deepEqual(await comes(una.cookie, { littledb_sign_in: `code-${id}` }), [303, `/skills?failed=${id}`], "somebody else can't take it");
  assert.deepEqual(await apps(tao.cookie), { yours: ["Calendar: connect"], team: [], company: [] });
  assert.deepEqual(await comes(tao.cookie, { littledb_sign_in: `code-${id}` }), [303, "/c/chat-1?say=hi"]);
  for (const elsewhere of ["https://evil.example/", "//evil.example", "/\\evil.example", "/.//evil.example", "javascript:alert(1)"]) {
    assert.deepEqual(await comes(tao.cookie, { littledb_sign_in: `code-${id}`, from: elsewhere }), [303, "/skills"], elsewhere);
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
