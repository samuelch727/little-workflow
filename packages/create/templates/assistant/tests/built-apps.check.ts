import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { Built, Whole } from "../lib/built-apps/apps.ts";
import type { Answer, Asks } from "../lib/built-apps/call.ts";
import { call, cookieOf, find, member, site } from "./app.ts";
import { clientSecret, depotKey, startDepot } from "./depot.ts";

type Member = Awaited<ReturnType<typeof member>>;
let ada = "", noa: Member, mina: Member, eva: Member, depot: Awaited<ReturnType<typeof startDepot>>;
before(async () => {
  depot = await startDepot();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  [noa, mina, eva] = [await member(ada, "Noa"), await member(ada, "Mina"), await member(ada, "Eva", { team: "Field" })];
});
after(() => depot.close());

const ask = async <T = any>(method: string, path: string, cookie: string, body?: unknown) => {
  const response = await call(method, path, { cookie, body });
  return { status: response.status, ...await response.json() as T };
};
const build = (cookie: string, draft: object) => ask<Built & { asks?: { inside: string }; message?: string }>("POST", "/api/built-apps", cookie, draft);
const change = (cookie: string, app: string, body: object) => ask<Whole & { message?: string }>("PATCH", `/api/built-apps/${app}`, cookie, body);
type Used = Answer & { asks?: Asks; message?: string; signIn?: string; answer?: any; error?: string };
/** With `allowed` the person says yes to what the card shows. A word in its place is the card that they said yes to. */
async function use(cookie: string, app: string, name: string, input: object = {}, allowed: boolean | string = false): Promise<Used & { status: number }> {
  const sends = (allowed?: string) => ask<Used>("POST", `/api/built-apps/${app}/calls`, cookie, { call: name, input, allowed });
  const first = await sends(typeof allowed === "string" ? allowed : undefined);
  return allowed === true && first.asks ? sends(first.asks.id) : first;
}
const whole = (cookie: string, app: string) => ask<Whole>("GET", `/api/built-apps/${app}`, cookie);
const bearer = { headers: { Authorization: "Bearer {token}" } };

/** Goes to the sign-in page and back, as a browser does. */
async function goes(cookie: string, app: string, as: string) {
  const { url } = await ask<{ url: string }>("POST", `/api/built-apps/${app}/sign-in`, cookie, {});
  const page = new URL(url);
  page.searchParams.set("as", as);
  const answer = await fetch(page, { redirect: "manual" });
  let back = answer.headers.get("location");
  if (!back) {
    const [, to, token] = /action="([^"]+)"[\s\S]*value="([^"]+)"/u.exec(await answer.text())!;
    const form = await sendForm(to!, { token: token! });
    assert.equal(form.status, 303);
    back = form.headers.get("location")!;
  }
  return { back: new URL(back, site), come: async (cookie: string) => { const at = new URL(back, site); return (await call("GET", at.pathname + at.search, { cookie })).headers.get("location"); } };
}
/** Without a cookie and from another site, as a browser sends it. */
async function sendForm(to: string, fields: Record<string, string>) {
  const { POST } = await import("../app/api/built-apps/back/[[...state]]/route.ts");
  return POST(new Request(to, { method: "POST", headers: { origin: depot.url }, body: new URLSearchParams(fields) }), { params: Promise.resolve({ state: new URL(to).pathname.split("/").slice(4) }) });
}

