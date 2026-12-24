import assert from "node:assert/strict";
import { globSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

process.env.DATA_FOLDER = mkdtempSync(join(tmpdir(), "assistant-"));
delete process.env.NEXT_PUBLIC_AGENT_URL;
delete process.env.LITTLEDB_USER_SECRET;
const printed = mock.method(console, "log", () => {}).mock;
mock.method(console, "warn", () => {});

const root = fileURLToPath(new URL("..", import.meta.url));
const site = "http://127.0.0.1:3000";
type Handler = (request: Request, context: { params: Promise<object> }) => Promise<Response>;
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

/** Calls a route the way Next.js does. `body` is sent as JSON, from the app's own page. */
async function call(method: string, path: string, { cookie, body, origin = site }: { cookie?: string; body?: unknown; origin?: string } = {}) {
  const url = new URL(path, site);
  const [file, params] = url.pathname.startsWith("/api/auth/") ? ["api/auth/[...all]", {}]
    : /^\/api\/people\/(.+)$/u.test(url.pathname) ? ["api/people/[id]", { id: url.pathname.split("/").at(-1) }]
      : [url.pathname.slice(1), {}];
  const route = await import(pathToFileURL(join(root, "app", file, "route.ts")).href) as Record<string, Handler>;
  return route[method]!(new Request(url, {
    method,
    headers: { host: url.host, origin, "content-type": "application/json", ...cookie && { cookie } },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), { params: Promise.resolve(params) });
}

const cookieOf = (response: Response) => response.headers.getSetCookie().map(cookie => cookie.split(";")[0]).join("; ");
const signIn = (email: string, password: string) => call("POST", "/api/auth/sign-in/email", { body: { email, password } });
type Row = { id: string; name: string; email: string; role: string; team: string; state: string };
const people = async (cookie: string) => (await (await call("GET", "/api/people", { cookie })).json() as { people: Row[] }).people;
const find = async (cookie: string, email: string) => (await people(cookie)).find(person => person.email === email);
const lastMail = () => String(printed.calls.at(-1)!.arguments[0]);

const ada = { name: "Ada Spoke", email: "ada.spoke@pebble-bikes.example", password: "wheels and gears" };
let admin = "";

/** Invites a person and lets them join. */
async function member(name: string, change: { role?: string; team?: string } = {}) {
  const email = `${name.toLowerCase()}@pebble-bikes.example`;
  const invited = await call("POST", "/api/people", { cookie: admin, body: { email, role: "member", team: "Workshop", ...change } });
  assert.equal(invited.status, 200);
  const { link } = await invited.json() as { link: string };
  const invitation = link.split("/").at(-1)!;
  const joined = await call("POST", "/api/join", { body: { invitation, name, password: "a long password" } });
  assert.equal(joined.status, 200);
  return { cookie: cookieOf(joined), email, invitation, id: (await find(admin, email))!.id };
}

test("the first account is the admin, and then sign-up closes", async () => {
  const both = await Promise.all([ada, { ...ada, email: "someone@else.example" }].map(body => call("POST", "/api/sign-up", { body })));
  assert.deepEqual(both.map(({ status }) => status).sort(), [200, 403], "two people at the same moment");
  const first = both.findIndex(({ status }) => status === 200);
  admin = cookieOf(both[first]!);
  const [person, ...others] = await people(admin);
  assert.equal(others.length, 0);
  assert.equal(person!.role, "admin");
  ada.email = person!.email;

  assert.equal((await call("POST", "/api/sign-up", { body: { ...ada, email: "late@pebble-bikes.example" } })).status, 403);
  const direct = await call("POST", "/api/auth/sign-up/email", { body: { ...ada, email: "late@pebble-bikes.example" } });
  assert.equal(direct.status, 404);
});

test("an invitation makes one account, with the email, role and team the admin chose", async () => {
  const una = await member("Una", { team: "Workshop" });
  assert(lastMail().includes(`/join/${una.invitation}`), "the link is printed in the terminal");
  const { name, role, team, state } = (await find(admin, una.email))!;
  assert.deepEqual({ name, role, team, state }, { name: "Una", role: "member", team: "Workshop", state: "active" });
  assert.equal((await call("POST", "/api/join", { body: { invitation: una.invitation, name: "Again", password: "a long password" } })).status, 404);
  assert.equal((await call("POST", "/api/people", { cookie: admin, body: { email: una.email.toUpperCase(), role: "admin", team: "Office" } })).status, 409);

  const invite = async (body: object) => (await (await call("POST", "/api/people", { cookie: admin, body })).json() as { link: string }).link;
  const link = await invite({ email: "ivo@pebble-bikes.example", role: "member", team: "workshop" });
  assert.equal(await invite({ email: "ivo@pebble-bikes.example", role: "member", team: "Field" }), link, "asking again gives the same link");
  const ivo = (await find(admin, "ivo@pebble-bikes.example"))!;
  assert.deepEqual([ivo.state, ivo.team], ["invited", "Field"]);
  await call("DELETE", `/api/people/${ivo.id}`, { cookie: admin });
  const late = await call("POST", "/api/join", { body: { invitation: link.split("/").at(-1), name: "Ivo", password: "a long password" } });
  assert.equal(late.status, 404, "an invitation the admin removed");
});

test("a team keeps the spelling it already has", async () => {
  const kim = await member("Kim", { team: "WORKSHOP" });
  assert.equal((await find(admin, kim.email))!.team, "Workshop");
});

test("a wrong password and an unknown email get the same answer", async () => {
  const [wrong, unknown] = await Promise.all([signIn(ada.email, "not the password"), signIn("nobody@pebble-bikes.example", "not the password")]);
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(await wrong.text(), await unknown.text());
  const [known, stranger] = await Promise.all([ada.email, "nobody@pebble-bikes.example"].map(email => call("POST", "/api/auth/request-password-reset", { body: { email } })));
  assert.equal(known!.status, stranger!.status);
  assert.equal(await known!.text(), await stranger!.text());
});

test("a forgotten password is changed with the printed link, once", async () => {
  const mina = await member("Mina");
  await call("POST", "/api/auth/request-password-reset", { body: { email: mina.email } });
  const link = new URL(/http\S+/u.exec(lastMail())![0]);
  assert.equal(link.pathname, "/reset-password");
  const reset = () => call("POST", "/api/auth/reset-password", { body: { token: link.searchParams.get("token"), newPassword: "another password" } });
  assert.equal((await reset()).status, 200);
  assert.equal((await reset()).status, 400);
  assert.equal((await call("POST", "/api/agent-token", { cookie: mina.cookie })).status, 401, "old sessions end");
  assert.equal((await signIn(link.searchParams.get("email")!, "another password")).status, 200);
});

test("every app route refuses a signed-out request, except the ones people need to sign in", async () => {
  const open = new Set(["app/api/auth/[...all]/route.ts", "app/api/join/route.ts", "app/api/sign-up/route.ts"]);
  const files = globSync("app/api/**/route.ts", { cwd: root });
  assert(files.length > open.size);
  // The tool route reads the call before it asks who is calling, so this is a whole one.
  const toolCall = { v: 1, tool: "company_calendar", input: {}, toolCallId: "call", scope: "assistant", sessionId: "main" };
  for (const file of files.filter(each => !open.has(each))) {
    const route = await import(pathToFileURL(join(root, file)).href) as Record<string, Handler | undefined>;
    for (const method of methods.filter(each => route[each])) {
      const path = file.replace(/^app|\/route\.ts$/gu, "").replace("[id]", "somebody");
      assert.equal((await call(method, path, { body: method === "GET" ? undefined : toolCall })).status, 401, `${method} ${path}`);
    }
  }
});

test("every page inside the app asks who is signed in", () => {
  const pages = globSync("app/(app)/**/page.tsx", { cwd: root });
  assert(pages.length > 0);
  for (const page of pages) assert.match(readFileSync(join(root, page), "utf8"), /await (?:member|admin)Page\(\)/u, page);
});

test("the browser cannot reach Better Auth's own admin routes", async () => {
  for (const path of ["impersonate-user", "set-user-password", "list-users", "create-user", "set-role"]) {
    assert.equal((await call("POST", `/api/auth/admin/${path}`, { cookie: admin, body: {} })).status, 404, path);
  }
});

test("a member cannot use the People routes, and nobody can change a role or a team from Settings", async () => {
  const tao = await member("Tao");
  const una = (await find(admin, "una@pebble-bikes.example"))!;
  for (const [method, path, body] of [
    ["GET", "/api/people"],
    ["POST", "/api/people", { email: "x@pebble-bikes.example", role: "admin", team: "Office" }],
    ["PATCH", `/api/people/${una.id}`, { role: "admin" }],
    ["PATCH", `/api/people/${tao.id}`, { role: "admin" }],
    ["DELETE", `/api/people/${una.id}`],
  ] as const) assert.equal((await call(method, path, { cookie: tao.cookie, body })).status, 403, `${method} ${path}`);

  for (const body of [{ role: "admin" }, { team: "Office" }, { banned: false }]) {
    await call("POST", "/api/auth/update-user", { cookie: tao.cookie, body: { name: "Tao Bell", ...body } });
  }
  const { role, team } = (await find(admin, tao.email))!;
  assert.deepEqual({ role, team }, { role: "member", team: "Workshop" });
  assert.equal((await call("POST", "/api/auth/update-user", { cookie: tao.cookie, body: { name: "Tao Bell" } })).status, 200);
  assert.equal((await find(admin, tao.email))!.name, "Tao Bell");
});

test("a request from another website is refused", async () => {
  const body = { email: "x@pebble-bikes.example", role: "admin", team: "Office" };
  assert.equal((await call("POST", "/api/people", { cookie: admin, body, origin: "https://elsewhere.example" })).status, 403);
  assert.equal((await call("POST", "/api/sign-up", { body: ada, origin: "https://elsewhere.example" })).status, 403);
});

test("an admin changes other people, and not themselves", async () => {
  const rio = await member("Rio");
  const me = (await find(admin, ada.email))!;
  assert.equal((await call("PATCH", `/api/people/${me.id}`, { cookie: admin, body: { role: "member" } })).status, 409);
  assert.equal((await call("DELETE", `/api/people/${me.id}`, { cookie: admin })).status, 409);
  assert.equal((await call("PATCH", `/api/people/${rio.id}`, { cookie: admin, body: { team: "a/b" } })).status, 400);
  assert.equal((await call("PATCH", `/api/people/${rio.id}`, { cookie: admin, body: { role: "admin", team: "Office" } })).status, 200);
  assert.equal((await call("GET", "/api/people", { cookie: rio.cookie })).status, 200, "the new role counts at once");
});

test("a blocked person is signed out and cannot sign in until they are allowed again", async () => {
  const joe = await member("Joe");
  const block = (blocked: boolean) => call("PATCH", `/api/people/${joe.id}`, { cookie: admin, body: { blocked } });
  assert.equal((await block(true)).status, 200);
  assert.equal((await find(admin, joe.email))!.state, "blocked");
  assert.equal((await call("POST", "/api/agent-token", { cookie: joe.cookie })).status, 401);
  const refused = await signIn(joe.email, "a long password");
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /Ask an admin/u);
  assert.equal((await block(false)).status, 200);
  assert.equal((await signIn(joe.email, "a long password")).status, 200);
});

test("what the assistant watches for a person is paused while they are blocked", async t => {
  const lea = await member("Lea");
  connect(t);
  const status: Record<string, string> = { stock: "armed", theirs: "paused", over: "disarmed", dealers: "armed", gone: "armed" };
  const seen: string[] = [];
  let down = false;
  t.mock.method(globalThis, "fetch", async (address: URL, init: RequestInit) => {
    const { method, headers } = new Request(address, init);
    const { sub } = JSON.parse(Buffer.from(headers.get("x-little-user")!.split(".")[1]!, "base64url").toString()) as { sub: string };
    assert.equal(sub, lea.id, "LittleDB is asked as the person");
    if (down) return new Response(null, { status: 503 });
    const path = address.href.replace("https://agents.example/c/lc_test/triggers", "");
    seen.push(`${method} ${path}`);
    const triggers = Object.entries(status).map(([id, status]) => ({ id, status }));
    if (method === "GET") return Response.json(path ? { triggers: triggers.slice(3), nextCursor: null } : { triggers: triggers.slice(0, 3), nextCursor: "over" });
    const [, id, action] = path.split("/");
    if (id === "gone") return new Response(null, { status: 404 });
    status[id!] = action === "pause" ? "paused" : "armed";
    return Response.json({});
  });
  t.mock.method(console, "error", () => {});
  const block = (blocked: boolean) => call("PATCH", `/api/people/${lea.id}`, { cookie: admin, body: { blocked } });

  assert.equal((await block(true)).status, 200);
  assert.deepEqual(seen.splice(0), ["GET ", "GET ?cursor=over", "POST /stock/pause", "POST /dealers/pause", "POST /gone/pause"]);
  assert.equal((await block(false)).status, 200);
  assert.deepEqual(seen.splice(0).sort(), ["POST /dealers/resume", "POST /gone/resume", "POST /stock/resume"], "the person's own pause stays");

  down = true;
  const refused = await block(true);
  assert.equal(refused.status, 502);
  assert.match(await refused.text(), /Lea is blocked, but Pebble still watches/u);
  assert.equal((await find(admin, lea.email))!.state, "blocked");
  assert.equal((await call("POST", "/api/agent-token", { cookie: lea.cookie })).status, 401);
  down = false;
  for (const blocked of [false, true]) assert.equal((await block(blocked)).status, 200);
  assert.equal(status.stock, "paused", "blocking them again pauses it");
});

test("the token names the person, their team and their memory role, whatever the request says", async t => {
  assert.equal((await call("POST", "/api/agent-token", { cookie: admin })).status, 503, "not connected");
  connect(t);
  const max = await member("Max", { team: "Field" });
  const claims = async (cookie: string) => {
    const response = await call("POST", "/api/agent-token?team=Office&role=admin", { cookie, body: { team: "Office", role: "admin", roles: ["executive"], user: "x" } });
    const { token } = await response.json() as { token: string };
    return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as Record<string, unknown> & { exp: number; iat: number };
  };
  const his = await claims(max.cookie);
  assert.deepEqual([his.sub, his.aud, his.keys, his.roles, his.name], [max.id, "lc_test", { team: "Field" }, ["staff"], "Max"]);
  assert.equal(his.exp - his.iat, 3600);
  assert.deepEqual((await claims(admin)).roles, ["executive"]);

  const { chatsOf } = await import("../lib/people.ts");
  const chats = (team: string) => chatsOf({ id: max.id, team });
  assert.deepEqual(chats("Field"), { main: ["main"], since: 0 });

  // Two teams can read the same notes. The person's own team stays what it was.
  const { db } = await import("../lib/db.ts");
  const { teamNotes } = await import("../lib/schema.ts");
  db().insert(teamNotes).values({ team: "Field", notes: "Sales" }).run();
  t.after(() => { db().delete(teamNotes).run(); });
  assert.deepEqual((await claims(max.cookie)).keys, { team: "Sales" });

  // Other notes start a new main conversation, once. A new team that reads the same notes doesn't.
  const { main, since } = chats("Field");
  assert.deepEqual(main, ["main", "main-2"]);
  assert(since > 0 && since <= Date.now());
  assert.deepEqual(chats("Sales"), { main, since });
  assert.deepEqual(chats("Office").main, ["main", "main-2", "main-3"]);
});

test("a person stays in the list until LittleDB has deleted everything about them", async t => {
  const sam = await member("Sam");
  connect(t);
  const answers = [() => Response.json({ complete: false }), () => new Response(null, { status: 500 }), () => Response.json({ complete: true })];
  const seen: Request[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    seen.push(new Request(url, init));
    return answers[seen.length - 1]!();
  });
  t.mock.method(console, "error", () => {});
  const remove = async () => (await (await call("DELETE", `/api/people/${sam.id}`, { cookie: admin })).json() as { removed: boolean }).removed;

  for (const attempt of ["not finished", "an error"]) {
    assert.equal(await remove(), false, attempt);
    assert.equal((await find(admin, sam.email))!.state, "removing");
  }
  assert.equal((await call("POST", "/api/agent-token", { cookie: sam.cookie })).status, 401);
  assert.equal((await call("PATCH", `/api/people/${sam.id}`, { cookie: admin, body: { blocked: false } })).status, 409);
  assert.equal(await remove(), true);
  assert.equal(await find(admin, sam.email), undefined);
  assert.equal((await signIn(sam.email, "a long password")).status, 401);

  assert.deepEqual(seen.map(({ method, url }) => `${method} ${url}`), Array(3).fill("DELETE https://agents.example/c/lc_test/users/me"));
  const token = JSON.parse(Buffer.from(seen[0]!.headers.get("x-little-user")!.split(".")[1]!, "base64url").toString()) as { sub: string; use: string };
  assert.deepEqual([token.sub, token.use], [sam.id, "delete"]);
});

