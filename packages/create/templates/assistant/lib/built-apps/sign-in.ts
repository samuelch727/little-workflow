import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { and, eq, gt, lt } from "drizzle-orm";
import type { Exchange, SignIn } from "../../agents/assistant/built-apps.ts";
import { dataFolder, db } from "../db.ts";
import type { Person } from "../people.ts";
import { Refused } from "../refused.ts";
import { begunSignIn, builtApp, builtLog, builtSignIn } from "../schema.ts";
import { backTo, log, wrongPassword, type App } from "./apps.ts";
import { addressOf, fetchOutside, textOf } from "./outside.ts";
import { hashOf, seal, unseal } from "./seal.ts";

// How people are known in an app that somebody built. What it gives them stays here, sealed, and goes only to that app.
// The assistant never sees it, and neither do the pages.

/** What an app gave a person: a token, or their own key. */
type Kept = { token: string; refresh?: string };
type Given = Kept & { until?: Date };

/** What goes with a call. `hidden` must not stand in any answer. `of` names the sign-in that it came from, until that is renewed. */
export type Credentials = { headers: Record<string, string>; query: Record<string, string>; hidden: string[]; of?: string };

const secretOf = ({ id, secret }: App) => secret === null ? undefined : unseal<string>(secret, `${id} secret`);
const ofPerson = (app: string, person: string) => and(eq(builtSignIn.app, app), eq(builtSignIn.person, person));
const named = (app: string, person: string) => `${app} ${person}`;

/** Puts values in the place of `{token}` and the like. `each` writes them for where they stand. */
const fill = (text: string, values: Record<string, string | undefined>, each: (value: string) => string = value => value) => text.replace(/\{(\w+)\}/gu, (whole, name: string) => name in values ? each(values[name] ?? "") : whole);
const fillAll = (texts: Record<string, string> = {}, values: Record<string, string | undefined>) => Object.fromEntries(Object.entries(texts).map(([name, text]) => [name, fill(text, values)]));

/** The same for headers. What can't stand in one is said without repeating it, as the browser's own words would. */
function headersFrom(texts: Record<string, string> | undefined, values: Record<string, string | undefined>) {
  const headers = fillAll(texts, values);
  if (Object.values(headers).some(value => /[^\t\x20-\x7e\x80-\xff]/u.test(value))) throw new Refused(400, "The key or the token has a line break or a character that can't be sent. Paste it again, in one line.");
  return headers;
}
const base64 = (text: string) => Buffer.from(text).toString("base64");

/** Takes the known secrets out of a text. An app can repeat in an answer what it was sent. */
export const hide = (text: string, hidden: string[]) => hidden.filter(each => each.length > 3).flatMap(each => [...new Set([each, encodeURIComponent(each), new URLSearchParams([["", each]]).toString().slice(1), JSON.stringify(each).slice(1, -1)])]).reduce((text, each) => text.replaceAll(each, "••••"), text);

/** What a call of this person takes along. When they have to sign in first, it says so. `refused` is the sign-in that the app didn't take, so that one is renewed. */
export async function credentials(app: App, person: Person, refused?: string): Promise<Credentials | "sign-in" | "again"> {
  const { signIn } = app;
  if (!signIn || signIn.way === "none") return { headers: {}, query: {}, hidden: [] };
  const secret = secretOf(app);
  let token: string | undefined, of: string | undefined;
  if (signIn.way === "signed") token = vouch(app, person, signIn.audience);
  else if (signIn.way !== "key-all") {
    const mine = await keptFor(app, person, refused);
    if (typeof mine === "string") return mine;
    ({ token, of } = mine);
  }
  const sends = signIn.sends ?? { headers: { Authorization: "Bearer {token}" } };
  const pair = signIn.way === "key-all" ? secret : token, basic = pair && base64(pair);
  const values = { token, secret, basic };
  // Of a name and a password, the password alone must not come back either.
  const password = pair && JSON.stringify(sends).includes("{basic}") ? pair.slice(pair.indexOf(":") + 1) : undefined;
  return { headers: headersFrom(sends.headers, values), query: fillAll(sends.query, values), hidden: [token, secret, basic, password].filter(each => each !== undefined), of };
}

/** The renewals that go on now. Some apps take each one only once, so two calls at the same time share it. Next.js loads this file more than once. */
const renewing = (globalThis as { appRenewals?: Map<string, Promise<Kept & { of: string } | "again">> }).appRenewals ??= new Map();

