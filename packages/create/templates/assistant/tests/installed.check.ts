import assert from "node:assert/strict";
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import { eq } from "drizzle-orm";
import type { SharedForm } from "../lib/page-access.ts";
import { call, cookieOf, lastMail, member, site } from "./app.ts";

// A page as an app of its own on somebody's device, with notifications.

const { open, signedIn, startLocalAssistant, words } = await import("./browser.ts");
const { uiPages } = await import("@little-ui/react/chat");
const { db } = await import("../lib/db.ts");
const { tellOnce } = await import("../lib/notices.ts");
const { partsOf, shownIn } = await import("../lib/page-icons.ts");
const { homePath, inNativeApp, installPath } = await import("../lib/places.ts");
const { encrypt, publicKey, pushServices } = await import("../lib/push.ts");
const { keepDoing, lookAtEach } = await import("../lib/rounds.ts");
const { runDue } = await import("../lib/schedules.ts");
const { pageWake, session } = await import("../lib/schema.ts");
const { lookOnce } = await import("../lib/waking.ts");
const pagesOf = uiPages("/api/ui");

// The service of a browser's maker. `gone` are the browsers that don't want any more.
type Sent = { path: string; headers: IncomingMessage["headers"]; body: Buffer };
const sent: Sent[] = [], gone = new Set<string>();
let down = false;
/** What happens while it takes a notification. */
let meanwhile: (() => Promise<unknown>) | undefined;
const service = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  await meanwhile?.();
  if (!down && !gone.has(request.url!)) sent.push({ path: request.url!, headers: request.headers, body: Buffer.concat(chunks) });
  response.statusCode = down ? 500 : gone.has(request.url!) ? 410 : 201;
  response.end();
});
await new Promise<void>(resolve => service.listen(0, "127.0.0.1", resolve));
const at = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
pushServices.push(new RegExp(`^${at.replaceAll(".", "\\.")}/`, "u"));

