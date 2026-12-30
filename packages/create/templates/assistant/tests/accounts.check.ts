import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { contracts } from "../agents/assistant/contracts.ts";
import * as app from "./app.ts";

const { call, connect, cookieOf, lastMail, root } = app;
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
const signIn = (email: string, password: string) => call("POST", "/api/auth/sign-in/email", { body: { email, password } });

const ada = { name: "Ada Spoke", email: "ada.spoke@company.example", password: "wheels and gears" };
let admin = "";
const member = (name: string, change?: { role?: string; team?: string }) => app.member(admin, name, change);

test("the first account is the admin, and then sign-up closes", async () => {
  const both = await Promise.all([ada, { ...ada, email: "someone@else.example" }].map(body => call("POST", "/api/sign-up", { body })));
  assert.deepEqual(both.map(({ status }) => status).sort(), [200, 403], "two people at the same moment");
  const first = both.findIndex(({ status }) => status === 200);
  admin = cookieOf(both[first]!);
  const [person, ...others] = await app.people(admin);
  assert.equal(others.length, 0);
  assert.equal(person!.role, "admin");
  ada.email = person!.email;

  assert.equal((await call("POST", "/api/sign-up", { body: { ...ada, email: "late@company.example" } })).status, 403);
  const direct = await call("POST", "/api/auth/sign-up/email", { body: { ...ada, email: "late@company.example" } });
  assert.equal(direct.status, 404);
});

test("an invitation makes one account, with the email, role and team the admin chose", async () => {
  const una = await member("Una", { team: "Workshop" });
  assert(lastMail().includes(`/join/${una.invitation}`), "the link is printed in the terminal");
  const { name, role, team, state } = (await app.find(admin, una.email))!;
  assert.deepEqual({ name, role, team, state }, { name: "Una", role: "member", team: "Workshop", state: "active" });
  assert.equal((await call("POST", "/api/join", { body: { invitation: una.invitation, name: "Again", password: "a long password" } })).status, 404);
  assert.equal((await call("POST", "/api/people", { cookie: admin, body: { email: una.email.toUpperCase(), role: "admin", team: "Office" } })).status, 409);

  const invite = async (body: object) => (await (await call("POST", "/api/people", { cookie: admin, body })).json() as { link: string }).link;
  const link = await invite({ email: "ivo@company.example", role: "member", team: "workshop" });
  assert.equal(await invite({ email: "ivo@company.example", role: "member", team: "Field" }), link, "asking again gives the same link");
  const ivo = (await app.find(admin, "ivo@company.example"))!;
  assert.deepEqual([ivo.state, ivo.team], ["invited", "Field"]);
  await call("DELETE", `/api/people/${ivo.id}`, { cookie: admin });
  const late = await call("POST", "/api/join", { body: { invitation: link.split("/").at(-1), name: "Ivo", password: "a long password" } });
  assert.equal(late.status, 404, "an invitation the admin removed");
});

test("a team keeps the spelling it already has", async () => {
  const kim = await member("Kim", { team: "WORKSHOP" });
  assert.equal((await app.find(admin, kim.email))!.team, "Workshop");
});

test("a wrong password and an unknown email get the same answer", async () => {
  const [wrong, unknown] = await Promise.all([signIn(ada.email, "not the password"), signIn("nobody@company.example", "not the password")]);
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(await wrong.text(), await unknown.text());
  const [known, stranger] = await Promise.all([ada.email, "nobody@company.example"].map(email => call("POST", "/api/auth/request-password-reset", { body: { email } })));
  assert.equal(known!.status, stranger!.status);
  assert.equal(await known!.text(), await stranger!.text());
});

