import { createHash } from "node:crypto";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { streamHarness } from "@little-stack/harness";
import { z } from "zod";
import { createDashboardAgent } from "../../../agents/hr-dashboards/agent.ts";
import { browserSession } from "../../../server/browser.ts";
import { signHrToken } from "../../../server/hr-token.ts";
import { hrApi } from "../../../server/hr.ts";
import { jsonBody, noStore, refused } from "../../../server/http.ts";
import { demoModel } from "../../../server/mock-model.ts";

// A harness session keeps files, not the conversation, so the page sends the chat so far as text.
// Nothing in it grants access: the HR tools go by the signed-in viewer.
const bodySchema = z.object({
  id: z.string(),
  messages: z.array(z.object({
    id: z.string(), role: z.enum(["user", "assistant"]),
    parts: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  })),
  dashboard: z.unknown().optional(),
});
let harness: ReturnType<typeof createDashboardAgent> | undefined;

export async function POST(request: Request) {
  const identity = browserSession(request);
  if (!identity) return refused(401, "Select a demo viewer first.");
  const body = bodySchema.safeParse(await jsonBody(request));
  const messages = body.data?.messages.filter(message => message.parts.length > 0) ?? [];
  if (!body.success || messages.at(-1)?.role !== "user") return refused(400, "Send a text message to the agent.");
  const session = createHash("sha256").update(JSON.stringify([identity.id, body.data.id])).digest("hex");
  if (!harness) {
    const apiKey = process.env.DEEPSEEK_API_KEY;
    const model = apiKey ? createDeepSeek({ apiKey })(process.env.DEEPSEEK_MODEL || "deepseek-v4-flash") : demoModel();
    harness = createDashboardAgent({ fetch: hrApi.remote }, model);
  }
  return streamHarness({
    harness, session, messages, abortSignal: request.signal,
    uiMessageStream: { onError: () => "The demo agent could not finish the turn." },
    extraBody: { dashboard: body.data.dashboard, params: { hrToken: await signHrToken(identity, session) } },
  }).toUIMessageStreamResponse({ headers: noStore });
}
