import { z } from "zod";
import { assistantsOf } from "../../../lib/assistants.ts";
import { chatId, markSeen, mine } from "../../../lib/chats.ts";
import { read, signedIn } from "../../../lib/guard.ts";
import { learnedAt } from "../../../lib/memory.ts";

export const GET = signedIn(async (_request, person) => {
  // Without an answer about the notes, nothing is marked as new.
  const learned = assistantsOf(person).length ? await learnedAt(person).catch(() => undefined) : undefined;
  return Response.json(mine(person, learned));
});

/** The person has read a conversation up to this turn. */
export const POST = signedIn(async (request, person) => {
  const { chat, turns } = await read(request, z.object({ chat: chatId, turns: z.int().min(0) }));
  markSeen(person, chat, turns);
  return Response.json({});
});