/** A sign-in belongs to the address and the way that the app had then. Both can change while somebody is on the sign-in page, or while a token is on its way. */
function isAsItWas({ id, url, signIn, secret }: App) {
  const now = db().select().from(builtApp).where(eq(builtApp.id, id)).get();
  return now !== undefined && now.url === url && now.secret === secret && JSON.stringify(now.signIn) === JSON.stringify(signIn);
}

async function keptFor(app: App, person: Person, refused?: string): Promise<Kept & { of: string } | "sign-in" | "again"> {
  const row = db().select().from(builtSignIn).where(ofPerson(app.id, person.id)).get();
  if (!row) return "sign-in";
  const kept = unseal<Kept>(row.sealed, named(app.id, person.id));
  if (row.over || !kept || !isAsItWas(app)) return "again";
  // A little early, so that it doesn't end on the way. When the app refused one that another call renewed meanwhile, there is a new one already.
  if (refused !== row.sealed && !(row.until && row.until.getTime() < Date.now() + 30_000)) return { ...kept, of: row.sealed };
  const key = named(app.id, person.id);
  const goes = renewing.get(key) ?? renewed(app, person, kept, row.sealed).finally(() => renewing.delete(key));
  renewing.set(key, goes);
  return goes;
}

async function renewed(app: App, person: Person, kept: Kept, of: string): Promise<Kept & { of: string } | "again"> {
  const { signIn } = app;
  const how = signIn?.way === "page" || signIn?.way === "password" ? signIn.renew : undefined;
  if (!how && !(signIn?.way === "oauth" && kept.refresh)) return endSignIn(app, person, of);
  const began = Date.now();
  let next: Given;
  try {
    next = { ...kept, ...how ? await swap(app, how, { refresh: kept.refresh, token: kept.token }, signIn!)
      : await oauthToken(app, { grant_type: "refresh_token", refresh_token: kept.refresh! }) };
  } catch (error) {
    log(app, person, { what: "Renewed the sign-in", ms: Date.now() - began, problem: (error as Error).message });
    return endSignIn(app, person, of);
  }
  // Only in the place of the one it came from. Whoever signed out meanwhile stays out, and a new sign-in stays.
  const row = rowOf(app, person, next);
  if (!db().update(builtSignIn).set(row).where(and(ofPerson(app.id, person.id), eq(builtSignIn.sealed, of))).run().changes) return "again";
  log(app, person, { what: "Renewed the sign-in", ms: Date.now() - began });
  return { ...next, of: row.sealed };
}

/** The app doesn't take it any more. The person signs in again, unless they have done that already. */
export function endSignIn(app: App, person: Pick<Person, "id">, of: string) {
  db().update(builtSignIn).set({ over: true }).where(and(ofPerson(app.id, person.id), eq(builtSignIn.sealed, of))).run();
  return "again" as const;
}

/** Whether a call of this person went well since they signed in. Before that, a refused token says that the setup is wrong and not that it ended. */
export function everWorked(app: App, person: Pick<Person, "id">) {
  const mine = db().select().from(builtSignIn).where(ofPerson(app.id, person.id)).get();
  return !!mine && db().select({ id: builtLog.id }).from(builtLog).where(and(eq(builtLog.app, app.id), eq(builtLog.person, person.id), gt(builtLog.at, mine.at), gt(builtLog.status, 199), lt(builtLog.status, 400))).limit(1).get() !== undefined;
}

const rowOf = (app: App, person: Pick<Person, "id">, { until, token, refresh }: Given) => ({ sealed: seal({ token, refresh } satisfies Kept, named(app.id, person.id)), until: until ?? null, over: false, at: new Date() });

function keep(app: App, person: Pick<Person, "id">, given: Given) {
  // What the one before gave must not go to another address.
  if (!isAsItWas(app)) throw new Error("The way to sign in was changed meanwhile.");
  const row = rowOf(app, person, given);
  db().insert(builtSignIn).values({ app: app.id, person: person.id, ...row }).onConflictDoUpdate({ target: [builtSignIn.app, builtSignIn.person], set: row }).run();
}

export function signOutOf(app: App, person: Pick<Person, "id">) {
  db().delete(builtSignIn).where(ofPerson(app.id, person.id)).run();
}

