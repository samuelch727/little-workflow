import { littleDBFromEnv } from "@little-stack/littledb";
import { littleAgent } from "@little-stack/littledb/agents/client";
import { chatId } from "../../../lib/chats.ts";
import { signedIn } from "../../../lib/guard.ts";
import { guided, noteComplaint } from "../../../lib/guide.ts";
import { connection, userToken } from "../../../lib/littledb.ts";
import { Refused } from "../../../lib/refused.ts";
import { traceOf } from "../../../lib/trace.ts";

/** Thumbs for a reply, or what the person did after it. LittleDB learns from both. The reply must be in one of this person's own conversations. */
export const POST = signedIn(async (request, person) => {
  const db = littleDBFromEnv();
  const agent = connection();
  if (db.offline || !agent) throw new Refused(404, "The assistant is not connected to LittleDB.");
  const { history } = littleAgent(agent.url, { user: (await userToken(person))! });
  const said = guided() && person.role === "admin" ? await request.clone().json().catch(() => null) as { thumbs?: string; comment?: string } | null : null;
  let trace: string | undefined;
  const response = await db.feedbackHandler({
    authorize: () => ({ userId: `u:${person.id}` }),
    resolveTrace: async ({ messageId, sessionId }) => {
      const chat = chatId.safeParse(sessionId);
      if (!messageId || !chat.success) return null;
      return trace = traceOf((await history(chat.data)).find(({ id, role }) => id === messageId && role === "assistant"));
    },
  })(request);
  if (response.ok && trace && said?.thumbs === "down") await noteComplaint(trace, !!said.comment);
  return response;
});
