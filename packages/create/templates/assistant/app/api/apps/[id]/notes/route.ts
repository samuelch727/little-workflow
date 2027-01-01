import { z } from "zod";
import { readNotes, writeNote } from "../../../../../lib/app-notes.ts";
import { appNoteForm, owner } from "../../../../../lib/fields.ts";
import { read, signedIn } from "../../../../../lib/guard.ts";
import { Refused } from "../../../../../lib/refused.ts";

type Params = { id: string };

/** What people use this app for, as far as this person may read it. The address names whose app it is, and the team to show. */
export const GET = signedIn<Params>(async (request, person, { id }) => {
  const { team, ...where } = Object.fromEntries(new URL(request.url).searchParams);
  const whose = owner.safeParse(where);
  if (!whose.success) throw new Refused(404, "This app is not here any more.");
  return Response.json({ notes: await readNotes(person, whose.data, id, team) });
});

/** Writes a note `for` somebody, or changes `note`. Like a skill, `/api/skills` says yes to one that was learned, and takes one out. */
export const POST = signedIn<Params>(async (request, person, { id }) => {
  const { owner: whose, for: to, note, ...says } = await read(request, appNoteForm.and(z.object({ owner, for: owner, note: z.string().optional() })));
  await writeNote(person, whose, id, to, says, note);
  return Response.json({});
});