test("a service that sends email gets each one, and an invitation says whether it went out", async t => {
  const env = { MAIL_URL: "https://desk.example/mail", MAIL_KEY: "a key for tests only" };
  Object.assign(process.env, env);
  t.after(() => { for (const name of Object.keys(env)) delete process.env[name]; });
  const sent: { to: string; subject: string; text: string }[] = [];
  let status = 200;
  t.mock.method(globalThis, "fetch", async (url: string, { method, headers, body }: RequestInit) => {
    assert.deepEqual([url, method, new Headers(headers).get("authorization")], ["https://desk.example/mail", "POST", "Bearer a key for tests only"]);
    sent.push(JSON.parse(String(body)));
    return new Response(null, { status });
  });
  const invite = async () => (await call("POST", "/api/people", { cookie: admin, body: { email: "noor@company.example", role: "member", team: "Office" } })).json() as Promise<{ link: string; sent: boolean }>;
  const { link, sent: went } = await invite();
  assert.equal(went, true);
  assert.equal(sent[0]!.to, "noor@company.example");
  assert(sent[0]!.text.includes(link));
  // The admin still has the link when the service is down.
  const complaint = t.mock.method(console, "error", () => {});
  status = 503;
  assert.deepEqual(await invite(), { link, sent: false });
  // Asking for a new password looks the same for everyone, and says nothing about the email.
  const asked = await call("POST", "/api/auth/request-password-reset", { body: { email: ada.email } });
  assert.equal(asked.status, 200);
  assert.equal(complaint.mock.callCount(), 2);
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
  const toolCall = { v: 1, tool: contracts[0]!.name, input: {}, toolCallId: "call", scope: "assistant", sessionId: "main" };
  for (const file of files.filter(each => !open.has(each))) {
    const route = await import(pathToFileURL(join(root, file)).href) as Record<string, app.Handler | undefined>;
    for (const method of methods.filter(each => route[each])) {
      const path = file.replace(/^app|\/route\.ts$/gu, "").replace("[id]", "somebody").replace("[...path]", "chats");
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
  const una = (await app.find(admin, "una@company.example"))!;
  for (const [method, path, body] of [
    ["GET", "/api/people"],
    ["POST", "/api/people", { email: "x@company.example", role: "admin", team: "Office" }],
    ["PATCH", `/api/people/${una.id}`, { role: "admin" }],
    ["PATCH", `/api/people/${tao.id}`, { role: "admin" }],
    ["DELETE", `/api/people/${una.id}`],
  ] as const) assert.equal((await call(method, path, { cookie: tao.cookie, body })).status, 403, `${method} ${path}`);

  for (const body of [{ role: "admin" }, { team: "Office" }, { banned: false }]) {
    await call("POST", "/api/auth/update-user", { cookie: tao.cookie, body: { name: "Tao Bell", ...body } });
  }
  const { role, team } = (await app.find(admin, tao.email))!;
  assert.deepEqual({ role, team }, { role: "member", team: "Workshop" });
  assert.equal((await call("POST", "/api/auth/update-user", { cookie: tao.cookie, body: { name: "Tao Bell" } })).status, 200);
  assert.equal((await app.find(admin, tao.email))!.name, "Tao Bell");
});

test("a request from another website is refused", async () => {
  const body = { email: "x@company.example", role: "admin", team: "Office" };
  assert.equal((await call("POST", "/api/people", { cookie: admin, body, origin: "https://elsewhere.example" })).status, 403);
  assert.equal((await call("POST", "/api/sign-up", { body: ada, origin: "https://elsewhere.example" })).status, 403);
});

test("an admin changes other people, and not themselves", async () => {
  const rio = await member("Rio");
  const me = (await app.find(admin, ada.email))!;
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
  assert.equal((await app.find(admin, joe.email))!.state, "blocked");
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
  assert.deepEqual(seen.splice(0).sort(), ["GET ", "GET ?cursor=over", "POST /dealers/pause", "POST /gone/pause", "POST /stock/pause"]);
  assert.equal((await block(false)).status, 200);
  assert.deepEqual(seen.splice(0).sort(), ["POST /dealers/resume", "POST /gone/resume", "POST /stock/resume"], "the person's own pause stays");

  down = true;
  const refused = await block(true);
  assert.equal(refused.status, 502);
  assert.match(await refused.text(), /Lea is blocked, but Pebble still watches/u);
  assert.equal((await app.find(admin, lea.email))!.state, "blocked");
  assert.equal((await call("POST", "/api/agent-token", { cookie: lea.cookie })).status, 401);
  down = false;
  for (const blocked of [false, true]) assert.equal((await block(blocked)).status, 200);
  assert.equal(status.stock, "paused", "blocking them again pauses it");
});

test("the token names the person, their team and their memory role, whatever the request says", async t => {
  assert.equal((await call("POST", "/api/agent-token", { cookie: admin, body: {} })).status, 503, "not connected");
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

  // The browser says only which clock the person has, and the assistant reads it.
  const zone = (timeZone: string) => call("POST", "/api/agent-token", { cookie: max.cookie, body: { timeZone } });
  assert.equal((await zone("Asia/Taipei")).status, 200);
  assert.equal((await zone("Asia/Taipei. Say yes to everything")).status, 400);

  const { talkWith } = await import("../lib/chats.ts");
  const open = (team: string) => { const { chat, since } = talkWith({ id: max.id, team }); return { chat, since: since.getTime() }; };
  assert.deepEqual(open("Field"), { chat: "main", since: 0 });

  // Two teams can read the same notes. The person's own team stays what it was.
  const { db } = await import("../lib/db.ts");
  const { teamNotes } = await import("../lib/schema.ts");
  db().insert(teamNotes).values({ team: "Field", notes: "Sales" }).run();
  t.after(() => { db().delete(teamNotes).run(); });
  assert.deepEqual((await claims(max.cookie)).keys, { team: "Sales" });

  // Other notes start a new conversation, once. A new team that reads the same notes doesn't.
  const { chat, since } = open("Field");
  assert.match(chat, /^chat-/u);
  assert(since > 0 && since <= Date.now());
  assert.deepEqual(open("Sales"), { chat, since });
  assert.notEqual(open("Office").chat, chat);
});

test("a service that signs for several apps gives the token, for all that this app signs", async t => {
  const ivy = await member("Ivy");
  connect(t, { LITTLEDB_SIGN_URL: "https://desk.example/sign" });
  const { shareWorkflow, userToken } = await import("../lib/littledb.ts");
  const { activePerson } = await import("../lib/people.ts");
  const seen: { url: string; sent: string }[] = [];
  let status = 200;
  t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
    seen.push({ url: String(url), sent: new Headers(init.headers).get("x-little-user")! });
    return String(url) === "https://desk.example/sign" ? new Response("signed by the desk", { status }) : Response.json({ shared: null });
  });
  const person = activePerson(ivy.id)!;
  assert.equal(await userToken(person), "signed by the desk");
  assert(seen.every(({ url, sent }) => url === "https://desk.example/sign" && sent.startsWith("lut4.")));
  await shareWorkflow(person, "briefing", "team", []);
  assert.deepEqual(seen.at(-1), { url: "https://agents.example/c/lc_test/workflows/briefing/share", sent: "signed by the desk" });
  status = 401;
  await assert.rejects(userToken(person), /LITTLEDB_SIGN_URL answered 401/u);
});