// Ways in.

/** What a person typed: their key, or their name and password. The password is swapped for a token and not kept. */
export async function signInWith(app: App, person: Person, { key, name, password }: { key?: string; name?: string; password?: string }) {
  const { signIn } = app;
  const began = Date.now();
  if (signIn?.way === "key-each") {
    if (!key) throw new Refused(400, "Paste your key.");
    keep(app, person, { token: key });
  } else if (signIn?.way === "password") {
    if (!name || !password) throw new Refused(400, "Write your name and your password.");
    try {
      keep(app, person, await swap(app, signIn.login, { name, password }, signIn));
    } catch (error) {
      const problem = (error as Error & { status?: number }).status === 401 ? wrongPassword : (error as Error).message;
      log(app, person, { what: "Signed in", ms: Date.now() - began, problem });
      throw new Refused(400, problem);
    }
  } else throw new Refused(409, `${app.title} has a sign-in page of its own.`);
  log(app, person, { what: "Signed in", ms: Date.now() - began });
}

type Begun = { verifier: string; /** What the sign-in page sent in a form, until the browser that brought it comes again. */ came?: Record<string, string>; ticket?: string };
/** In milliseconds. Long enough to look for a password. */
const waits = 3_600_000;

/** Sends a person to the app's own sign-in page. It sends them back with the state, which nobody can guess. */
export function beginSignIn(app: App, person: Person) {
  const { signIn, site } = app;
  if (signIn?.way !== "page" && signIn?.way !== "oauth") throw new Refused(409, `${app.title} has no sign-in page.`);
  const state = randomBytes(24).toString("base64url"), verifier = randomBytes(32).toString("base64url"), back = backTo(site);
  db().delete(begunSignIn).where(lt(begunSignIn.at, new Date(Date.now() - waits))).run();
  db().insert(begunSignIn).values({ state: hashOf(state), app: app.id, person: person.id, sealed: seal({ verifier } satisfies Begun, hashOf(state)), at: new Date() }).run();
  if (signIn.way === "page") {
    // One that gives the state back by itself can have the same address for everybody.
    const there = signIn.url.includes("{state}") ? back : `${back}/${state}`;
    const url = addressOf(fill(signIn.url, { back: there, state }, encodeURIComponent));
    if (!signIn.url.includes("{back}")) url.searchParams.set("redirect_uri", there);
    return url.href;
  }
  const url = addressOf(signIn.authorize);
  const asked = { ...signIn.extra, response_type: "code", client_id: signIn.client ?? "", redirect_uri: back, ...signIn.scope && { scope: signIn.scope }, state, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256" };
  for (const [name, value] of Object.entries(asked)) url.searchParams.set(name, value);
  return url.href;
}

const begunWith = (state: string) => db().select().from(begunSignIn).where(and(eq(begunSignIn.state, hashOf(state)), gt(begunSignIn.at, new Date(Date.now() - waits)))).get();

/**
 * A form that the sign-in page sent. A browser doesn't say who the person is when another site sends one, so it waits for
 * the next step. Only this browser gets the ticket for that. Otherwise somebody could send a colleague to the sign-in page
 * with a state of their own, and fetch what the colleague got there. Undefined when nobody began this.
 */
export function keepForm(state: string, came: Record<string, string>) {
  const begun = begunWith(state), known = begun && unseal<Begun>(begun.sealed, begun.state);
  if (!known) return undefined;
  const ticket = randomBytes(24).toString("base64url");
  db().update(begunSignIn).set({ sealed: seal({ ...known, came, ticket } satisfies Begun, begun.state) }).where(eq(begunSignIn.state, begun.state)).run();
  return ticket;
}

/** The person is back. It counts once, and only for the person who began it, in the browser that came from the sign-in page. */
export async function finishSignIn(person: Person, state: string, inAddress: Record<string, string>): Promise<{ app?: string; ok: boolean }> {
  const begun = begunWith(state), known = begun && unseal<Begun>(begun.sealed, begun.state);
  const theirs = known && begun.person === person.id && (!known.came || inAddress.ticket === known.ticket);
  // What came in a form isn't kept for anybody else to try again.
  if (begun && (theirs || known?.came)) db().delete(begunSignIn).where(eq(begunSignIn.state, begun.state)).run();
  if (!theirs) return { ok: false };
  const app = db().select().from(builtApp).where(eq(builtApp.id, begun.app)).get()!;
  const began = Date.now();
  try {
    keep(app, person, await given(app, known.came ?? inAddress, known, state));
    log(app, person, { what: "Signed in", ms: Date.now() - began });
    return { app: app.id, ok: true };
  } catch (error) {
    log(app, person, { what: "Signed in", ms: Date.now() - began, problem: (error as Error).message });
    return { app: app.id, ok: false };
  }
}

/** What the sign-in page gave, or what it is good for. */
async function given(app: App, came: Record<string, string>, { verifier }: Begun, state: string): Promise<Given> {
  const { signIn, site } = app, back = backTo(site);
  if (came.error) throw new Error(`The sign-in page said: ${(came.error_description || came.error).slice(0, 300)}`);
  if (signIn?.way === "oauth") {
    if (!came.code) throw new Error(missing("code", came));
    return oauthToken(app, { grant_type: "authorization_code", code: came.code, redirect_uri: back, code_verifier: verifier });
  }
  if (signIn?.way !== "page") throw new Error("The way to sign in was changed meanwhile.");
  const { name, refresh, lasts, in: where } = signIn.gives, value = came[name];
  if (!value) throw new Error(missing(name, came));
  if (where === "code") return swap(app, signIn.swap!, { code: value, back: signIn.url.includes("{state}") ? back : `${back}/${state}` }, signIn);
  return { token: value, ...refresh && came[refresh] && { refresh: came[refresh] }, until: untilFrom(value, lasts ? came[lasts] : undefined, signIn) };
}

/** Only the names of what came, because one of them can be the token. */
const missing = (name: string, came: object) => `The sign-in page sent no "${name}". ${Object.keys(came).length ? `It sent: ${Object.keys(came).join(", ")}.` : "It sent nothing."}`;

class Answered extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Swaps something for a token, in the way that the app wants it. */
async function swap(app: App, { url: address, as = "json", headers, body, token: where, refresh, lasts }: Exchange, known: Record<string, string | undefined>, signIn: SignIn): Promise<Given> {
  const secret = secretOf(app), pair = known.password === undefined ? secret : `${known.name}:${known.password}`;
  const values = { ...known, secret, basic: pair && base64(pair) };
  const url = addressOf(fill(address, values, encodeURIComponent));
  const filled = fillAll(body ?? Object.fromEntries(Object.keys(known).filter(name => known[name] !== undefined).map(name => [name, `{${name}}`])), values);
  const { answer, text, response } = await post(url, { ...headersFrom(headers, values), "content-type": as === "form" ? "application/x-www-form-urlencoded" : "application/json" },
    as === "form" ? new URLSearchParams(filled).toString() : JSON.stringify(filled));
  const hidden = Object.values(values).filter(each => each !== undefined);
  if (!response.ok) throw new Answered(response.status, `${url.host} answered ${response.status}${text ? `: ${hide(text, hidden).slice(0, 300)}` : "."}`);
  const token = where.startsWith("header ") ? response.headers.get(where.slice(7).trim()) : where.startsWith("cookie ") ? cookieIn(response, where.slice(7).trim()) : at(answer, where);
  if (typeof token !== "string" && typeof token !== "number" || token === "") throw new Error(`${url.host} gave no token at "${where}". Its answer has: ${namesIn(answer).join(", ") || "nothing that can be read"}.`);
  const next = refresh && at(answer, refresh);
  return { token: String(token), ...typeof next === "string" && { refresh: next }, until: untilFrom(String(token), lasts ? at(answer, lasts) : undefined, signIn) };
}

async function post(url: URL, headers: Record<string, string>, body: string) {
  const response = await fetchOutside(url, { method: "POST", headers: { accept: "application/json", ...headers }, body });
  const { text } = await textOf(response, 1_000_000);
  let answer: unknown;
  try { answer = JSON.parse(text); } catch { answer = /^[\w%.~+-]+=/u.test(text) ? Object.fromEntries(new URLSearchParams(text)) : undefined; }
  return { response, text, answer };
}

/** OAuth's own way. Most servers take the client's secret in the form, and some only in a header. */
async function oauthToken(app: App, asked: Record<string, string>): Promise<Given> {
  const { signIn } = app;
  if (signIn?.way !== "oauth") throw new Error("The way to sign in was changed meanwhile.");
  const client = signIn.client ?? "", secret = secretOf(app), url = addressOf(signIn.token), form = "application/x-www-form-urlencoded";
  let { response, text, answer } = await post(url, { "content-type": form }, new URLSearchParams({ ...asked, client_id: client, ...secret && { client_secret: secret } }).toString());
  if (secret && (response.status === 401 || at(answer, "error") === "invalid_client")) {
    const basic = Buffer.from(`${encodeURIComponent(client)}:${encodeURIComponent(secret)}`).toString("base64");
    ({ response, text, answer } = await post(url, { "content-type": form, authorization: `Basic ${basic}` }, new URLSearchParams(asked).toString()));
  }
  const token = at(answer, "access_token"), refresh = at(answer, "refresh_token");
  if (!response.ok || typeof token !== "string") throw new Answered(response.status, `${url.host} gave no token (${response.status}): ${hide(String(at(answer, "error_description") ?? at(answer, "error") ?? text), [secret ?? "", ...Object.values(asked)]).slice(0, 300)}`);
  return { token, ...typeof refresh === "string" && { refresh }, until: untilFrom(token, at(answer, "expires_in"), signIn) };
}

/** What stands at "session.token" in an answer. */
const at = (answer: unknown, path: string) => path.split(".").reduce<unknown>((found, name) => found !== null && typeof found === "object" ? (found as Record<string, unknown>)[name] : undefined, answer);
/** The names in an answer, without what they say. */
const namesIn = (answer: unknown, before = ""): string[] => answer === null || typeof answer !== "object" ? [] : Object.entries(answer).slice(0, 30).flatMap(([name, value]) => [before + name, ...before.split(".").length < 3 ? namesIn(value, `${before}${name}.`) : []]);
const cookieIn = (response: Response, name: string) => response.headers.getSetCookie().map(cookie => cookie.split(";")[0]!).find(cookie => cookie.startsWith(`${name}=`))?.slice(name.length + 1);

const units = { s: 1, m: 60, h: 3600, d: 86_400 };
/** When a token ends: as the app says it, as the token itself does, or as the person who built the app knows it. */
export function untilFrom(token: string, said: unknown, signIn: SignIn, now = Date.now()): Date | undefined {
  const number = Number(said);
  if (said !== undefined && said !== null && said !== "") {
    // Some say for how many seconds, and some at which second or millisecond.
    if (Number.isFinite(number)) return new Date(number > 1e12 ? number : number > 1e9 ? number * 1000 : now + number * 1000);
    if (typeof said === "string" && !Number.isNaN(Date.parse(said))) return new Date(said);
  }
  const [, claims] = token.split(".");
  if (claims && token.split(".").length === 3) {
    try {
      const { exp } = JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as { exp?: unknown };
      if (typeof exp === "number") return new Date(exp * 1000);
    } catch { /* It only looks like one that says so. */ }
  }
  const known = "lasts" in signIn ? /^(\d+)([smhd])$/u.exec(signIn.lasts ?? "") : null;
  return known ? new Date(now + Number(known[1]) * units[known[2] as keyof typeof units] * 1000) : undefined;
}

// Pebble says who asks. The app checks Pebble's signature, and nobody signs in.

/** The key that signs. Its other half is public, at `/api/built-apps/keys`. */
function signingKey() {
  const file = join(dataFolder, "app-key.pem");
  try {
    return createPrivateKey(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") throw error;
    mkdirSync(dataFolder, { recursive: true });
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
    return privateKey;
  }
}

export function publicKey() {
  const { kty, crv, x, y } = createPublicKey(signingKey()).export({ format: "jwk" });
  return { kty, crv, x, y, kid: createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url"), alg: "ES256", use: "sig" };
}

/** Who asks, signed, and good for a minute. */
function vouch({ url, site }: App, { id, name, email, team, role }: Person, audience = new URL(url).origin) {
  const now = Math.floor(Date.now() / 1000), part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claim = `${part({ alg: "ES256", typ: "JWT", kid: publicKey().kid })}.${part({ iss: site, aud: audience, sub: id, name, email, team, role, iat: now, exp: now + 60, jti: randomBytes(12).toString("base64url") })}`;
  return `${claim}.${sign("sha256", Buffer.from(claim), { key: signingKey(), dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
