import { z } from "zod";
import { adminOnly, read } from "../../../lib/guard.ts";
import { guide, note, Note, startPractice } from "../../../lib/guide.ts";

/** The setup guide of the first `npm start`, for the admin's pages. Who can ask for it has made their account, which is step 4. */
export const GET = adminOnly(async () => {
  const found = await guide();
  if (!found || found.done.includes(4)) return Response.json({ guide: found });
  await note({ done: [4] });
  return Response.json({ guide: await guide() });
});

const Said = Note.pick({ done: true, ended: true }).extend({ practice: z.literal("start").optional() });

export const POST = adminOnly(async request => {
  const { practice, ...what } = await read(request, Said);
  if (practice) startPractice();
  await note(what);
  return Response.json({ guide: await guide() });
});
