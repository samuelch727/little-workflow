import { z } from "zod";
import { auth } from "../../../lib/auth.ts";
import { email, name, password } from "../../../lib/fields.ts";
import { anyone, read } from "../../../lib/guard.ts";
import { signUp } from "../../../lib/people.ts";

export const POST = anyone(async request => {
  const account = await read(request, z.object({ name, email, password }));
  await signUp(account);
  return auth().api.signInEmail({ body: account, headers: request.headers, asResponse: true });
});