test("only admins build apps, and the people they let do it", async () => {
  assert.equal((await build(noa.cookie, { address: `${depot.url}/v2` })).status, 403);
  assert.equal((await ask("PATCH", `/api/people/${noa.id}`, noa.cookie, { builds: true })).status, 403);
  assert.equal((await ask("PATCH", `/api/people/${noa.id}`, ada, { builds: true })).status, 200);
  assert.equal((await find(ada, noa.email) as { builds?: boolean }).builds, true);
  // An address inside the network needs an admin all the same.
  const refused = await build(noa.cookie, { read: `${depot.url}/docs` });
  assert.equal(refused.status, 403);
  assert.match(refused.message!, /inside the company's network/u);
  assert.equal(depot.asked.length, 0, "nothing was sent there");
  const host = new URL(depot.url).host;
  assert.deepEqual((await build(ada, { read: `${depot.url}/docs` })).asks, { inside: host });
  assert.equal(depot.asked.length, 0);
  assert.equal((await ask("POST", "/api/built-apps/inside", noa.cookie, { host, allow: true })).status, 403);
  assert.equal((await ask("POST", "/api/built-apps/inside", ada, { host, allow: true })).status, 200);
});

test("Pebble reads the description, and the app is a draft until its owner shares it", async () => {
  depot.wants.who = "nothing";
  const built = await build(noa.cookie, { read: `${depot.url}/docs`, about: "The warehouse system. Sales looks up stock here.", use: ["look_up_stock", "find_orders", "reserve_bikes", "nothing"] });
  assert.deepEqual([built.app, built.title, built.address, built.problems], ["depot", "Depot", `${depot.url}/v2`, ["There is no call nothing."]]);
  assert.deepEqual((built.calls as { name: string; on?: true; asks?: true }[]).map(({ name, on, asks }) => [name, !!on, !!asks]), [["look_up_stock", true, false], ["find_orders", true, false], ["reserve_bikes", true, true], ["who_am_i", false, false], ["cancel_a_reservation", false, true]]);
  assert.deepEqual(built.signInSays, { person: { type: "http", scheme: "bearer" } });

  const found = await ask<{ calls: { app: string; call: string; asksFirst?: true; input: object }[] }>("GET", "/api/built-apps/calls?query=reserve%20a%20bike", noa.cookie);
  assert.deepEqual([found.calls[0]!.call, found.calls[0]!.asksFirst, found.calls[0]!.input], ["reserve_bikes", true, { type: "object", properties: { model: { type: "string", description: "Such as Trail 5" }, count: { type: "integer" }, customer: { type: "string" } }, required: ["model", "count"] }]);
  assert.deepEqual((await ask("GET", "/api/built-apps/calls?query=stock", mina.cookie)).calls, [], "nobody else has a draft");
  assert.equal((await use(mina.cookie, "depot", "look_up_stock")).status, 404);

  assert.deepEqual((await use(noa.cookie, "depot", "look_up_stock", { model: "Trail 5/a&b", sites: ["Utrecht", "Ghent"] })).answer, { model: "Trail 5/a&b", sites: "Utrecht,Ghent", free: 14, asked: "anyone" });
  assert.equal((await use(noa.cookie, "depot", "find_orders")).error, "It needs from.");
  assert.equal((await use(noa.cookie, "depot", "look_up_stock", { colour: "red" })).error, "It takes no colour. It takes model, sites.");
  assert.deepEqual(((await use(noa.cookie, "depot", "find_orders", { from: "24-12-2026" })) as { answer?: object }).answer, { error: "from must be YYYY-MM-DD" });
  assert.match((await use(noa.cookie, "depot", "who_am_i")).message!, /is off/u);

  // What changes something only shows what it would send.
  const reserve = { model: "Trail 5", count: 8, customer: "Mori Cycles" };
  const first = await use(noa.cookie, "depot", "reserve_bikes", reserve);
  const { id, ...card } = first.asks!;
  assert.deepEqual(card, { app: "Depot", title: "Reserve bikes", rows: [["model", "Trail 5"], ["count", "8"], ["customer", "Mori Cycles"]] });
  assert.equal(depot.reservations.length, 0);
  // A yes is for what the card showed, and counts once.
  assert.equal((await use(noa.cookie, "depot", "reserve_bikes", { ...reserve, count: 80 }, id)).status, 409);
  assert.equal(depot.reservations.length, 0);
  const again = (await use(noa.cookie, "depot", "reserve_bikes", reserve)).asks!.id;
  assert.deepEqual((await use(noa.cookie, "depot", "reserve_bikes", reserve, again)).answer, { id: "R-1" });
  const twice = await use(noa.cookie, "depot", "reserve_bikes", reserve, again);
  assert.deepEqual([twice.status, /Make the call again/u.test(twice.message!)], [409, true]);
  assert.equal((await use(noa.cookie, "depot", "reserve_bikes", reserve, "made up")).status, 409);
  assert.deepEqual(depot.reservations, [{ ...reserve, by: "anyone" }]);

  // Whoever builds it can change a call while the card is there.
  const late = (await use(noa.cookie, "depot", "reserve_bikes", reserve)).asks!.id, before = depot.asked.length;
  await build(noa.cookie, { app: "depot", calls: [{ name: "reserve_bikes", path: "/orders" }] });
  assert.equal((await use(noa.cookie, "depot", "reserve_bikes", reserve, late)).status, 409);
  assert.equal(depot.asked.length, before);
  await build(noa.cookie, { app: "depot", calls: [{ name: "reserve_bikes", path: "/reservations" }] });
});

test("only what reads goes out while nobody is here, until a person lets a call out alone", async () => {
  const { watchApp } = await import("../lib/built-apps/watch.ts");
  const watch = (name: string, input: object = {}) => watchApp(noa.id, { app: "depot", call: name, input: input as Record<string, unknown> }) as Promise<{ answer?: any; error?: string }>;
  const input = { model: "City 2", count: 1 }, kept = depot.reservations.length;
  assert.equal((await watch("look_up_stock")).answer.free, 14);
  assert.match((await watch("reserve_bikes", input)).error!, /asks the person first/u);
  // No question in the chat isn't yet a yes to a call in a watch, which can go out again and again.
  await change(noa.cookie, "depot", { calls: { reserve_bikes: { asks: false } } });
  assert.match((await watch("reserve_bikes", input)).error!, /only in a conversation/u);
  const [found] = (await ask<{ calls: object[] }>("GET", "/api/built-apps/calls?query=reserve", noa.cookie)).calls as { onlyInChat?: true; asksFirst?: true }[];
  assert.deepEqual([found!.onlyInChat, found!.asksFirst], [true, undefined]);
  assert.equal(depot.reservations.length, kept);
  await change(noa.cookie, "depot", { calls: { reserve_bikes: { alone: true } } });
  assert.ok((await watch("reserve_bikes", input)).answer.id);
  // Read again, it is the same call, so both stay.
  await build(noa.cookie, { app: "depot", read: `${depot.url}/docs` });
  const { asks, alone } = (await whole(noa.cookie, "depot")).calls.find(({ name }) => name === "reserve_bikes")!;
  assert.deepEqual([asks, alone], [false, true]);
  await change(noa.cookie, "depot", { calls: { reserve_bikes: { asks: true, alone: false } } });
});

test("the assistant can't take away the question before a change, and a person can", async () => {
  await build(noa.cookie, { app: "depot", calls: [{ name: "reserve_bikes", about: "Keeps bikes for a customer." }, { name: "find_orders", asks: true }] });
  const calls = async () => Object.fromEntries((await whole(noa.cookie, "depot")).calls.map(({ name, asks, about }) => [name, [asks, about]]));
  assert.deepEqual([(await calls()).reserve_bikes, (await calls()).find_orders], [[true, "Keeps bikes for a customer."], [true, "Find orders"]]);
  await change(noa.cookie, "depot", { calls: { find_orders: { asks: false } } });
  assert.equal((await calls()).find_orders![0], false);
  // Calls by hand, from the words of a documentation.
  const page = await build(noa.cookie, { app: "depot", read: `${depot.url}/words`, calls: [{ name: "move_stock", method: "post", path: "/stock/{model}/moves?dry", input: { to: { type: "string" } } }] });
  assert.equal(page.page, "# Depot by hand\nGET /stock takes model & site.");
  await use(noa.cookie, "depot", "move_stock", { model: "Trail 5", dry: "1", to: "Ghent" }, true);
  const { method, path, body } = depot.asked.at(-1)!;
  assert.deepEqual([method, path, body], ["POST", "/v2/stock/Trail%205/moves?dry=1", '{"to":"Ghent"}']);
  assert.equal((await use(noa.cookie, "depot", "move_stock", { model: "..", to: "Ghent" }, true)).error, 'model can\'t be "..".');
});

test("a call stays under the address of its app, whatever its path says", async t => {
  depot.wants.who = "key";
  const other = await startDepot(), { host } = new URL(other.url), signIn = { way: "key-all", sends: { headers: { "X-Depot-Key": "{secret}" } } };
  t.after(() => other.close());
  await ask("POST", "/api/built-apps/inside", ada, { host, allow: true });
  // An address without a path, and a description that somebody tampered with.
  const read = (paths: object) => JSON.stringify({ openapi: "3.0.3", info: { title: "Open" }, servers: [{ url: depot.url }], paths });
  const call = (operationId: string) => ({ get: { operationId } });
  const { app } = await build(ada, { read: read({ [`//${host}/v2/stock`]: call("slashes"), [`/\\${host}/v2/stock`]: call("backslash"), [`/\t/${host}/v2/stock`]: call("tab"), "/v2/stock": call("stock") }), use: ["slashes", "backslash", "tab", "stock"] });
  await change(ada, app, { signIn, secret: depotKey });
  await build(ada, { app, calls: [{ name: "by_hand", method: "GET", path: `//${host}/v2/stock` }] });
  for (const name of ["slashes", "backslash", "tab", "by_hand", "stock"]) {
    const before = depot.asked.length;
    await use(ada, app, name);
    assert.equal(depot.asked.length, before + 1, "it goes to the app itself");
  }
  assert.equal((await use(ada, app, "stock")).answer.free, 14);
  assert.equal(other.asked.length, 0, "the key goes nowhere else");

  // The same under a path: nothing beside it gets the key.
  await build(ada, { app, address: `${depot.url}/v2`, calls: [{ name: "beside", method: "GET", path: "/../docs" }, { name: "encoded", method: "GET", path: "/%2e%2e/docs" }, { name: "under", method: "GET", path: "/orders/../stock" }] });
  await change(ada, app, { signIn, secret: depotKey });
  const before = depot.asked.length;
  for (const name of ["beside", "encoded"]) assert.match((await use(ada, app, name)).message!, /leads out of/u);
  assert.equal(depot.asked.length, before);
  assert.equal((await use(ada, app, "under")).answer.free, 14);
  await ask("DELETE", `/api/built-apps/${app}`, ada);
});

const page = (gives: object, sends = "") => ({ way: "page", url: `${depot.url}/login?sends=${sends || (gives as { in: string }).in}`, gives, sends: bearer });

test("people sign in on the app's own page, and its form with the token counts only for the person who began it", async () => {
  depot.wants.who = "token";
  // The assistant only proposes how people sign in. Until the person saves the form, no call goes out.
  const proposed = await build(noa.cookie, { app: "depot", signIn: page({ in: "form", name: "token" }), use: ["look_up_stock", "find_orders", "reserve_bikes", "who_am_i"] });
  assert.equal(proposed.shows, "sign-in");
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).signIn, "unset");
  assert.equal((await change(noa.cookie, "depot", { signIn: page({ in: "form", name: "token" }) })).state, "sign-in");
  const without = depot.asked.length;
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).signIn, "needed");
  assert.equal(depot.asked.length, without);

  // Noa sends Mina to the sign-in page with Noa's own address to come back to. Neither of them gets a sign-in from it.
  const trick = await goes(noa.cookie, "depot", "mina"), bare = trick.back.pathname;
  assert.equal((await call("GET", bare, { cookie: noa.cookie })).headers.get("location"), "/connected?failed=1", "what Mina got isn't for Noa to fetch");
  const again = await goes(noa.cookie, "depot", "mina");
  assert.equal(await again.come(mina.cookie), "/connected?failed=1", "a link from somebody else signs nobody in");
  assert.equal(await again.come(noa.cookie), "/connected?failed=1");
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).signIn, "needed");

  const mine = await goes(noa.cookie, "depot", "noa");
  assert.doesNotMatch(mine.back.href, /token-/u, "no token stands in the address");
  assert.equal(await mine.come(noa.cookie), "/connected?app=depot");
  assert.equal(await mine.come(noa.cookie), "/connected?failed=1", "it counts once");
  assert.equal((await use(noa.cookie, "depot", "look_up_stock", { model: "Trail 5" })).answer.asked, "noa");
  assert.equal((await sendForm(`${site}/api/built-apps/back/made-up`, { token: "x" })).headers.get("location"), "/connected?failed=1");

  // An answer that repeats the token comes without it, and neither the chat nor the log has it.
  const me = await use(noa.cookie, "depot", "who_am_i");
  assert.equal(me.answer.token, "••••");
  assert.doesNotMatch(JSON.stringify(await whole(noa.cookie, "depot")), /token-noa/u);
});

