import { z } from "zod";
import { isHelper } from "../../../agents/assistant/helper-chat.ts";
import { chatId } from "../../../lib/chats.ts";
import { timeZone } from "../../../lib/fields.ts";
import { read, signedIn } from "../../../lib/guard.ts";
import { pageDoes, workFor } from "../../../lib/helper-work.ts";
import { keepAnswer, keepReport, takeReport } from "../../../lib/reports.ts";

const asked = z.union([
  z.object({ helper: chatId.refine(isHelper), timeZone: timeZone.optional() }),
  z.object({ doing: z.string().max(200) }),
  z.object({ left: chatId, message: z.string().max(200), timeZone: timeZone.optional() }),
  z.object({ chat: chatId, job: z.string().max(200), take: z.boolean().optional(), timeZone: timeZone.optional() }),
]);

/**
 * The person's page says that a `helper` has begun, that it is `doing` what a tool call asks for, that the person `left` a
 * conversation in the middle of an answer, or that helpers work for one. With `take` it asks whether it is the one that
 * brings their results.
 */
export const POST = signedIn(async (request, person) => {
  const body = await read(request, asked);
  if ("helper" in body) {
    workFor(person, body.helper, body.timeZone).catch(error => console.error("The app could not go on with the work of a helper.", error));
    return new Response(null, { status: 204 });
  }
  if ("doing" in body) {
    pageDoes(person, body.doing);
    return new Response(null, { status: 204 });
  }
  if ("left" in body) {
    keepAnswer(person, body.left, body.message, body.timeZone).catch(error => console.error("The app could not go on with an answer that nobody waits for.", error));
    return new Response(null, { status: 204 });
  }
  const { chat, job, take, ...here } = body;
  if (take) return Response.json({ yours: await takeReport(person, chat, job) });
  keepReport(person, chat, job, here.timeZone);
  return new Response(null, { status: 204 });
});
