import { streamHarness } from "@little-stack/harness";
import { z } from "zod";
import { contextFor } from "../../../agents/data-assistant/access";
import { harness } from "../../../src/app-state";
import { chatSession, currentDemoPerson, isLocalRequest } from "../../../src/demo-session";

export const runtime = "nodejs";

// A harness session keeps files, not the conversation, so the page sends the chat so far as text.
// Nothing in it grants access: the tools go by the signed-in staff member.
const incoming = z.object({
  id: z.uuid(),
  messages: z.array(z.object({
    id: z.string(),
    role: z.enum(["user", "assistant"]),
    parts: z.array(z.object({ type: z.literal("text"), text: z.string() })),
  })),
});

export async function POST(request: Request) {
  const person = isLocalRequest(request) ? currentDemoPerson(request) : undefined;
  if (!person) return new Response("Select a local demo staff member.", { status: 401 });
  const body = incoming.safeParse(await request.json().catch(() => null));
  const messages = body.data?.messages.filter(message => message.parts.some(part => part.text.trim())) ?? [];
  if (!body.success || messages.at(-1)?.role !== "user") return new Response("Send a text question.", { status: 400 });

  const turn = streamHarness({
    harness, messages,
    session: chatSession(person.alias, body.data.id), extraBody: contextFor(person), abortSignal: request.signal,
    uiMessageStream: {
      onError(error) {
        console.error(error);
        return "Something went wrong. The server log says what.";
      },
    },
  });
  return turn.toUIMessageStreamResponse({ headers: { "cache-control": "no-store" } });
}