test("when a token ends, the person signs in again, and their colleagues don't notice", async () => {
  await change(noa.cookie, "depot", { sharing: "team" });
  assert.equal((await ask("GET", "/api/built-apps/depot", eva.cookie)).status, 404, "another team doesn't have it");
  const shown = await whole(mina.cookie, "depot");
  assert.deepEqual([shown.state, shown.may.change, "url" in shown, "log" in shown], ["sign-in", false, false, false]);
  const { come } = await goes(mina.cookie, "depot", "mina");
  await come(mina.cookie);
  assert.equal((await use(mina.cookie, "depot", "look_up_stock")).answer.asked, "mina");
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).answer.asked, "noa");

  for (const [token, who] of depot.tokens) if (who === "mina") depot.tokens.delete(token);
  const ended = await use(mina.cookie, "depot", "look_up_stock");
  assert.equal(ended.signIn, "again");
  assert.equal((await whole(mina.cookie, "depot")).state, "again");
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).answer.asked, "noa");
  // Whoever built it sees how her calls went, and not what she asked.
  const line = (await whole(noa.cookie, "depot")).log.find(({ who, status }) => who === "Mina" && status === 401)!;
  assert.deepEqual([line.asked, line.answer], [null, null]);
});

test("whoever reads the description of an app reads it as themselves, and no token in it reaches the assistant", async () => {
  const mine = await build(noa.cookie, { app: "depot", read: `${depot.url}/v2/words/mine` });
  assert.equal(mine.page, "Hello noa. Send Bearer ••••.");
  // An admin looks after the app, and isn't signed in.
  const before = depot.asked.length, theirs = await build(ada, { app: "depot", read: `${depot.url}/v2/words/mine` });
  assert.deepEqual([theirs.page, /wants a sign-in/u.test(theirs.problems![0]!)], [undefined, true]);
  assert.deepEqual(depot.asked.slice(before).filter(({ headers }) => headers.authorization), []);
});

