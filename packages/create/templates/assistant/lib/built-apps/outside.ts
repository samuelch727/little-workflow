import { lookup, type LookupAddress } from "node:dns";
import { request as plain } from "node:http";
import { request as secure } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { eq } from "drizzle-orm";
import { db } from "../db.ts";
import type { Person } from "../people.ts";
import { Refused } from "../refused.ts";
import { insideAddress } from "../schema.ts";

// Every request to an app that somebody built goes out through here. A person, or a page that the assistant read, can
// name any address. So one inside the company's network is asked only when an admin allowed it, and a redirect is never followed.

const inside = new BlockList(), never = new BlockList();
for (const [address, bits] of [["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["198.18.0.0", 15]] as const) inside.addSubnet(address, bits);
for (const [address, bits] of [["::1", 128], ["fc00::", 7]] as const) inside.addSubnet(address, bits, "ipv6");
// Nothing a person could want is here. A cloud gives its own keys to whoever asks at 169.254.169.254.
for (const [address, bits] of [["0.0.0.0", 8], ["169.254.0.0", 16], ["192.0.0.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) never.addSubnet(address, bits);
for (const [address, bits] of [["::", 128], ["fe80::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["fd00:ec2::254", 128]] as const) never.addSubnet(address, bits, "ipv6");

function placeOf(address: string): "public" | "inside" | "never" {
  // The same address as IPv4, written as IPv6.
  const old = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/iu.exec(address)?.[1];
  if (old) return placeOf(old);
  const family = isIP(address) === 6 ? "ipv6" : "ipv4";
  if (family === "ipv6" && /^::ffff:/iu.test(address)) return "never";
  return never.check(address, family) ? "never" : inside.check(address, family) ? "inside" : "public";
}

/** No admin allowed this address yet. */
export class Inside extends Error {
  readonly host: string;
  constructor(host: string) {
    super(`${host} is inside your network.`);
    this.host = host;
  }
}
/** It couldn't be asked. The words are for the person and for the assistant. */
export class Unreachable extends Error {}

const allowed = (host: string) => db().select().from(insideAddress).where(eq(insideAddress.host, host)).get()?.allowed === true;
const check = (url: URL, address: string) => {
  const place = placeOf(address);
  if (place === "never") throw new Unreachable(`${url.host} is no address that an app can have.`);
  if (place === "inside" && !allowed(url.host)) throw new Inside(url.host);
  if (place === "public" && url.protocol === "http:") throw new Unreachable(`${url.host} is on the internet, so its address has to begin with https.`);
};

const bare = (url: URL) => url.hostname.replace(/^\[|\]$/gu, "");

/** An address as a person or the assistant wrote it. */
export function addressOf(text: string) {
  const url = URL.canParse(text) ? new URL(text) : undefined;
  if (!url || !/^https?:$/u.test(url.protocol)) throw new Refused(400, `"${text.slice(0, 200)}" is no address. It begins with https://.`);
  if (url.username || url.password) throw new Refused(400, "Leave the name and the password out of the address. They belong into the form.");
  return url;
}

/** Looks where an address is, before anything is sent there. */
export async function checkAddress(url: URL) {
  const found = isIP(bare(url)) ? [{ address: bare(url) }] : await new Promise<LookupAddress[]>((resolve, reject) =>
    lookup(bare(url), { all: true }, (error, found) => error ? reject(new Unreachable(`There is no ${url.host}.`)) : resolve(found)));
  for (const { address } of found) check(url, address);
}

/** An admin says yes to an address inside the network. Anyone else can only ask for it. */
export function allowInside(person: Person, host: string) {
  const mine = { allowed: person.role === "admin", at: new Date() };
  db().insert(insideAddress).values({ host, wantedBy: person.id, ...mine }).onConflictDoUpdate({ target: insideAddress.host, set: mine.allowed ? mine : { at: mine.at } }).run();
  return mine.allowed;
}

/** In milliseconds. LittleDB waits 120 seconds for what a page answers, so this has to be over before. */
const longest = 100_000;

const unpack = { gzip: createGunzip, "x-gzip": createGunzip, deflate: createInflate, br: createBrotliDecompress };

/** Like `fetch`, for an address that somebody else named. The name is looked up once, and the answer to that is what it connects to. */
export const fetchOutside: typeof fetch = async (input, init = {}) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const headers = new Headers(init.headers);
  if (!headers.has("accept-encoding")) headers.set("accept-encoding", "gzip, br");
  if (!headers.has("user-agent")) headers.set("user-agent", "Pebble");
  const body = init.body === undefined || init.body === null ? undefined : Buffer.from(await new Response(init.body).arrayBuffer());
  if (body) headers.set("content-length", String(body.length));
  // A name can lead somewhere else a moment later, so what it connects to is checked here and not before.
  const guarded: LookupFunction = (name, options, done) => lookup(name, { ...options, all: true }, (error, found) => {
    if (error) return done(error, "", 0);
    try {
      for (const { address } of found) check(url, address);
    } catch (problem) {
      return done(problem as Error, "", 0);
    }
    if (options.all) done(null, found);
    else done(null, found[0]!.address, found[0]!.family);
  });
  if (isIP(bare(url))) check(url, bare(url));
  const signal = AbortSignal.any([AbortSignal.timeout(longest), ...init.signal ? [init.signal] : []]);
  return new Promise((resolve, reject) => {
    const asking = (url.protocol === "https:" ? secure : plain)(url, {
      method: init.method ?? "GET", headers: Object.fromEntries(headers), lookup: guarded, signal,
      // A connection is for one request, so none that was allowed is used for another app.
      agent: false,
    }, answer => {
      const { statusCode: status = 502, headersDistinct } = answer;
      const given = new Headers(Object.entries(headersDistinct).flatMap(([name, values]) => values!.map(value => [name, value] as [string, string])));
      const how = given.get("content-encoding")?.toLowerCase() as keyof typeof unpack | undefined;
      const unpacked = how && unpack[how] ? answer.pipe(unpack[how]()) : answer;
      if (unpacked !== answer) {
        answer.on("error", error => unpacked.destroy(error));
        given.delete("content-encoding");
        given.delete("content-length");
      }
      const empty = [204, 205, 304].includes(status);
      if (empty) answer.resume();
      resolve(new Response(empty ? null : Readable.toWeb(unpacked) as ReadableStream<Uint8Array>, { status: status < 200 || status > 599 ? 502 : status, headers: given }));
    });
    asking.on("error", error => reject(wordsFor(error, url, init.signal)));
    asking.end(body);
  });
};

function wordsFor(error: Error & { code?: string }, url: URL, stopped?: AbortSignal | null) {
  if (error instanceof Inside || error instanceof Unreachable || stopped?.aborted) return error;
  if (error.name === "TimeoutError" || error.name === "AbortError") return new Unreachable(`${url.host} didn't answer within ${longest / 1000} seconds.`);
  if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") return new Unreachable(`There is no ${url.host}.`);
  if (error.code === "ECONNREFUSED") return new Unreachable(`Nothing answers at ${url.host}.`);
  return new Unreachable(`${url.host} can't be reached: ${error.message}`);
}

/** The text of an answer, up to `most` characters. `cut` says that there was more. */
export async function textOf(response: Response, most: number) {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  for (;;) {
    const { done, value } = await reader?.read().catch(error => { throw new Unreachable(`The answer stopped halfway: ${(error as Error).message}`); }) ?? { done: true, value: undefined };
    if (done) return { text, cut: false };
    text += value;
    if (text.length <= most) continue;
    await reader!.cancel().catch(() => {});
    return { text: text.slice(0, most), cut: true };
  }
}
