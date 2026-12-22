import { timingSafeEqual } from "node:crypto";
import { signUserToken } from "@little-stack/littledb/agents/server";
import { sampleCustomer } from "../world/sample-customers.ts";

export function localBrowserRequest(request: Request) {
  const host = request.headers.get("host");
  return process.env.NODE_ENV !== "production" && host !== null &&
    /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/u.test(host) &&
    request.headers.get("origin") === `http://${host}`;
}

export async function sampleCredentials(request: Request) {
  if (!localBrowserRequest(request)) return null;
  const { DESK_SAMPLE_ACCESS_CODE: expected, LITTLEDB_USER_SECRET: secret, NEXT_PUBLIC_AGENT_URL: address } = process.env;
  const customer = sampleCustomer(request.headers.get("x-desk-customer"));
  const supplied = request.headers.get("authorization");
  if (!expected || expected.length < 24 || !secret || !address || !customer || !supplied?.startsWith("Bearer ")) return null;
  const provided = Buffer.from(supplied.slice(7));
  const wanted = Buffer.from(expected);
  if (wanted.length !== provided.length || !timingSafeEqual(wanted, provided)) return null;
  const url = new URL(address);
  const connection = /\/c\/([\w-]{1,100})\/?$/u.exec(url.pathname)?.[1];
  if (!connection || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  return { url: url.href, customerId: customer.id, token: () => signUserToken(secret, {
    user: customer.id, connection, params: { customerId: customer.id }, expiresInSeconds: 300,
  }) };
}
