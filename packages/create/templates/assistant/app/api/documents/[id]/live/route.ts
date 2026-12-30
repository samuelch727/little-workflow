import { z } from "zod";
import { read, signedIn } from "../../../../../lib/guard.ts";
import { change, firstFile, join, leave, point } from "../../../../../lib/together.ts";

type Params = { id: string };
const page = z.string().min(8).max(60);
const does = z.discriminatedUnion("do", [
  z.object({ do: z.literal("open"), page, visit: page, room: z.string().optional(), at: z.int().min(0).optional() }),
  z.object({ do: z.literal("change"), page, room: z.string(), copy: page, number: z.int().min(1), at: z.int().min(0), change: z.json(), cursor: z.json().optional() }),
  z.object({ do: z.literal("point"), page, room: z.string(), cursor: z.json() }),
  z.object({ do: z.literal("leave"), page, visit: page }),
]);

/** What a page with an open document does. What the others do comes through `api/groups/live`. */
export const POST = signedIn<Params>(async (request, person, { id }) => {
  const asked = await read(request, does);
  if (asked.do === "open") return Response.json(await join(person, id, asked));
  if (asked.do === "change") await change(person, id, asked.room, asked.page, { page: asked.copy, number: asked.number, at: asked.at, change: asked.change }, asked.cursor);
  else if (asked.do === "point") await point(person, id, asked.room, asked.page, asked.cursor);
  else await leave(person, id, asked);
  return Response.json({});
});

/** The file that everybody in this room began with. `?room=` says which room. */
export const GET = signedIn<Params>(async (request, person, { id }) =>
  new Response((await firstFile(person, id, new URL(request.url).searchParams.get("room") ?? "")).slice(), { headers: { "content-type": "application/octet-stream", "x-content-type-options": "nosniff", "cache-control": "private, no-store" } }));