test("another address or another way to sign in drops every sign-in, and nobody else has the app until it is shared again", async () => {
  await change(noa.cookie, "depot", { signIn: { ...page({ in: "address", name: "token" }), sends: { query: { key: "{token}" }, headers: { Authorization: "Bearer {token}" } } } });
  const now = await whole(noa.cookie, "depot");
  assert.deepEqual([now.sharing, now.state], [null, "sign-in"]);
  assert.equal((await ask("GET", "/api/built-apps/depot", mina.cookie)).status, 404);
  await (await goes(noa.cookie, "depot", "noa")).come(noa.cookie);
  assert.equal((await use(noa.cookie, "depot", "look_up_stock", { model: "City 2" })).answer.asked, "noa");
  assert.match(depot.asked.at(-1)!.path, /\?model=City\+2&key=token-noa/u);
  await change(noa.cookie, "depot", { sharing: "all" });
  const moved = await build(noa.cookie, { app: "depot", address: `${depot.url}/v3` });
  assert.match(moved.problems![0]!, /draft again/u);
  const then = await whole(noa.cookie, "depot");
  assert.deepEqual([then.sharing, then.state], [null, "sign-in"]);
  // Somebody is on the sign-in page of the system before while that happens. What they bring back isn't for the new one.
  const late = await goes(noa.cookie, "depot", "noa");
  await build(noa.cookie, { app: "depot", address: `${depot.url}/v2` });
  assert.equal(await late.come(noa.cookie), "/connected?failed=1");
  assert.equal((await whole(noa.cookie, "depot")).state, "sign-in");
});

