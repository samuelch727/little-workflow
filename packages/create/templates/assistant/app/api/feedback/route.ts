import { littleDBFromEnv } from "@little-stack/littledb";
import { littleAgent } from "@little-stack/littledb/agents/client";
import { z } from "zod";
import { chatId } from "../../../lib/chats.ts";
import { signedIn } from "../../../lib/guard.ts";
import { connection, userToken } from "../../../lib/littledb.ts";
import { Refused } from "../../../lib/refused.ts";

const traced = z.object({ littledb: z.object({ traceId: z.string() }) });

/** Thumbs for a reply. LittleDB learns from them. The reply must be in one of this person's own conversations. */
export const POST = signedIn(async (request, person) => {
  const db = littleDBFromEnv();
  const agent = connection();
  if (db.offline || !agent) throw new Refused(404, "The assistant is not connected to LittleDB.");
  const { history } = littleAgent(agent.url, { user: (await userToken(person))! });
  return db.feedbackHandler({
    authorize: () => ({ userId: `u:${person.id}` }),
    resolveTrace: async ({ messageId, sessionId }) => {
      const chat = chatId.safeParse(sessionId);
      if (!messageId || !chat.success) return null;
      const reply = (await history(chat.data)).find(({ id, role }) => id === messageId && role === "assistant");
      const { data } = traced.safeParse(reply?.metadata);
      return data ? { traceId: data.littledb.traceId } : null;
    },
  })(request);
});
