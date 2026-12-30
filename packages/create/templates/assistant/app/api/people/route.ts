import { z } from "zod";
import { assistant, company } from "../../../lib/brand.ts";
import { email, role, team } from "../../../lib/fields.ts";
import { adminOnly, read } from "../../../lib/guard.ts";
import { mailIsOn, sendMail } from "../../../lib/mail.ts";
import { invite, listPeople } from "../../../lib/people.ts";

export const GET = adminOnly(async () => Response.json({ people: listPeople() }));

export const POST = adminOnly(async (request, person) => {
  const invitation = await read(request, z.object({ email, role, team }));
  const link = new URL(`/join/${invite(invitation, person)}`, request.headers.get("origin")!).href;
  const text = `${person.name} invited you to work with ${assistant} at ${company}. Open this link to make your account. It works once, for a week.\n\n${link}`;
  const sent = await sendMail({ to: invitation.email, subject: `${person.name} invited you to ${company}`, text }).then(mailIsOn, error => {
    console.error(error);
    return false;
  });
  // The person who invites gets the link too, for when no email arrives.
  return Response.json({ link, sent });
});
