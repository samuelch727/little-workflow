import { randomUUID } from "node:crypto";
import type { Place } from "../../agents/assistant/built-apps.ts";
import type { Person } from "../people.ts";
import { Refused } from "../refused.ts";
import { appOf, appsOf, callsOf, log, shownTo, type App, type AppCall } from "./apps.ts";
import { onlyReads } from "./describe.ts";
import { search } from "./find.ts";
import { callTool, McpRefused } from "./mcp.ts";
import { fetchOutside, Inside, textOf } from "./outside.ts";
import { convert } from "./page-text.ts";
import { hashOf } from "./seal.ts";
import { credentials, endSignIn, everWorked, hide, type Credentials } from "./sign-in.ts";

/** In characters. So much of an answer reaches the assistant. */
const mostToRead = 60_000;
/** The best ones come with their input. */
const best = 8;

/** Finds calls in the apps of this person. Whoever builds an app also finds what is off in it. */
export function findCalls(person: Person, query: string, id?: string) {
  const apps = id === undefined ? appsOf(person) : [appOf(person, id)];
  const all = apps.flatMap(app => callsOf(app.id).filter(({ on }) => on || id !== undefined && shownTo(person, app).may.change).map(call => ({ app, call })));
  const found = search(all, query, ({ app, call }) => `${app.id} ${app.title} ${app.about} ${call.name} ${call.name} ${call.about} ${Object.keys(call.input.properties).join(" ")}`, id !== undefined);
  const top = found.slice(0, best), notes = new Map(top.map(({ app }) => [app.id, app.note]));
  return {
    calls: top.map(({ app, call: { name, title, about, input, asks, alone, on } }) => ({ app: app.id, call: name, does: about || title, ...asks ? { asksFirst: true } : !alone && { onlyInChat: true }, ...!on && { off: true }, input })),
    ...[...notes.values()].some(Boolean) && { howToUse: Object.fromEntries([...notes].filter(([, note]) => note)) },
    ...id !== undefined && found.length > best && { more: found.slice(best).map(({ call }) => call.name) },
    ...!found.length && { note: all.length ? "No call has these words. Try others, or name the app." : "There is nothing to call here yet." },
  };
}

/** A call that changes something, for the card that the person allows. `id` is what the page sends back with their yes. */
export type Asks = { id: string; app: string; title: string; rows: [name: string, value: string][] };
/** What the assistant gets. `title` and `app` are for the line on the page. */
export type Answer = { app: string; title: string } & (
  | { status?: number; answer: unknown; cut?: string }
  | { status?: number; error: string; answer?: unknown }
  /** The page shows a button for it. */
  | { signIn: "needed" | "again" | "unset"; id: string; note: string }
);

/** The calls that wait for a person's yes. Next.js loads this file more than once. */
const questions = (globalThis as { appQuestions?: Map<string, { person: string; what: string; until: number }> }).appQuestions ??= new Map();
/** In milliseconds. The card on the page is there for a shorter time. */
const open = 600_000;

function question(person: Person, what: string) {
  for (const [id, { until }] of questions) if (until < Date.now()) questions.delete(id);
  const id = randomUUID();
  questions.set(id, { person: person.id, what, until: Date.now() + open });
  return id;
}

/** A yes counts once, and only for what the card showed. */
function saidYes(person: Person, id: string, what: string) {
  const asked = questions.get(id);
  questions.delete(id);
  return asked?.person === person.id && asked.what === what && asked.until > Date.now();
}