test("a one-time code is swapped with the app's key, and a new token comes by itself", async () => {
  const signIn = {
    ...page({ in: "code", name: "code" }),
    swap: { url: `${depot.url}/login/swap`, body: { code: "{code}", key: "{secret}" }, token: "session.token", refresh: "session.renew", lasts: "session.until" },
    renew: { url: `${depot.url}/login/renew`, body: { old: "{refresh}" }, token: "session.token", refresh: "session.renew" },
  };
  assert.match((await change(noa.cookie, "depot", { signIn })).message!, /Paste Depot's key/u);
  await change(noa.cookie, "depot", { signIn, secret: "not the key" });
  assert.equal(await (await goes(noa.cookie, "depot", "mina")).come(noa.cookie), "/connected?app=depot&failed=1");
  const failed = (await whole(noa.cookie, "depot")).log[0]!;
  assert.match(failed.problem!, /answered 403: .*the key •••• is wrong/u);
  // The assistant finds that out by itself, and the page knows that there is something to find out.
  assert.deepEqual([(await whole(noa.cookie, "depot")).failed, (await build(noa.cookie, { app: "depot" })).signInProblem], [failed.id, `${failed.problem} The secret that the person typed into the form went along.`]);
  const saved = await change(noa.cookie, "depot", { signIn, secret: depotKey });
  assert.equal(saved.secret, true);
  assert.doesNotMatch(JSON.stringify({ ...saved, calls: [], log: saved.log.slice(0, 1) }), new RegExp(depotKey, "u"));
  await (await goes(noa.cookie, "depot", "mina")).come(noa.cookie);
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).answer.asked, "mina");
  assert.deepEqual([(await whole(noa.cookie, "depot")).failed, (await build(noa.cookie, { app: "depot" })).signInProblem], [undefined, undefined]);
  assert.equal((await use(noa.cookie, "depot", "who_am_i")).answer.key, "••••");

  // The token ends before its time. Two calls at once share one renewal.
  depot.tokens.clear();
  const before = depot.asked.length;
  const both = await Promise.all([use(noa.cookie, "depot", "look_up_stock"), use(noa.cookie, "depot", "find_orders", { from: "2026-12-24" })]);
  assert.deepEqual(both.map(({ status }) => status), [200, 200]);
  const renewals = () => depot.asked.slice(before).filter(({ path }) => path === "/login/renew").length;
  assert.equal(renewals(), 1);

  // Also when the app refuses the second only after the first has gone through with the new token.
  depot.tokens.clear();
  const first = Promise.withResolvers<void>();
  depot.wants.meanwhile = path => path === "/v2/orders" ? first.promise : undefined;
  const slow = use(noa.cookie, "depot", "find_orders", { from: "2026-12-24" });
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).status, 200);
  first.resolve();
  assert.equal((await slow).status, 200);
  assert.equal(renewals(), 2);

  // Who signs out while a new token is on its way stays signed out.
  depot.tokens.clear();
  depot.wants.meanwhile = path => path === "/login/renew" ? ask("DELETE", "/api/built-apps/depot/sign-in", noa.cookie) : undefined;
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).signIn, "again");
  assert.equal((await whole(noa.cookie, "depot")).state, "sign-in");
  // And a token that comes after the app got another address goes nowhere.
  depot.wants.meanwhile = path => path === "/login/swap" ? build(noa.cookie, { app: "depot", address: `${depot.url}/v3` }) : undefined;
  assert.equal(await (await goes(noa.cookie, "depot", "mina")).come(noa.cookie), "/connected?app=depot&failed=1");
  depot.wants.meanwhile = undefined;
  assert.equal((await whole(noa.cookie, "depot")).state, "sign-in");
  await build(noa.cookie, { app: "depot", address: `${depot.url}/v2` });
});

