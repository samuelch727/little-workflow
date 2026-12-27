import { createHmac, timingSafeEqual } from "node:crypto";
import { appSecret } from "./auth.ts";

/**
 * A person's key to this app's MCP server, `app/api/mcp/route.ts`. Only this app signs and reads it, so no secret of
 * yours goes to LittleDB. `userToken` and `app/api/agent-params` put it in the params, and LittleDB sends it back as
 * `Authorization: Bearer` when the assistant uses that server for this person. Your project team can read it in the
 * turn's trace. It opens only this person's things in this app, and only for two hours.
 */
const hours = 2;

/** Says who, and until when. It outlives the user token by an hour, so an answer started late can still finish. */
export function signAppToken(person: string, now = Date.now()) {
  const claim = `${person}.${now + hours * 3_600_000}`;
  return `${claim}.${signature(claim)}`;
}

/** The person's id, or undefined when the key is wrong or old. */
export function personOfAppToken(token: string | undefined, now = Date.now()) {
  const [, claim, person, until, given] = /^(([\w-]+)\.(\d+))\.([\w-]+)$/u.exec(token ?? "") ?? [];
  if (!claim || !given || Number(until) < now) return undefined;
  const expected = Buffer.from(signature(claim));
  const actual = Buffer.from(given);
  return actual.length === expected.length && timingSafeEqual(actual, expected) ? person : undefined;
}

function signature(claim: string) {
  // A key of its own, so a signed cookie can never pass for one of these.
  const key = createHmac("sha256", appSecret()).update("app token").digest();
  return createHmac("sha256", key).update(claim).digest("base64url");
}
