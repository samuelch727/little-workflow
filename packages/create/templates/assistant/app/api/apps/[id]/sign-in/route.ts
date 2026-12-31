import { z } from "zod";
import { finishSignIn, signOutOf, startSignIn, useKey } from "../../../../../lib/apps.ts";
import { owner } from "../../../../../lib/fields.ts";
import { read, signedIn } from "../../../../../lib/guard.ts";
import { Refused } from "../../../../../lib/refused.ts";

type Params = { id: string };

/** Signs in with a key, or answers with the address of the app's own sign-in page. `from` is the page to come back to. */
export const POST = signedIn<Params>(async (request, person, { id }) => {
  const { owner: whose, key, from } = await read(request, z.object({ owner, key: z.string().trim().min(1, "Paste the key.").optional(), from: z.string().optional() }));
  if (key !== undefined) {
    await useKey(person, whose, id, key);
    return Response.json({});
  }
  // `signedIn` has checked that this is the app's own address, as the person's browser knows it.
  const back = new URL(`/api/apps/${encodeURIComponent(id)}/sign-in`, request.headers.get("origin")!);
  back.search = new URLSearchParams({ ...whose, from: from ?? "" }).toString();
  return Response.json({ url: await startSignIn(person, whose, id, back.href) });
});

/** The person comes back from the app's sign-in page. LittleDB finishes it only for who began it. */
export const GET = signedIn<Params>(async (request, person, { id }) => {
  const { from, littledb_sign_in: code, ...rest } = Object.fromEntries(new URL(request.url).searchParams);
  const whose = owner.safeParse(rest);
  try {
    if (!code || !whose.success) return go(failed(id));
    await finishSignIn(person, whose.data, id, code);
  } catch (error) {
    if (error instanceof Refused) return go(failed(id));
    throw error;
  }
  return go(inside(from));
});

export const DELETE = signedIn<Params>(async (request, person, { id }) => {
  const { owner: whose } = await read(request, z.object({ owner }));
  await signOutOf(person, whose, id);
  return Response.json({});
});

const go = (location: string) => new Response(null, { status: 303, headers: { location } });
const failed = (id: string) => `/skills?${new URLSearchParams({ failed: id })}`;

/** A page of this app. An address that leads anywhere else is not followed. */
function inside(from = "") {
  const here = "http://app.invalid";
  const url = from && URL.canParse(from, here) ? new URL(from, here) : undefined;
  return url?.origin === here && !url.pathname.startsWith("//") ? url.pathname + url.search : "/skills";
}
