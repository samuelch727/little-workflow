import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { createUIMessageStreamResponse, parseJsonEventStream, readUIMessageStream, uiMessageChunkSchema, type UIMessage, type UIMessageChunk } from "ai";
import { z } from "zod";
import { assistantIn } from "../agents/assistant/shared.ts";
import { assistantOf } from "./assistants.ts";
import { chatId, talkWith } from "./chats.ts";
import { read } from "./guard.ts";
import { connection } from "./littledb.ts";
import { LiveAnswer } from "./live-answer.ts";
import { fileLimits, giveFile, readUpTo, refusal, takeFile } from "./local-files.ts";
import { answerTool, listChats, loadChat, markStopped, nameChat, saveMessage } from "./local.ts";
import type { Person } from "./people.ts";
import { Refused } from "./refused.ts";

/** A person, or a group chat: the app asks for those itself. */
type User = Person | { id: string };

/**
 * The assistant on this computer, at the addresses LittleDB has for a deployed one. So the page talks to
 * both in one way, with `littleAgent`. It answers only what this app's pages ask for.
 */
export async function localAgent(request: Request, person: User, [part, id, action, file]: string[]): Promise<Response> {
  if (connection()) throw new Refused(404, "The assistant runs in LittleDB.");
  const call = `${request.method} /${part}${id === undefined ? "" : "/id"}${action === undefined ? "" : `/${action}`}${file === undefined ? "" : "/file"}`;
  if (part === "triggers") return forward(request, person, id, action);
  if (call === "POST /chat") return talk(request, person);
  if (call === "GET /chats") return Response.json({ chats: listChats(person.id), cursor: null });
  const session = sessionOf(person, id);
  if (call === "GET /chats/id") return Response.json({ messages: loadChat(session) });
  if (call === "PATCH /chats/id") {
    nameChat(session, (await read(request, z.object({ title: z.string().trim().min(1).max(200) }))).title);
    return new Response(null, { status: 204 });
  }
  if (call === "GET /chats/id/files") return fileLimits();
  if (call === "POST /chats/id/files") return takeFile(request, session);
  if (call === "GET /chats/id/files/file") return giveFile(session, file!);
  if (call === "POST /chats/id/tool-results") {
    const { toolCallId, output, error, content } = await read(request, z.object({ toolCallId: z.string(), output: z.unknown().optional(), error: z.string().optional(), content: pictures.optional() }));
    // Only the person's own page has seen this id, and it cannot be guessed.
    answerTool(toolCallId, error !== undefined ? { error } : content ? { content } : output);
    return Response.json({ delivered: true });
  }
  if (call === "POST /chats/id/stop") {
    const { messageId, now, steer } = await read(request, z.object({ messageId: z.string().optional(), now: z.boolean().optional(), steer: z.boolean().optional() }));
    // Without both, a page only stopped reading an answer that it did not ask for. Here that one goes on.
    if (messageId ? live.get(session)?.answer.message === messageId : now) await stop(session);
    if (messageId && now && !steer) markStopped(session, messageId);
    return new Response(null, { status: 204 });
  }
  if (call === "GET /chats/id/stream") {
    const running = live.get(session);
    return running ? createUIMessageStreamResponse({ stream: running.answer.read() }) : new Response(null, { status: 204 });
  }
  throw new Refused(404, "Not found.");
}

const sessionOf = (person: User, chat?: string) => {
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
async function forward(request: Request, person: User, id?: string, action?: string) {
  const path = ["/triggers", ...[id, action].flatMap(part => part === undefined ? [] : encodeURIComponent(part))].join("/");
  const { status, headers, body } = await ask(`${path}?user=${encodeURIComponent(person.id)}`, { method: request.method });
  return new Response(body, { status, headers: { "content-type": headers.get("content-type") ?? "application/json" } });
}

/** What the assistant sees of a page's answer: words and pictures. */
const pictures = z.array(z.union([
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("file"), mediaType: z.string(), data: z.base64() }),
]));

