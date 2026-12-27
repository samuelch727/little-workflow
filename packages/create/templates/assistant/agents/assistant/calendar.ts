import { withEffect } from "@little-stack/harness";
import { remoteTool, remoteTools, type RemoteToolClientCall } from "@little-stack/harness/remote-tools";
import { z } from "zod";

export const dates = z.object({
  from: z.iso.date().optional().describe("First day, such as 2026-12-14"),
  through: z.iso.date().optional().describe("Last day, included"),
});

/** What the assistant can ask the app. The app answers in `app/api/tools/route.ts`. */
export const calendarContract = remoteTool({
  name: "company_calendar",
  description: "Dates at Pebble Bikes: the company's and the person's own team's.",
  inputSchema: dates,
  outputSchema: z.object({
    today: z.string(),
    events: z.array(z.object({ date: z.string(), title: z.string(), who: z.string() })),
  }),
});

/** The tool that calls the app. `personOf` says who the turn is for. */
export function calendarTool(personOf: (call: RemoteToolClientCall) => string | undefined) {
  const { company_calendar } = remoteTools([calendarContract], {
    // On LittleDB, set APP_URL to your app's public address, and give both sides the same APP_TOOL_SECRET.
    endpoint: new URL("/api/tools", process.env.APP_URL ?? "http://127.0.0.1:3000").href,
    scope: "assistant",
    headers: async call => {
      const headers = new Headers();
      const person = personOf(call);
      const secret = process.env.APP_TOOL_SECRET;
      if (person && secret) headers.set("x-person", await signPerson(secret, person));
      return headers;
    },
  });
  return withEffect(company_calendar, "read");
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
  return crypto.subtle.importKey("raw", Buffer.from(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
