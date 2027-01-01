import { z } from "zod";
import { shared, timeZone } from "../../../../lib/fields.ts";
import { read, signedIn } from "../../../../lib/guard.ts";
import { partsOf, type PageIcon } from "../../../../lib/page-icons.ts";
import { bringBack, deletePage, findPage, pausePage, pickIcon, sharePage } from "../../../../lib/pages.ts";
import { Refused } from "../../../../lib/refused.ts";
import { letWake } from "../../../../lib/wakes.ts";

type Params = { id: string };
const icon = z.string().refine((icon): icon is PageIcon => partsOf(icon) !== undefined, "There is no such icon.");

/** A page, or one of its earlier versions with `?version=1`. */
export const GET = signedIn<Params>(async (request, person, { id }) => {
  const version = Number(new URL(request.url).searchParams.get("version")) || undefined;
  const page = findPage(person, id, version);
  if (!page) throw new Refused(404, "This page is not here any more.");
  return Response.json(page);
});

export const PATCH = signedIn<Params>(async (request, person, { id }) => {
  const change = await read(request, z.union([z.object({ shared }), z.object({ bringBack: z.int() }), z.object({ paused: z.boolean() }), z.object({ icon }), z.object({ wakes: z.boolean(), timeZone: timeZone.optional() })]));
  if ("wakes" in change) letWake(person, id, change.wakes, change.timeZone);
  else if ("shared" in change) sharePage(person, id, change.shared);
  else if ("icon" in change) pickIcon(person, id, change.icon);
  else if ("paused" in change) pausePage(person, id, change.paused);
  else await bringBack(person, id, change.bringBack);
  return Response.json(findPage(person, id));
});

export const DELETE = signedIn<Params>(async (_request, person, { id }) => {
  deletePage(person, id);
  return new Response(null, { status: 204 });
});
