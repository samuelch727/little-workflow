import { owner, skillForm } from "../../../lib/fields.ts";
import { read, signedIn } from "../../../lib/guard.ts";
import { writeSkill } from "../../../lib/skills.ts";

/** Writes a new skill. `lib/memory-access.ts` says who may do that for others, and LittleDB checks it again. */
export const POST = signedIn(async (request, person) => {
  const { owner: whose, ...written } = await read(request, skillForm.extend({ owner }));
  await writeSkill(person, whose, written);
  return Response.json({});
});
