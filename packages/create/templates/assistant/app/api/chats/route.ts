import { z } from "zod";
import { chatId, markSeen, mine } from "../../../lib/chats.ts";
import { read, signedIn } from "../../../lib/guard.ts";

export const GET = signedIn(async (_request, person) => Response.json(mine(person)));

/** The person has read a conversation up to this turn. */
export const POST = signedIn(async (request, person) => {
  const { chat, turns } = await read(request, z.object({ chat: chatId, turns: z.int().min(0) }));
  markSeen(person, chat, turns);
  return Response.json({});
});
