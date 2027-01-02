import { z } from "zod";
import { read, signedIn } from "../../../lib/guard.ts";
import { addDevice, claimDevices, forgetDevice } from "../../../lib/notices.ts";
import { sessionFrom } from "../../../lib/people.ts";
import { publicKey } from "../../../lib/push.ts";

// The devices that a page may notify. A browser has an `endpoint` of its own for each page.

const endpoint = z.url().max(2000);
/** As the browser gives them: a point on the curve, and 16 random bytes. */
const keys = z.object({ p256dh: z.string().regex(/^B[\w-]{86}=?$/u), auth: z.string().regex(/^[\w-]{22}(?:==)?$/u) });

/** The browser needs the key to allow notifications. */
export const GET = signedIn(async () => Response.json({ key: publicKey() }));

/** Which of these are on for whoever is signed in. What somebody else allowed in the same browser ends. */
export const PATCH = signedIn(async (request, person) => {
  const { endpoints } = await read(request, z.object({ endpoints: z.array(endpoint) }));
  return Response.json({ on: claimDevices(person, (await sessionFrom(request.headers))!, endpoints) });
});

export const POST = signedIn(async (request, person) => {
  const { page, endpoint: address, keys: own } = await read(request, z.object({ page: z.string(), endpoint, keys }));
  // `signedIn` has checked that this is the app's own address, as the browser sees it.
  await addDevice(person, (await sessionFrom(request.headers))!, page, request.headers.get("origin")!, { endpoint: address, ...own });
  return Response.json({ on: true });
});

export const DELETE = signedIn(async (request, person) => {
  forgetDevice(person, (await read(request, z.object({ endpoint }))).endpoint);
  return Response.json({ on: false });
});