/** Makes a call as this person. One that changes something comes back as what it would send, until the person allowed it. Only their click does that, and `allowed` is the id of what they saw. */
export async function callApp(person: Person, { app: id, call: name, input = {}, allowed }: { app: string; call: string; input?: Record<string, unknown>; allowed?: string }): Promise<Answer | { asks: Asks }> {
  const app = appOf(person, id), known = callsOf(id);
  const call = known.find(each => each.name === name);
  if (!call) throw new Refused(404, `${app.title} has no call "${name.slice(0, 60)}". Look with find_app_calls.`);
  const mine = shownTo(person, app);
  if (!call.on) throw new Refused(409, mine.may.change ? `${call.title} is off. Switch it on with build_app.` : `${call.title} is off in ${app.title}.`);
  const about = { app: app.title, title: call.title };
  const wrong = check(call, input);
  if (wrong) return { ...about, error: wrong };
  // Before the question, so nobody allows something that then can't go out.
  const sends = mine.state === "unset" ? "unset" as const : await credentials(app, person);
  if (typeof sends === "string") return { ...about, signIn: sends === "sign-in" ? "needed" : sends, id, note: waiting(app, sends) };
  if (call.asks) {
    const what = hashOf(JSON.stringify([id, app.url, app.signIn, call.method, call.path, call.places, input]));
    if (allowed === undefined) return { asks: { id: question(person, what), ...about, rows: Object.entries(input).map(([name, value]) => [name, typeof value === "string" ? value : JSON.stringify(value, null, 1)]) } };
    if (!saidYes(person, allowed, what)) throw new Refused(409, `Nothing was sent, because ${call.title} isn't what the person allowed any more. Make the call again, and they are asked again.`);
  }
  const first = await once(app, call, person, input, sends);
  if (first.status !== 401 || sends.of === undefined) return { ...about, ...first.answer };
  // The token ended before it was due. One that never worked isn't renewed, because then the setup is wrong.
  const next = await credentials(app, person, everWorked(app, person) ? sends.of : undefined);
  if (next === "sign-in") return { ...about, signIn: "needed", id, note: waiting(app, next) };
  if (next === "again") return { ...about, signIn: next, id, note: waiting(app, next) };
  if (next.of !== sends.of) {
    const second = await once(app, call, person, input, next);
    if (second.status !== 401) return { ...about, ...second.answer };
  } else {
    if (app.signIn?.way === "key-each") {
      endSignIn(app, person, sends.of);
      return { ...about, signIn: "again", id, note: `${app.title} doesn't take the person's key. Either it is a wrong one, or the setup sends it in the wrong place. The page shows them the field again. Stop here.` };
    }
    return { ...about, status: 401, error: `${app.title} doesn't take what the person got at sign-in. Something in the setup is wrong, such as the header that it goes in.`, ..."answer" in first.answer && { answer: first.answer.answer } };
  }
  return { ...about, signIn: endSignIn(app, person, next.of!), id, note: waiting(app, "again") };
}

const waiting = ({ title }: App, state: "sign-in" | "again" | "unset") => state === "unset" ? `The form for ${title}'s sign-in isn't saved yet. The page shows it to the person.`
  : `${state === "again" ? `The person's sign-in to ${title} has ended.` : `The person isn't signed in to ${title} yet.`} The page shows them a button for it. Stop here. You hear when they have signed in.`;

function check({ input: { properties, required = [] }, places }: AppCall, input: Record<string, unknown>) {
  const missing = required.filter(name => input[name] === undefined || input[name] === null);
  if (missing.length) return `It needs ${missing.join(", ")}.`;
  const unknown = Object.keys(input).filter(name => !(name in properties));
  if (unknown.length && Object.keys(places).length) return `It takes no ${unknown.join(", ")}. It takes ${Object.keys(properties).join(", ") || "nothing"}.`;
  for (const [name, { in: where }] of Object.entries(places)) if (where === "path" && /^\.{0,2}$/u.test(String(input[name]))) return `${name} can't be "${String(input[name])}".`;
}

/** One request to the app. */
async function once(app: App, call: AppCall, person: Person, input: Record<string, unknown>, sends: Credentials): Promise<{ status?: number; answer: { status?: number; answer: unknown; cut?: string } | { status?: number; error: string; answer?: unknown } }> {
  const began = Date.now(), what = `${call.method} ${call.path}`, hidden = sends.hidden;
  const done = (line: { status?: number; problem?: string; answer?: string; asked: string }) => log(app, person, { what, ms: Date.now() - began, ...line, asked: hide(line.asked, hidden).slice(0, 2000), ...line.answer !== undefined && { answer: line.answer.slice(0, 2000) } });
  if (app.kind === "mcp") {
    const url = new URL(app.url), asked = JSON.stringify(input);
    for (const [name, value] of Object.entries(sends.query)) url.searchParams.set(name, value);
    try {
      const { failed, text } = await callTool(url, sends.headers, call.path, input);
      const answer = hide(text, hidden);
      done({ status: 200, asked, answer, ...failed && { problem: "The tool said that it went wrong." } });
      return { answer: failed ? { error: `${app.title} says that it went wrong.`, answer: read(answer) } : { answer: read(answer), ...cutOff(answer) } };
    } catch (error) {
      const status = error instanceof McpRefused ? error.status : undefined, problem = hide((error as Error).message, hidden);
      done({ status, asked, problem });
      return { status, answer: { status, error: problem } };
    }
  }
  const request = requestOf(app, call, input, sends);
  const asked = [request.url.pathname.slice(new URL(app.url).pathname.replace(/\/$/u, "").length) + request.url.search, request.body].filter(Boolean).join("\n");
  try {
    let response = await fetchOutside(request.url, request);
    // Such as the one that only adds a slash. What isn't at the same address never gets the token.
    for (let hops = 0, at = request.url; hops < 3 && onlyReads(call.method) && response.status >= 300 && response.status < 400; hops++) {
      const to = response.headers.get("location");
      if (!to || new URL(to, at).origin !== at.origin) break;
      await response.body?.cancel();
      response = await fetchOutside(at = new URL(to, at), request);
    }
    const { status } = response, type = response.headers.get("content-type") ?? "";
    if (status >= 300 && status < 400) {
      await response.body?.cancel();
      const to = response.headers.get("location"), problem = `It sends to ${to && URL.canParse(to, request.url) ? new URL(to, request.url).host : "another address"} instead of answering.`;
      done({ status, asked, problem });
      return { status, answer: { status, error: problem } };
    }
    let text: string;
    if (type && !/json|text|xml|yaml|javascript|csv|form-urlencoded/iu.test(type)) {
      await response.body?.cancel();
      text = `(A file: ${type}${response.headers.get("content-length") ? `, ${response.headers.get("content-length")} bytes` : ""}. Only text can be read here.)`;
    } else {
      const all = await textOf(response, mostToRead * 20);
      text = hide(/\bhtml\b/iu.test(type) ? convert(all.text) : all.text, hidden);
    }
    const problem = response.ok ? undefined : `It answered ${status}.`;
    done({ status, asked, answer: text, problem });
    return { status, answer: problem ? { status, error: problem, answer: read(text.slice(0, 4000)) } : { status, answer: read(text), ...cutOff(text) } };
  } catch (error) {
    const problem = hide(error instanceof Inside ? `${error.host} is inside the company's network, and no admin allowed it.` : (error as Error).message, hidden);
    done({ asked, problem });
    return { answer: { error: problem } };
  }
}

