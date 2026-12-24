import { z } from "zod";
import { auth } from "../../../lib/auth.ts";
import { name, password } from "../../../lib/fields.ts";
import { anyone, read } from "../../../lib/guard.ts";
import { join } from "../../../lib/people.ts";

export const POST = anyone(async request => {
  const { invitation, ...account } = await read(request, z.object({ invitation: z.string(), name, password }));
  const email = await join(invitation, account);
  return auth().api.signInEmail({ body: { email, password: account.password }, headers: request.headers, asResponse: true });
});
