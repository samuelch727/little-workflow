import { z } from "zod";
import { read, signedIn } from "../../../lib/guard.ts";
import { saveOrderNote } from "../../../lib/order-notes.ts";

/** The page calls this after Allow. In a group chat the app saves it itself: see `decide` in `lib/group-answers.ts`. */
export const POST = signedIn(async (request, person) =>
  Response.json(saveOrderNote(person, await read(request, z.object({ order: z.string(), note: z.string().trim().min(1).max(2000) })))));