const newMessage = z.object({
  chatId,
  message: z.object({ id: z.string().max(100), role: z.literal("user"), parts: z.array(z.union([
    z.object({ type: z.literal("text"), text: z.string() }),
    z.object({ type: z.literal("file"), url: z.string().regex(/^littledb-file:[0-9a-f]{64}$/u), mediaType: z.string(), filename: z.string().optional() }),
  ])).min(1) }),
});

type Running = { answer: LiveAnswer; saved: Promise<void>; stopped?: boolean };
/** The answers that are being written now. Next.js loads this file more than once, so they are kept outside it. */
const live = (globalThis as { liveAnswers?: Map<string, Running> }).liveAnswers ??= new Map();

/** One turn: saves what the person wrote, streams the answer to the page and saves that too. */
async function talk(request: Request, person: User) {
  const { chatId: chat, message } = await read(request, newMessage);
  const session = sessionOf(person, chat);
  const assistant = assistantIn(chat);
  const since = "team" in person ? talkWith(person, assistant === undefined ? undefined : assistantOf(person, assistant)).since : undefined;
  const begun = since && listChats(person.id).find(({ id }) => id === chat)?.createdAt;
  if (begun && Date.parse(begun) < since.getTime()) {
    throw new Refused(409, "Start a new chat because this chat's attached memory could not be verified.");
  }
  const refused = refusal(session, message);
  if (refused) return refused;
  // One turn at a time, so the answer before this one is saved in front of it.
  while (live.has(session)) await live.get(session)!.saved;
  const answer = new LiveAnswer(message.id);
  const { promise: saved, resolve } = Promise.withResolvers<void>();
  const running: Running = { answer, saved };
  live.set(session, running);
  const over = (error?: unknown) => {
    live.delete(session);
    answer.end(error);
    resolve();
  };
  try {
    saveMessage(session, message);
    const upstream = await ask(`/sessions/${session}/messages`, { method: "POST", headers: { accept: "text/event-stream" }, body: JSON.stringify({ messages: readUpTo(session, message.id) }) });
    if (running.stopped && !upstream.ok) {
      // It was stopped before its first word.
      over();
      return createUIMessageStreamResponse({ stream: answer.read() });
    }
    if (!upstream.ok || !upstream.body) throw new Refused(502, "The assistant could not answer.");
    // As on LittleDB, an answer goes on when the page that asked for it is closed. Only Stop ends it.
    void pass(session, upstream.body, answer).then(() => over(), over);
  } catch (error) {
    over(error);
    throw error;
  }
  return createUIMessageStreamResponse({ stream: answer.read() });
}

/** Ends what is being written in the conversations whose name starts like this, so that nothing is saved in them after they are deleted. */
export async function stopHere(start: string) {
  await Promise.all([...live].filter(([session]) => session.startsWith(start)).map(async ([session, { saved }]) => {
    await stop(session);
    await saved;
  }));
}

async function stop(session: string) {
  const running = live.get(session);
  if (!running) return;
  running.stopped = true;
  while (live.get(session) === running) {
    const { stopped } = await (await ask(`/sessions/${session}/stop`, { method: "POST", body: "{}" })).json() as { stopped?: boolean };
    if (stopped) return;
    // The assistant has not begun with it yet.
    await pause(50);
  }
}

/** Gives an answer to everyone who reads it, and saves it. It ends once it is saved, so what the page asks next already has it. */
async function pass(session: string, upstream: ReadableStream<Uint8Array>, answer: LiveAnswer) {
  const id = randomUUID();
  const [forReaders, forUs] = parseJsonEventStream({ stream: upstream, schema: uiMessageChunkSchema }).pipeThrough(new TransformStream({
    transform(chunk, controller: TransformStreamDefaultController<UIMessageChunk>) {
      if (!chunk.success) throw chunk.error;
      controller.enqueue(chunk.value.type === "start" ? { ...chunk.value, messageId: id } : chunk.value);
    },
  })).tee();
  const saved = save(session, forUs);
  try {
    for await (const chunk of forReaders) answer.add(chunk);
  } finally {
    await saved;
  }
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