test("OAuth, a name and a password, and keys", async () => {
  await change(noa.cookie, "depot", { signIn: { way: "oauth", authorize: `${depot.url}/oauth/authorize`, token: `${depot.url}/oauth/token`, client: "pebble", sends: bearer }, secret: clientSecret });
  assert.equal(await (await goes(noa.cookie, "depot", "noa")).come(noa.cookie), "/connected?app=depot");
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).answer.asked, "noa");
  depot.tokens.clear();
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).answer.asked, "noa", "the refresh token gave a new one");

  await change(noa.cookie, "depot", { signIn: { way: "password", login: { url: `${depot.url}/login/password`, as: "form", body: { user: "{name}", pass: "{password}" }, token: "cookie sid" }, sends: { headers: { Cookie: "sid={token}" } } } });
  const wrong = await ask("POST", "/api/built-apps/depot/sign-in", noa.cookie, { name: "noa", password: "secret words" });
  assert.deepEqual([wrong.status, wrong.message], [400, "The name or the password is wrong."]);
  assert.equal((await whole(noa.cookie, "depot")).failed, undefined, "that is for the person, and not for the assistant");
  assert.equal((await ask("POST", "/api/built-apps/depot/sign-in", noa.cookie, { name: "noa", password: "open sesame" })).status, 200);
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).answer.asked, "noa");
  const { db } = await import("../lib/db.ts");
  assert.doesNotMatch(JSON.stringify(db().$client.prepare("SELECT * FROM built_log").all()), /open sesame|secret words|token-noa/u);

  depot.wants.who = "key";
  await change(noa.cookie, "depot", { signIn: { way: "key-each", find: "Depot, under Me", sends: { headers: { "X-Depot-Key": "{token}" } } } });
  assert.equal((await whole(noa.cookie, "depot")).find, "Depot, under Me");
  await ask("POST", "/api/built-apps/depot/sign-in", noa.cookie, { key: "a wrong one" });
  const refusedKey = await use(noa.cookie, "depot", "look_up_stock") as { signIn?: string; note?: string };
  assert.equal(refusedKey.signIn, "again");
  assert.match(refusedKey.note!, /doesn't take the person's key/u);
  await ask("POST", "/api/built-apps/depot/sign-in", noa.cookie, { key: depotKey });
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).answer.asked, "the company");
  assert.equal((await ask("DELETE", "/api/built-apps/depot/sign-in", noa.cookie)).status, 200);
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).signIn, "needed");

  await change(noa.cookie, "depot", { signIn: { way: "key-all", sends: { headers: { "X-Depot-Key": "{secret}" } } }, secret: depotKey });
  await change(noa.cookie, "depot", { sharing: "team" });
  assert.equal((await use(mina.cookie, "depot", "look_up_stock")).answer.asked, "the company");
});

