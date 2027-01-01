import { publicKey } from "../../../../lib/built-apps/sign-in.ts";

/** The public half of Pebble's key. An app where Pebble says who asks checks the signature with it. */
export const GET = async () => Response.json({ keys: [publicKey()] }, { headers: { "cache-control": "public, max-age=300" } });