/** The answer itself when it is JSON and not too long, and else its text. */
function read(text: string): unknown {
  if (text.length > mostToRead) return text.slice(0, mostToRead);
  try { return JSON.parse(text); } catch { return text; }
}
const cutOff = (text: string) => text.length > mostToRead ? { cut: `This is the start of it. All of it has ${text.length} characters or more. Ask for less, such as fewer days or one page.` } : {};

/** Where each part of the input goes. */
function requestOf(app: App, { method, path, places }: AppCall, input: Record<string, unknown>, sends: Credentials) {
  const base = new URL(app.url), headers = new Headers({ accept: "application/json, text/plain;q=0.9, */*;q=0.5" });
  const written = (value: unknown) => value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
  const query: [string, string][] = [...base.searchParams], body: Record<string, unknown> = {}, form: [string, string][] = [];
  const list = (into: [string, string][], name: string, value: unknown, { commas }: Place) => {
    if (Array.isArray(value)) into.push(...commas ? [[name, value.map(written).join(",")] as [string, string]] : value.map(each => [name, written(each)] as [string, string]));
    else if (value !== null && typeof value === "object") for (const [key, each] of Object.entries(value)) into.push([`${name}[${key}]`, written(each)]);
    else into.push([name, String(value)]);
  };
  let filled = path, whole: unknown, hasBody = false;
  for (const [key, value] of Object.entries(input)) {
    const place = places[key]!, name = place.name ?? key;
    if (value === undefined || value === null && place.in !== "body") continue;
    if (place.in === "path") filled = filled.replaceAll(`{${name}}`, encodeURIComponent(Array.isArray(value) ? value.map(written).join(",") : written(value)));
    else if (place.in === "query") list(query, name, value, place);
    else if (place.in === "form") list(form, name, value, place);
    else if (place.in === "header") headers.set(name, written(value).replace(/[\r\n]+/gu, " "));
    else if (place.in === "whole") { whole = value; hasBody = true; }
    else { body[name] = value; hasBody = true; }
  }
  // Set as a path. Joined to the address as a text, "//other.example/x" would be another server, and the sign-in goes along.
  const url = new URL(base), under = base.pathname.replace(/\/$/u, "");
  url.pathname = under + filled.split(/[?#]/u)[0];
  if (url.pathname !== under && !url.pathname.startsWith(`${under}/`)) throw new Refused(400, `The path ${path} leads out of ${app.url}, so nothing was sent. Repair it with build_app.`);
  url.search = new URLSearchParams([...query, ...Object.entries(sends.query)]).toString();
  // Last, so nothing in the input takes their place.
  for (const [name, value] of Object.entries(sends.headers)) headers.set(name, value);
  const content = hasBody ? JSON.stringify(whole ?? body) : form.length ? new URLSearchParams(form).toString() : Object.values(places).some(({ in: where }) => where === "body") ? "{}" : undefined;
  if (content !== undefined) headers.set("content-type", form.length ? "application/x-www-form-urlencoded" : "application/json");
  return { url, method, headers, body: content };
}