/** What a browser keeps for one page. Only it can read what is sent there. */
function device(name: string) {
  const own = createECDH("prime256v1"), auth = randomBytes(16);
  const p256dh = own.generateKeys();
  const read = ({ body }: Sent) => {
    const [salt, from, words] = [body.subarray(0, 16), body.subarray(21, 86), body.subarray(86)];
    const derive = (secret: Buffer, salt: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync("sha256", secret, salt, info, length));
    const shared = derive(own.computeSecret(from), auth, Buffer.concat([Buffer.from("WebPush: info\0"), p256dh, from]), 32);
    const decipher = createDecipheriv("aes-128-gcm", derive(shared, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16), derive(shared, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    decipher.setAuthTag(words.subarray(-16));
    const text = Buffer.concat([decipher.update(words.subarray(0, -16)), decipher.final()]);
    assert.equal(text.at(-1), 2);
    return JSON.parse(text.subarray(0, -1).toString());
  };
  const endpoint = `${at}/${name}`;
  return {
    endpoint, subscription: { endpoint, keys: { p256dh: p256dh.toString("base64url"), auth: auth.toString("base64url") } },
    /** What it has shown, the newest last. */
    shown: () => sent.filter(({ path }) => path === `/${name}`).map(read).map(({ notification }) => notification.body as string),
    last: () => read(sent.findLast(({ path }) => path === `/${name}`)!),
  };
}

let stop = async () => {};
let ada = "";
let tao: Awaited<ReturnType<typeof member>>, una: typeof tao;
before(async () => {
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = await member(ada, "Tao", { team: "Office" });
  una = await member(ada, "Una");
});
after(async () => { await stop(); service.close(); });

const json = async (response: Promise<Response>) => { const { status } = await response; return { status, body: await (await response).json() as any }; };
const write = async (cookie: string, code: string, more: object = {}) => (await json(call("POST", "/api/functions", { cookie, body: { title: "A test", code, notifies: { when: "it happens", rule: "Always" }, ...more } }))).body;
const pageOf = async (cookie: string, id: string) => (await json(call("GET", `/api/pages/${id}`, { cookie }))).body;
const share = (cookie: string, id: string, shared: Partial<SharedForm>) => call("PATCH", `/api/pages/${id}`, { cookie, body: { shared } });
async function pageWith(cookie: string, ...functions: string[]) {
  const runs = functions.map((id, n) => `const { data: of${n} } = useQuery("run", { function: "${id}" })\n`).join("");
  const page = await signedIn.run(cookie, () => pagesOf.save({ title: "A test", source: `<script>\n${runs}</script>\n\n<Text>{of0?.at}</Text>` }));
  await share(cookie, page.id, { everyone: true });
  return page.id;
}
const allow = (cookie: string, page: string, { subscription }: ReturnType<typeof device>, more = {}) => json(call("POST", "/api/devices", { cookie, body: { page, ...subscription, ...more } }));
/** Somebody opens the app in a browser that hears from these pages. Which of them are theirs? */
const arrive = async (cookie: string, ...devices: ReturnType<typeof device>[]) => {
  const { on } = (await json(call("PATCH", "/api/devices", { cookie, body: { endpoints: devices.map(({ endpoint }) => endpoint) } }))).body as { on: string[] };
  return devices.map(({ endpoint }) => on.includes(endpoint));
};
const isOn = async (cookie: string, one: ReturnType<typeof device>) => (await arrive(cookie, one))[0]!;
const signIn = async ({ email }: { email: string }, password = "a long password") => cookieOf(await call("POST", "/api/auth/sign-in/email", { body: { email, password } }));
/** Every sign-in that somebody has runs out. */
const runOut = ({ id }: { id: string }) => db().update(session).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(session.userId, id)).run();

/** A function whose page says what stands in `now`. It fails while that is undefined. */
async function door(t: { after(run: () => void): void }, name: string) {
  const now: { text: string | null | undefined } = { text: null };
  const answers = createServer((_request, response) => response.end(JSON.stringify(now))).listen(0, "127.0.0.1");
  await new Promise(resolve => answers.once("listening", resolve));
  t.after(() => { answers.close(); });
  const url = `http://127.0.0.1:${(answers.address() as AddressInfo).port}/`;
  (await import("../agents/assistant/network.ts")).addresses.push({ name, url, about: "" });
  const { function: id } = await write(ada, `export default async () => { const { text } = await (await fetch("${url}")).json(); if (text === undefined) throw new Error("${name} is stuck"); return { notify: text, wake: text }; }`, { wakes: { when: "it happens", rule: "Always" } });
  return { now, id: id as string };
}

test("a notification is encrypted as the standard says", () => {
  // The example in RFC 8291, section 5 and appendix A.
  const own = createECDH("prime256v1");
  own.setPrivateKey(Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"));
  const keys = { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" };
  assert.equal(encrypt("When I grow up, I want to be a watermelon", keys, Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"), own).toString("base64url"),
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
});

test("the assistant makes a page that notifies, and each person allows it on their own device", async () => {
  const page = await open(ada);
  const said = await page.say("main", "Make a page that notifies me when a bike runs low");
  assert.deepEqual(said.map(({ kind }) => kind), ["you", "function", "page", "assistant"], JSON.stringify(words(said)));
  const card = said[2]!;
  assert(card.kind === "page");
  const ipad = device("ada-ipad");
  assert.deepEqual(await allow(una.cookie, card.page, ipad), { status: 404, body: { message: "This page is not here any more." } });
  assert.equal((await allow(ada, card.page, ipad)).status, 200);
  assert.deepEqual(ipad.last(), { web_push: 8030, notification: {
    title: "Stock", body: "You hear from it when a bike runs low.", navigate: `${site}/pages/${card.page}/app`, icon: `${site}/page-icon/${(await pageOf(ada, card.page)).icon}`,
  } });
  await tellOnce();
  await tellOnce();
  assert.deepEqual(ipad.shown(), ["You hear from it when a bike runs low.", "Fewer than 10 left: City 2"]);

  // The service knows by this that it comes from the app that the browser allowed.
  const { headers } = sent.at(-1)!;
  const [, token, key] = /^vapid t=(.+), k=(.+)$/u.exec(headers.authorization!)!;
  assert.equal(key, publicKey());
  const [head, claim, signature] = token!.split(".");
  const point = Buffer.from(key!, "base64url");
  const [x, y] = [point.subarray(1, 33), point.subarray(33)].map(part => part.toString("base64url"));
  assert(verify("sha256", Buffer.from(`${head}.${claim}`), { key: createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256", x, y } }), dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url")));
  const { aud, exp } = JSON.parse(Buffer.from(claim!, "base64url").toString());
  assert(aud === at && exp > Date.now() / 1000 && exp < Date.now() / 1000 + 86_400);
  assert.deepEqual([headers["content-encoding"], headers["content-type"]], ["aes128gcm", "application/notification+json"]);
});

test("the same is told once, something new at once, and what comes back after an hour", async t => {
  const { now, id } = await door(t, "Door");
  const page = await pageWith(ada, id);
  const phone = device("una-phone");
  await allow(una.cookie, page, phone);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const next = async (text: string | null, minutes = 1) => { now.text = text; t.mock.timers.tick(minutes * 60_000); await tellOnce(); return phone.shown().slice(1); };
  assert.deepEqual(await next(null), []);
  assert.deepEqual(await next("The door is open"), ["The door is open"]);
  assert.deepEqual(await next("The door is open", 120), ["The door is open"], "as long as it lasts");
  assert.deepEqual(await next("Two doors are open"), ["The door is open", "Two doors are open"]);
  await next(null);
  assert.equal((await next("Two doors are open")).length, 2, "it only flickered");
  await next(null);
  assert.equal((await next("Two doors are open", 61)).length, 3);
  down = true;
  await next("Three doors are open");
  down = false;
  assert.deepEqual((await next("Three doors are open")).at(-1), "Three doors are open", "it tries again when the service was down");
});

test("each function of a page is told of apart, also while another one fails", async t => {
  const [gate, stock] = [await door(t, "Gate"), await door(t, "Shelf")];
  const phone = device("una-two");
  await allow(una.cookie, await pageWith(ada, gate.id, stock.id), phone);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const next = async (first: string | null | undefined, second: string | null | undefined, minutes = 1) => {
    const before = phone.shown().length;
    [gate.now.text, stock.now.text] = [first, second];
    t.mock.timers.tick(minutes * 60_000);
    await tellOnce();
    return phone.shown().slice(before);
  };
  assert.deepEqual(await next("The gate is open", "Two left"), ["The gate is open\nTwo left"]);
  assert.deepEqual(await next("The gate is open", null), [], "the other one is over");
  assert.deepEqual(await next("The gate is open", "One left"), ["One left"]);
  assert.deepEqual(await next(undefined, "None left"), ["None left"]);
  assert.deepEqual(await next(undefined, "None left", 120), []);
  assert.deepEqual(await next("The gate is open", "None left"), [], "nobody knew whether it was over");
  await next(null, "None left");
  assert.deepEqual(await next("The gate is open", "None left", 61), ["The gate is open"]);
});

test("a page wakes the assistant also while one of its functions fails", async t => {
  const [gate, stock] = [await door(t, "Barn"), await door(t, "Till")];
  const page = await pageWith(ada, gate.id, stock.id);
  assert.equal((await call("PATCH", `/api/pages/${page}`, { cookie: una.cookie, body: { wakes: true, timeZone: "Asia/Taipei" } })).status, 200);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const next = async (first: string | null | undefined, second: string | null | undefined) => {
    [gate.now.text, stock.now.text] = [first, second];
    t.mock.timers.tick(60_000);
    await lookOnce();
    return db().select().from(pageWake).where(eq(pageWake.page, page)).get()!.told;
  };
  assert.deepEqual([await next(undefined, null), await next(undefined, "Two left")], [false, true]);
  assert.deepEqual([await next(undefined, null), await next(null, null)], [true, false], "nobody knows while one fails");
});

test("a sentence at a time of day comes each day, also when it is the same", async t => {
  const nineOClock = { schedule: { at: "09:00" }, timeZone: "Asia/Taipei" };
  const { function: id } = await write(ada, "export default async () => ({ notify: 'Good morning' })", nineOClock);
  // This one runs for Tao apart, and never by the schedule of the page's owner.
  const { function: apart } = await write(ada, "export default async ({ viewer, db, scheduled }) => { await db.query('create table if not exists seen (at)'); if (scheduled) await db.query('insert into seen values (1)'); return { notify: `Good morning, ${viewer.team}` }; }", { ...nineOClock, perPerson: true, store: "mornings" });
  const [phone, tablet] = [device("tao-phone"), device("tao-tablet")];
  await allow(tao.cookie, await pageWith(ada, id), phone);
  await allow(tao.cookie, await pageWith(ada, apart), tablet);
  await tellOnce();
  assert.deepEqual([phone.shown().length, tablet.shown().length], [1, 1], "not before nine");
  const nine = new Date(new Date(Date.now() + 86_400_000).toISOString().slice(0, 10) + "T01:00:30Z").getTime();
  t.mock.timers.enable({ apis: ["Date"], now: nine });
  for (const day of [0, 1]) {
    t.mock.timers.setTime(nine + day * 86_400_000);
    await runDue(new Date());
    t.mock.timers.tick(1000);
    await tellOnce();
    await tellOnce();
    assert.equal(phone.shown().filter(body => body === "Good morning").length, day + 1);
    assert.equal(tablet.shown().filter(body => body.startsWith("Good morning, ")).length, day + 1);
  }
});

test("each person hears only what they may see, and only while the page is shared with them", async t => {
  const { function: id } = await write(ada, "export default async ({ viewer }) => ({ notify: viewer.role === 'admin' ? 'Three wait for you' : `News for ${viewer.team}` })", { perPerson: true });
  const page = await pageWith(ada, id);
  const [hers, his] = [device("ada-mac"), device("tao-mac")];
  await allow(ada, page, hers);
  await allow(tao.cookie, page, his);
  await tellOnce();
  assert.deepEqual([hers.shown().at(-1), his.shown().at(-1)], ["Three wait for you", "News for Office"]);
  await share(ada, page, {});
  const before = his.shown().length;
  await call("PATCH", `/api/people/${tao.id}`, { cookie: ada, body: { team: "Field" } });
  await tellOnce();
  assert.equal(his.shown().length, before);
  await share(ada, page, { people: [tao.id] });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
  await tellOnce();
  assert.equal(his.shown().at(-1), "News for Field");
});

test("a device hears nothing after its person signed out there, or when its browser is gone", async () => {
  const page = await pageWith(ada, (await write(ada, "export default async () => ({ notify: 'Something' })")).function);
  const [here, there] = [await signIn(una), await signIn(una)];
  const [ipad, phone] = [device("una-ipad"), device("una-other")];
  await allow(here, page, ipad);
  await allow(there, page, phone);
  assert.deepEqual([await isOn(here, ipad), await isOn(there, phone)], [true, true]);
  await call("POST", "/api/auth/sign-out", { cookie: here, body: {} });
  await tellOnce();
  assert.deepEqual([ipad.shown().length, phone.shown().length], [1, 2]);

  assert.equal(await isOn(tao.cookie, phone), false, "somebody else signed in on the phone");
  await tellOnce();
  assert.equal(await isOn(there, phone), false);

  await allow(there, page, phone);
  gone.add("/una-other");
  await tellOnce();
  assert.equal(await isOn(there, phone), false);
  await allow(there, page, ipad);
  await call("DELETE", "/api/devices", { cookie: there, body: { endpoint: ipad.endpoint } });
  assert.equal(await isOn(there, ipad), false);
});

test("two people with one browser: what one allowed ends when the other one opens the app there", async () => {
  const note = (await write(ada, "export default async () => ({ notify: 'Something' })")).function;
  const [first, second] = [await pageWith(ada, note), await pageWith(ada, note)];
  const [one, two, elsewhere] = [device("shared-one"), device("shared-two"), device("tao-own")];
  const his = await signIn(tao);
  await allow(his, first, one);
  await allow(his, second, two);
  await allow(await signIn(tao), first, elsewhere);
  runOut(tao);
  await tellOnce();
  assert.deepEqual([one.shown().length, two.shown().length], [2, 2], "a sign-in that only ran out ends nothing");

  // He signs in again and opens the app, but neither of the two pages. Then he signs out.
  const again = await signIn(tao);
  assert.deepEqual(await arrive(again, one, two), [true, true]);
  await call("POST", "/api/auth/sign-out", { cookie: again, body: {} });
  assert.deepEqual(await arrive(await signIn(tao), one, two, elsewhere), [false, false, true]);

  await allow(await signIn(tao), first, one);
  await allow(await signIn(tao), second, two);
  runOut(tao);
  assert.deepEqual(await arrive(await signIn(una), one, two), [false, false]);
  assert.deepEqual(await arrive(await signIn(tao), one, two, elsewhere), [false, false, true]);
});

test("signing out everywhere and a new password reach a lost phone too, whose sign-in ran out", async () => {
  const page = await pageWith(ada, (await write(ada, "export default async () => ({ notify: 'Something' })")).function);
  const phone = device("tao-lost");
  const lose = async () => { await allow(await signIn(tao), page, phone); runOut(tao); };
  await lose();
  await call("POST", "/api/auth/revoke-sessions", { cookie: await signIn(tao), body: {} });
  assert.equal(await isOn(await signIn(tao), phone), false);

  await lose();
  await call("POST", "/api/auth/request-password-reset", { body: { email: tao.email } });
  const token = new URL(/http\S+/u.exec(lastMail())![0]).searchParams.get("token");
  assert.equal((await call("POST", "/api/auth/reset-password", { body: { token, newPassword: "another password" } })).status, 200);
  assert.equal(await isOn(await signIn(tao, "another password"), phone), false);
  tao.cookie = await signIn(tao, "another password");
});

test("nothing begins for somebody who signs out while the first notification is on its way", async () => {
  const page = await pageWith(ada, (await write(ada, "export default async () => ({ notify: 'Something' })")).function);
  const [cookie, phone] = [await signIn(una), device("una-quick")];
  meanwhile = () => call("POST", "/api/auth/sign-out", { cookie, body: {} });
  await allow(cookie, page, phone);
  meanwhile = undefined;
  await tellOnce();
  assert.equal(phone.shown().length, 1);
});

test("a long sentence fits, whatever it is made of", async () => {
  for (const [name, letter] of [["quotes", '"'], ["lines", "\n-"], ["faces", "🙂"]]) {
    const page = await pageWith(ada, (await write(ada, `export default async () => ({ notify: ${JSON.stringify(`It says ${letter!.repeat(3000)}!`)} })`)).function);
    const phone = device(name!);
    await allow(ada, page, phone);
    await tellOnce();
    assert.match(phone.last().notification.body, /^It says .*…$/su);
    assert(sent.at(-1)!.body.length <= 4096);
  }
});

test("only a few pages are looked at together, and a round never begins while the last one goes on", async t => {
  t.mock.method(console, "error", () => {});
  let [together, most, done] = [0, 0, 0];
  await lookAtEach(Array.from({ length: 30 }, (_, n) => n), async n => {
    most = Math.max(most, ++together);
    await new Promise(resolve => setTimeout(resolve, 2));
    together--;
    if (n === 3) throw new Error("This one fails, for the test.");
    done++;
  });
  assert.deepEqual([most, done], [8, 29]);

  let [going, begun] = [0, 0];
  const timer = keepDoing(async () => {
    assert.equal(++going, 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    going--;
    if (++begun === 1) throw new Error("This round fails, for the test.");
  }, 5);
  while (begun < 3) await new Promise(resolve => setTimeout(resolve, 5));
  clearInterval(timer);
});

test("the app calls no other address than those of the browsers' makers", async () => {
  const page = await pageWith(ada, (await write(ada, "export default async () => ({ notify: null })")).function);
  for (const endpoint of ["http://192.168.1.20/admin", "https://fcm.googleapis.com.evil.example/x", "https://example.com/?https://fcm.googleapis.com/"]) {
    assert.equal((await allow(ada, page, device("x"), { endpoint })).status, 400, endpoint);
  }
  assert.equal((await allow(ada, page, device("x"), { keys: { p256dh: "short", auth: "short" } })).status, 400);
  assert.equal((await json(call("POST", "/api/devices", { cookie: "", body: {} }))).status, 401);
});

test("a function has to say the same while nothing new happened", async () => {
  assert.match((await write(ada, "export default async () => ({ at: 1 })")).error, /has no `notify`/u);
  assert.match((await write(ada, "export default async () => ({ notify: { low: 3 } })")).error, /has no `notify`/u);
  assert.match((await write(ada, "export default async () => ({ notify: `It is ${Date.now()}` })")).error, /say the same one while nothing new happened/u);
});

test("each page is an app of its own, for whoever may open it", async () => {
  const chart = await signedIn.run(ada, () => pagesOf.save({ title: "Weekly sales", source: '<BarChart label="Sales" data={[]} category="week" series={["a"]} />' }));
  const { GET } = await import("../app/(installed)/pages/[id]/app/manifest.webmanifest/route.ts");
  const manifest = async (cookie: string) => json(GET(new Request(`${site}/pages/${chart.id}/app/manifest.webmanifest`, { headers: { cookie } }), { params: Promise.resolve({ id: chart.id }) }) as Promise<Response>);
  assert.deepEqual([(await manifest("")).status, (await manifest(una.cookie)).status], [401, 404], "its name is nobody else's business");
  const { body } = await manifest(ada);
  const { icon } = await pageOf(ada, chart.id);
  assert.match(icon, /^chart-[0-4]$/u);
  assert.deepEqual([body.name, body.id, body.start_url, body.scope, body.display, body.icons[0].src], ["Weekly sales", ...Array(3).fill(`/pages/${chart.id}/app`), "standalone", `/page-icon/${icon}`]);
  await share(ada, chart.id, { everyone: true });
  assert.equal((await manifest(una.cookie)).body.name, "Weekly sales");

  const pick = async (cookie: string, icon: string) => (await call("PATCH", `/api/pages/${chart.id}`, { cookie, body: { icon } })).status;
  assert.deepEqual([await pick(una.cookie, "box-1"), await pick(ada, "box-9"), await pick(ada, "toString-1"), await pick(ada, "box-1")], [403, 400, 400, 200]);
  assert.equal((await pageOf(ada, chart.id)).icon, "box-1");
  assert.deepEqual(["box-1", "box-01", "box", "constructor-1"].map(icon => partsOf(icon) !== undefined), [true, false, false, false]);
});

test("what nobody is signed in for has the page's name and icon from its address, and nothing from the server", async () => {
  const { GET } = await import("../app/(installed)/pages/[id]/app/manifest.webmanifest/route.ts");
  const page = { id: "a-page", title: "Crème & more?", icon: "money-1" };
  const given = async (address: string) => json(GET(new Request(new URL(address, site)), { params: Promise.resolve({ id: page.id }) }) as Promise<Response>);
  const { status, body } = await given(installPath(page));
  assert.deepEqual([status, body.name, body.id, body.start_url], [200, page.title, "/pages/a-page/app", "/pages/a-page/app"]);
  const picture = Buffer.from(/^data:image\/png;base64,(.+)$/u.exec(body.icons[0].src)![1]!, "base64");
  assert.deepEqual([picture.readUInt32BE(16), picture.readUInt32BE(20)], [512, 512], "a PNG, as large as it says");
  for (const wrong of [{ icon: "money-9" }, { icon: "toString-1" }, { title: " " }]) assert.equal((await given(installPath({ ...page, ...wrong }))).status, 401);

  const { pathname, searchParams } = new URL(homePath(page), site);
  assert.deepEqual([pathname, shownIn(Object.fromEntries(searchParams))], ["/pages/a-page/home", { title: page.title, icon: page.icon }]);
  assert.equal(new URL(inNativeApp(page.id)).searchParams.get("to"), "/pages/a-page");
});

test("an app outside the browser begins with what its person may see, and nobody else gets it", async () => {
  const { body: group } = await json(call("POST", "/api/groups", { cookie: ada, body: { name: "Spring order", people: [una.id], assistants: [] } }));
  const page = await pageWith(ada, (await write(ada, "export default () => ({ text: null })")).id);
  const first = await json(call("GET", "/api/app", { cookie: una.cookie }));
  assert.deepEqual(first.body.me, { id: una.id, name: "Una", role: "member", team: "Workshop" });
  assert.deepEqual(first.body.groups.map(({ id }: { id: string }) => id), [group.id]);
  assert.deepEqual(first.body.pages.filter(({ id }: { id: string }) => id === page).map(({ title, by }: { title: string; by?: string }) => [title, by]), [["A test", "Ada Spoke"]]);
  assert.deepEqual((await json(call("GET", "/api/app", { cookie: tao.cookie }))).body.groups, []);
  assert.equal((await call("GET", "/api/app")).status, 401);
});
