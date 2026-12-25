import { randomUUID } from "node:crypto";
import { createUIMessageStreamResponse, parseJsonEventStream, readUIMessageStream, uiMessageChunkSchema, type UIMessage, type UIMessageChunk } from "ai";
import { z } from "zod";
import { chatId } from "./chats.ts";
import { read } from "./guard.ts";
import { connection } from "./littledb.ts";
import { answerTool, listChats, loadChat, saveMessage } from "./local.ts";
import { chatsOf, type Person } from "./people.ts";
import { Refused } from "./refused.ts";

/**
 * The assistant on this computer, at the addresses LittleDB has for a deployed one. So the page talks to
 * both in one way, with `littleAgent`. It answers only what this app's pages ask for.
 */
export async function localAgent(request: Request, person: Person, [part, id, action]: string[]): Promise<Response> {
  if (connection()) throw new Refused(404, "The assistant runs in LittleDB.");
  const call = `${request.method} /${part}${id === undefined ? "" : "/id"}${action === undefined ? "" : `/${action}`}`;
  if (part === "triggers") return forward(request, person, id, action);
  if (call === "POST /chat") return talk(request, person);
  if (call === "GET /chats") return Response.json({ chats: listChats(person.id), cursor: null });
  const session = sessionOf(person, id);
  if (call === "GET /chats/id") return Response.json({ messages: loadChat(session) });
  if (call === "POST /chats/id/tool-results") {
    const { toolCallId, output, error } = await read(request, z.object({ toolCallId: z.string(), output: z.unknown(), error: z.string().optional() }));
    // Only the person's own page has seen this id, and it cannot be guessed.
    answerTool(toolCallId, error === undefined ? output : { error });
    return Response.json({ delivered: true });
  }
  // Here the closed stream has stopped the answer already.
  if (call === "POST /chats/id/stop") return new Response(null, { status: 204 });
  // LittleDB can give a page the answer it lost. Here an answer ends with its page.
  if (call === "GET /chats/id/stream") return new Response(null, { status: 204 });
  throw new Refused(404, "Not found.");
}

const sessionOf = (person: Person, chat?: string) => {
  const known = chatId.safeParse(chat);
  if (!known.success) throw new Refused(404, "There is no such conversation.");
  return `${person.id}.${known.data}`;
};

/** Calls the program that `dev.ts` starts beside the app. */
async function ask(path: string, init?: RequestInit) {
  const { LOCAL_AGENT_URL: url, LOCAL_AGENT_TOKEN: token } = process.env;
  if (!url) throw new Refused(503, "The assistant is not running. Start the app with npm run dev.");
  return fetch(`${url}${path}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...init?.headers } });
}

/** What the assistant watches for this person. The person comes from the session, never from the page. */
async function forward(request: Request, person: Person, id?: string, action?: string) {
  const path = ["/triggers", ...[id, action].flatMap(part => part === undefined ? [] : encodeURIComponent(part))].join("/");
  const { status, headers, body } = await ask(`${path}?user=${encodeURIComponent(person.id)}`, { method: request.method });
  return new Response(body, { status, headers: { "content-type": headers.get("content-type") ?? "application/json" } });
}

const newMessage = z.object({
  chatId,
  message: z.object({ id: z.string().max(100), role: z.literal("user"), parts: z.array(z.object({ type: z.literal("text"), text: z.string() })).min(1) }),
});

/** One turn: saves what the person wrote, streams the answer to the page and saves that too. */
async function talk(request: Request, person: Person) {
  const { chatId: chat, message } = await read(request, newMessage);
  const session = sessionOf(person, chat);
  const { main, since } = chatsOf(person);
  const begun = listChats(person.id).find(({ id }) => id === chat)?.createdAt;
  if (chat.startsWith("main") ? chat !== main.at(-1) : begun && Date.parse(begun) < since) {
    throw new Refused(409, "Start a new chat because this chat's attached memory could not be verified.");
  }
  saveMessage(session, message);

  const prompt = message.parts.map(({ text }) => text).join("\n");
  const upstream = await ask(`/sessions/${session}/messages`, { method: "POST", headers: { accept: "text/event-stream" }, body: JSON.stringify({ prompt }) });
  if (!upstream.ok || !upstream.body) throw new Refused(502, "The assistant could not answer.");
  request.signal.addEventListener("abort", () => void ask(`/sessions/${session}/stop`, { method: "POST", body: "{}" }).catch(() => {}), { once: true });

  const id = randomUUID();
  const [forPage, forUs] = parseJsonEventStream({ stream: upstream.body, schema: uiMessageChunkSchema }).pipeThrough(new TransformStream({
    transform(chunk, controller: TransformStreamDefaultController<UIMessageChunk>) {
      if (!chunk.success) throw chunk.error;
      controller.enqueue(chunk.value.type === "start" ? { ...chunk.value, messageId: id } : chunk.value);
    },
  })).tee();
  const saved = save(session, forUs);
  // The page's answer ends after ours is saved, so what the page asks next already has it.
  const stream = forPage.pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({ flush: () => saved }));
  return createUIMessageStreamResponse({ stream });
}

async function save(session: string, stream: ReadableStream<UIMessageChunk>) {
  let answer: UIMessage | undefined;
  try {
    for await (const message of readUIMessageStream({ stream, terminateOnError: true })) answer = message;
  } catch {
    // The page shows that the answer failed. What there is of it stays.
  }
  if (answer?.parts.length) saveMessage(session, answer);
}