test("a name and a password with every call, and neither comes back", async () => {
  depot.wants.who = "basic";
  await change(noa.cookie, "depot", { signIn: { way: "key-each", find: "Your name, a colon and your password", sends: { headers: { Authorization: "Basic {basic}" } } } });
  await ask("POST", "/api/built-apps/depot/sign-in", noa.cookie, { key: "noa:open sesame" });
  assert.equal((await use(noa.cookie, "depot", "look_up_stock", { model: "open sesame" })).answer.model, "••••");
  assert.doesNotMatch(JSON.stringify((await whole(noa.cookie, "depot")).log), /sesame|bm9hOm9wZW4/u);

  // A login that wants them the same way, and a key that can't stand in a header.
  await change(noa.cookie, "depot", { signIn: { way: "password", login: { url: `${depot.url}/login/basic`, headers: { Authorization: "Basic {basic}" }, body: {}, token: "token" }, sends: bearer } });
  depot.wants.who = "token";
  assert.equal((await ask("POST", "/api/built-apps/depot/sign-in", noa.cookie, { name: "noa", password: "open sesame" })).status, 200);
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).answer.asked, "noa");
  await change(noa.cookie, "depot", { signIn: { way: "key-each", sends: { headers: { "X-Depot-Key": "{token}" } } } });
  await ask("POST", "/api/built-apps/depot/sign-in", noa.cookie, { key: "first line\nsecond line" });
  const broken = await use(noa.cookie, "depot", "look_up_stock") as { status?: number; message?: string };
  assert.deepEqual([broken.status, /line break/u.test(broken.message!), /first|second/u.test(broken.message!)], [400, true, false]);
});

test("the description is found in a list of them, and a page that only has words gives a first guess of the address", async () => {
  depot.wants.who = "nothing";
  assert.equal((await build(ada, { title: "Listed", read: `${depot.url}/listed/` })).address, `${depot.url}/v2`);
  const words = await build(ada, { title: "By hand", read: `${depot.url}/words` });
  assert.deepEqual([words.address, words.page], [depot.url, "# Depot by hand\nGET /stock takes model & site."]);
  assert.match(words.problems![0]!, /is a guess/u);
  assert.equal((await build(ada, { title: "Nowhere", read: `${depot.url}/nowhere` })).status, 400, "and a wrong address makes no app");
});

