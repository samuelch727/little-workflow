import { withEffect } from "@little-stack/harness";
import { remoteTools, type RemoteToolClientCall } from "@little-stack/harness/remote-tools";
import type { ToolSet } from "ai";
import { inApp } from "./app-address.ts";
import { contracts } from "./contracts.ts";

/** The tools that call the app, which answers in `app/api/tools/route.ts`. `personOf` says who the turn is for. */
export function appTools(personOf: (call: RemoteToolClientCall) => string | undefined): ToolSet {
  const tools: ToolSet = remoteTools(contracts, {
    // `npm run connect` gives both sides the same APP_TOOL_SECRET.
    endpoint: inApp("/api/tools"),
    scope: "assistant",
    headers: async call => {
      const headers = new Headers();
      const person = personOf(call);
      const secret = process.env.APP_TOOL_SECRET;
      if (person && secret) headers.set("x-person", await signPerson(secret, person));
      return headers;
    },
  });
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, withEffect(tool, "read")]));
}

const minutes = 5;

/** Proves to the app which person a call is for. */
export async function signPerson(secret: string, person: string, now = Date.now()) {
  const claim = `${person}.${now + minutes * 60_000}`;
  return `${claim}.${Buffer.from(await crypto.subtle.sign("HMAC", await key(secret), Buffer.from(claim))).toString("base64url")}`;
}

/** The person a call is for, or undefined when the proof is wrong or old. */
export async function readPerson(secret: string, proof: string | null, now = Date.now()) {
  const [, claim, person, until, signature] = /^(([\w-]+)\.(\d+))\.([\w-]+)$/u.exec(proof ?? "") ?? [];
  if (!claim || !signature || Number(until) < now) return undefined;
  return await crypto.subtle.verify("HMAC", await key(secret), Buffer.from(signature, "base64url"), Buffer.from(claim)) ? person : undefined;
}

function key(secret: string) {
  return crypto.subtle.importKey("raw", Buffer.from(secret), { name: "HMAC", hash: "SHA-384" }, false, ["sign", "verify"]);
}
