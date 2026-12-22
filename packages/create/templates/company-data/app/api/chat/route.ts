import { streamHarness } from "@little-stack/harness";
import { z } from "zod";
import { contextFor } from "../../../agents/data-assistant/access";
import { harness } from "../../../src/app-state";
import { chatSession, currentDemoPerson, isLocalRequest } from "../../../src/demo-session";

export const runtime = "nodejs";

const incoming = z.object({
  id: z.uuid(),
  messages: z.array(z.object({
    id: z.string(),
    role: z.enum(["system", "user", "assistant"]),
    parts: z.array(z.unknown()),
  })).min(1),
});
const textPart = z.object({ type: z.literal("text"), text: z.string().trim().min(1) });

export async function POST(request: Request) {
  const person = isLocalRequest(request) ? currentDemoPerson(request) : undefined;
  if (!person) return new Response("Select a local demo staff member.", { status: 401 });
  const body = incoming.safeParse(await request.json().catch(() => null));
  const message = body.data?.messages.at(-1);
  const part = textPart.safeParse(message?.parts[0]);
  if (!body.success || message?.role !== "user" || message.parts.length !== 1 || !part.success) {
    return new Response("Send one text question.", { status: 400 });
  }

  const turn = streamHarness({
    harness, messages: [{ id: message.id, role: "user", parts: [part.data] }],
    session: chatSession(person.alias, body.data.id), extraBody: contextFor(person), abortSignal: request.signal,
  });
  return turn.toUIMessageStreamResponse({ headers: { "cache-control": "no-store" } });
}