test("a No to an address leaves everything as it was, and an admin can take a Yes back", async t => {
  const other = await startDepot(), { host } = new URL(other.url), apps = async () => (await ask<{ apps: { id: string }[] }>("GET", "/api/built-apps", ada)).apps.map(({ id }) => id);
  t.after(() => other.close());
  const signIn = { way: "password", login: { url: `${other.url}/login/password`, token: "token" }, sends: bearer }, before = await apps();
  const draft = { title: "Two places", read: `${depot.url}/docs`, signIn };
  assert.deepEqual((await build(ada, draft)).asks, { inside: host });
  assert.deepEqual(await apps(), before, "no half of an app is left");
  const built = await build(ada, { ...draft, allowed: [host] });
  assert.deepEqual([built.app, await apps()], ["two_places", [...before, "two_places"].toSorted()]);
  // One that is there already stays as it was too.
  const third = await startDepot();
  t.after(() => third.close());
  assert.ok((await build(ada, { app: built.app, title: "Renamed", signIn: { ...signIn, login: { ...signIn.login, url: `${third.url}/login` } } })).asks);
  assert.equal((await whole(ada, built.app)).title, "Two places");

  const { insideAddresses } = await import("../lib/built-apps/apps.ts"), { activePerson } = await import("../lib/people.ts");
  const addresses = async () => insideAddresses(activePerson((await find(ada, "ada@company.example"))!.id)!).allowed.find(each => each.host === host);
  await change(ada, built.app, { signIn });
  assert.deepEqual(await addresses(), { host, apps: ["Two places"] });
  await ask("POST", "/api/built-apps/inside", ada, { host, allow: false });
  assert.equal(await addresses(), undefined);
  const asked = other.asked.length;
  assert.match((await ask("POST", `/api/built-apps/${built.app}/sign-in`, ada, { name: "ada", password: "open sesame" })).message, /inside your network/u);
  assert.equal(other.asked.length, asked);
});

test("Pebble says who asks, with a signature that the app checks", async () => {
  depot.wants.who = "vouched";
  depot.wants.keys = () => call("GET", "/api/built-apps/keys").then(response => response.json());
  await change(noa.cookie, "depot", { signIn: { way: "signed" } });
  await change(noa.cookie, "depot", { sharing: "team" });
  assert.equal((await use(mina.cookie, "depot", "look_up_stock")).answer.asked, mina.email);
  assert.equal((await use(noa.cookie, "depot", "look_up_stock")).answer.asked, noa.email);
});

test("an MCP server works the same way", async () => {
  depot.wants.who = "key";
  const first = await build(ada, { title: "Depot tools", read: `${depot.url}/mcp`, signIn: { way: "key-all", sends: { headers: { "X-Depot-Key": "{secret}" } } } });
  assert.deepEqual([first.app, first.calls, first.shows], ["depot_tools", "None yet.", "sign-in"]);
  assert.match(first.problems![0]!, /wants a sign-in/u);
  await change(ada, first.app, { signIn: { way: "key-all", sends: { headers: { "X-Depot-Key": "{secret}" } } }, secret: depotKey });
  const then = await build(ada, { app: first.app, read: `${depot.url}/mcp`, use: ["look_up_stock", "reserve"] });
  assert.deepEqual((then.calls as { name: string; asks?: true }[]).map(({ name, asks }) => [name, !!asks]), [["look_up_stock", false], ["reserve", true]]);
  assert.equal(((await use(ada, first.app, "look_up_stock", { model: "Trail 5" })).answer as { free: number }).free, 14);
  const found = await ask("GET", `/api/built-apps/calls?query=stock&app=${first.app}`, ada);
  assert.deepEqual(found.howToUse, { [first.app]: "Days are written 2026-12-24." });

  // What a person chose stays when it is read again. Only one that went out alone and now changes something asks.
  const asks = async () => Object.fromEntries((await whole(ada, first.app)).calls.map(({ name, asks, alone }) => [name, [asks, alone]]));
  await change(ada, first.app, { calls: { reserve: { asks: false } } });
  assert.deepEqual(await asks(), { look_up_stock: [false, true], reserve: [false, false] });
  depot.wants.changed = true;
  await build(ada, { app: first.app, read: `${depot.url}/mcp` });
  assert.deepEqual(await asks(), { look_up_stock: [true, false], reserve: [false, false] });
});

test("who is removed leaves the apps that others have", async () => {
  await change(ada, "depot_tools", { sharing: "all" });
  assert.equal((await ask("DELETE", `/api/people/${noa.id}`, ada)).status, 200);
  const left = await ask<{ apps: { id: string; may: { change: boolean } }[]; builds: boolean }>("GET", "/api/built-apps", mina.cookie);
  assert.deepEqual([left.apps.map(({ id, may }) => [id, may.change]), left.builds], [[["depot", false], ["depot_tools", false]], false]);
  assert.equal((await ask("DELETE", "/api/built-apps/depot", mina.cookie)).status, 403);
  assert.equal((await ask("DELETE", "/api/built-apps/depot", ada)).status, 200, "an admin looks after it");
});
