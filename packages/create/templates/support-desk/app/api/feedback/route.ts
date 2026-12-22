import { littleDBFromEnv } from "@little-stack/littledb";
import { littleAgent } from "@little-stack/littledb/agents/client";
import { z } from "zod";
import { sampleCredentials } from "../../sample-auth";

const metadata = z.object({ littledb: z.object({ traceId: z.string() }) });

export async function POST(request: Request) {
  const db = littleDBFromEnv();
  if (db.offline) return new Response(null, { status: 404 });
  const session = await sampleCredentials(request);
  if (!session) return new Response(null, { status: 401 });
  const agent = littleAgent(session.url, { user: session.token });
  return db.feedbackHandler({
    authorize: () => ({ userId: `u:${session.customerId}` }),
    resolveTrace: async ({ messageId, sessionId }) => {
      if (!messageId || !sessionId || !/^[\da-f-]{36}$/i.test(sessionId)) return null;
      const messages = await agent.history(sessionId);
      const message = messages.find(entry => entry.id === messageId && entry.role === "assistant");
      const result = metadata.safeParse(message?.metadata);
      return result.success ? { traceId: result.data.littledb.traceId } : null;
    },
  })(request);
}