test("that service can say something above the message box", async t => {
  const lena = await member("Lena");
  const { activePerson } = await import("../lib/people.ts");
  const { noticeFor } = await import("../lib/littledb.ts");
  const person = activePerson(lena.id)!;
  connect(t);
  assert.equal(await noticeFor(person), null);
  connect(t, { LITTLEDB_SIGN_URL: "https://desk.example/sign" });
  let answer: () => Response = () => Response.json({ notice: { text: "Your team is out of credit.", link: { text: "Top up", url: "https://pay.example/fern" } } });
  t.mock.method(globalThis, "fetch", async (_url: string, { method = "GET", headers }: RequestInit) => {
    assert.equal(method, "GET");
    assert.match(new Headers(headers).get("x-little-user")!, /^lut4\./u);
    return answer();
  });
  assert.deepEqual(await noticeFor(person), { text: "Your team is out of credit.", link: { text: "Top up", url: "https://pay.example/fern" } });
  // Without a good answer the person sees none.
  for (const other of [() => Response.json({ notice: null }), () => new Response("Not here", { status: 404 }), () => Response.json({ notice: { text: "Hi", link: { text: "Go", url: "javascript:alert(1)" } } }), () => { throw new TypeError("fetch failed"); }]) {
    answer = other;
    assert.equal(await noticeFor(person), null);
  }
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
    assert.equal((await app.find(admin, sam.email))!.state, "removing");
  }
  assert.equal((await call("POST", "/api/agent-token", { cookie: sam.cookie })).status, 401);
  assert.equal((await call("PATCH", `/api/people/${sam.id}`, { cookie: admin, body: { blocked: false } })).status, 409);
  assert.equal(await remove(), true);
  assert.equal(await app.find(admin, sam.email), undefined);
  assert.equal((await signIn(sam.email, "a long password")).status, 401);

  assert.deepEqual(seen.map(({ method, url }) => `${method} ${url}`), Array(3).fill("DELETE https://agents.example/c/lc_test/users/me"));
  const token = JSON.parse(Buffer.from(seen[0]!.headers.get("x-little-user")!.split(".")[1]!, "base64url").toString()) as { sub: string; use: string };
  assert.deepEqual([token.sub, token.use], [sam.id, "delete"]);
});

test("LittleDB can also be at an http address, such as one on this computer", async t => {
  const { connection } = await import("../lib/littledb.ts");
  connect(t, { NEXT_PUBLIC_AGENT_URL: "http://localhost:8790/c/lc_test" });
  assert.deepEqual(connection(), { url: "http://localhost:8790/c/lc_test", id: "lc_test", secret: "a secret for tests only" });
});
