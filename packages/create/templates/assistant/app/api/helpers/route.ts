import { z } from "zod";
import { chatId } from "../../../lib/chats.ts";
import { timeZone } from "../../../lib/fields.ts";
import { read, signedIn } from "../../../lib/guard.ts";
import { keepReport, takeReport } from "../../../lib/reports.ts";

/** The person's page says that helpers work for this conversation. With `take` it asks whether it is the one that brings their results. */
export const POST = signedIn(async (request, person) => {
  const { chat, job, take, ...here } = await read(request, z.object({ chat: chatId, job: z.string().max(200), take: z.boolean().optional(), timeZone: timeZone.optional() }));
  if (take) return Response.json({ yours: await takeReport(person, chat, job) });
  keepReport(person, chat, job, here.timeZone);
  return new Response(null, { status: 204 });
});