test("the calendar tool shows a person their own team's dates, and refuses a call without a proof", async t => {
  process.env.APP_TOOL_SECRET = "a secret for tests only";
  t.after(() => { delete process.env.APP_TOOL_SECRET; });
  const eve = await member("Eve", { team: "Field" });
  const { calendarTool, signPerson } = await import("../agents/assistant/calendar.ts");
  const { POST } = await import("../app/api/tools/route.ts");
  let proof: (request: Request) => Request = request => request;
  t.mock.method(globalThis, "fetch", (request: Request) => POST(proof(request)));
  const ask = (person?: string) => calendarTool(() => person).execute!({ from: "2027-01-01" }, { toolCallId: "test", messages: [], context: {} } as never) as unknown as Promise<{ events: { title: string }[] }>;

  assert.deepEqual((await ask(eve.id)).events.map(({ title }) => title), ["Closed", "Dealer round, north and south", "Bike fair"]);
  await assert.rejects(ask(), /401/u);
  await assert.rejects(ask("somebody"), /401/u);
  for (const wrong of [await signPerson("another secret", eve.id), await signPerson("a secret for tests only", eve.id, Date.now() - 3_600_000)]) {
    proof = request => new Request(request, { headers: { ...Object.fromEntries(request.headers), "x-person": wrong } });
    await assert.rejects(ask(eve.id), /401/u);
  }
});

/** Pretends the assistant is deployed, for one test. */
function connect(t: { after(run: () => void): void }) {
  process.env.NEXT_PUBLIC_AGENT_URL = "https://agents.example/c/lc_test";
  process.env.LITTLEDB_USER_SECRET = "a secret for tests only";
  t.after(() => {
    delete process.env.NEXT_PUBLIC_AGENT_URL;
    delete process.env.LITTLEDB_USER_SECRET;
  });
}
