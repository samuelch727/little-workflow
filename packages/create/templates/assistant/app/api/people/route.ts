import { z } from "zod";
import { email, role, team } from "../../../lib/fields.ts";
import { adminOnly, read } from "../../../lib/guard.ts";
import { sendMail } from "../../../lib/mail.ts";
import { invite, listPeople } from "../../../lib/people.ts";

export const GET = adminOnly(async () => Response.json({ people: listPeople() }));

export const POST = adminOnly(async (request, person) => {
  const invitation = await read(request, z.object({ email, role, team }));
  const link = new URL(`/join/${invite(invitation, person)}`, request.headers.get("origin")!).href;
  await sendMail({ to: invitation.email, subject: `${person.name} invited you`, text: link });
  return Response.json({ link });
});
