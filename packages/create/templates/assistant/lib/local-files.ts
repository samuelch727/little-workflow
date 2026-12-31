import { createHash } from "node:crypto";
import { isToolUIPart, type FileUIPart, type UIMessage } from "ai";
import { and, eq } from "drizzle-orm";
import { isTask, taskPrompt } from "../agents/assistant/helper-chat.ts";
import { db } from "./db.ts";
import { filesOf, isPicture, mediaTypeOf } from "./files.ts";
import { messagesIn } from "./local.ts";
import { Refused } from "./refused.ts";
import { localFile } from "./schema.ts";

// The files that people give the assistant while it runs on this computer. LittleDB keeps them for a deployed one.

const mega = 1_000_000;
/** What a model takes of pictures and PDFs: one picture, and all of them together. A file grows by a third on its way there. */
const picture = 5 * mega, seen = 20 * mega;
/** Any other file, and all of those together. The assistant's program takes 150 MB at a time. */
const opened = 80 * mega;
/** A longer text is no reading matter. The assistant searches it with a command. */
const longText = 100_000;

type Kept = { mediaType: string; data: Buffer };
/** Whether the model gets the file itself. The assistant opens any other one in its shell. */
const isSeen = (file: Kept) => isPicture(file) || file.mediaType === "application/pdf" || file.mediaType.startsWith("text/") && file.data.length <= longText;
const mostOf = (mediaType: string) => isPicture({ mediaType }) ? picture : mediaType === "application/pdf" ? seen : opened;

/** What the page asks before its first file. It makes larger pictures smaller by itself. */
export const fileLimits = () => Response.json({
  image: { maxBytes: picture }, pdf: { maxBytes: seen },
  ...Object.fromEntries(["word", "sheet", "deck", "text", "other"].map(kind => [kind, { maxBytes: opened }])), maxMessageBytes: seen, imageEdge: 2000,
});

const tooLarge = (maxBytes: number, maxMessageBytes?: number) => Response.json({ code: "attachment_too_large", maxBytes, maxMessageBytes }, { status: 413 });

/** Keeps a file of a conversation. Its name in the message is the hash of what is in it. */
export async function takeFile(request: Request, session: string) {
  const filename = new URL(request.url).searchParams.get("name") ?? undefined;
  const mediaType = mediaTypeOf({ mediaType: request.headers.get("content-type") ?? "", filename });
  const most = mostOf(mediaType);
  if (Number(request.headers.get("content-length")) > most) return tooLarge(most);
  const data = Buffer.from(await request.arrayBuffer());
  if (data.length > most) return tooLarge(most);
  const hash = createHash("sha256").update(data).digest("hex");
  db().insert(localFile).values({ session, hash, mediaType, data }).onConflictDoUpdate({ target: [localFile.session, localFile.hash], set: { mediaType } }).run();
  return Response.json({ url: `${scheme}${hash}`, mediaType, bytes: data.length, filename }, { status: 201 });
}

const scheme = "littledb-file:";
const find = (session: string, hash: string) => db().select().from(localFile).where(and(eq(localFile.session, session), eq(localFile.hash, hash))).get();
const fileOf = (session: string, { url }: FileUIPart) => find(session, url.slice(scheme.length));

export function giveFile(session: string, hash: string) {
  const file = find(session, hash);
  if (!file) throw new Refused(404, "There is no such file.");
  return new Response(new Uint8Array(file.data), { headers: { "content-type": file.mediaType, "content-disposition": "attachment", "x-content-type-options": "nosniff" } });
}

/** Why a message can't be sent with its files, if so. */
export function refusal(session: string, message: UIMessage) {
  const files = filesOf(message).map(part => fileOf(session, part));
  if (files.includes(undefined)) return Response.json({ code: "invalid_attachment" }, { status: 400 });
  for (const [most, group] of [[seen, files.filter(file => isSeen(file!))], [opened, files.filter(file => !isSeen(file!))]] as const) {
    if (group.reduce((sum, file) => sum + file!.data.length, 0) > most) return tooLarge(most, most);
  }
}

/** LittleDB says the same to a deployed assistant, or it would still answer that message, together with the next one. */
const stoppedNote = "[The user stopped your answer to this message. Leave it, unless they come back to it.]";

/**
 * A conversation as the assistant reads it, up to the message that it answers now. There is only room for some of the
 * files, so it gets the newest ones. What an answer began and didn't finish is left out, because a model doesn't take a
 * call without its result.
 */
export function readUpTo(session: string, answers: string): UIMessage[] {
  const room = { seen, opened };
  const read = (message: UIMessage): UIMessage["parts"] => message.parts.flatMap((part): UIMessage["parts"] => {
    if (part.type === "text" && message.role === "user" && isTask(message)) return [{ type: "text", text: taskPrompt(part.text) }];
    if (part.type !== "file") return isToolUIPart(part) && !part.state.startsWith("output") ? [] : [part];
    const name = `File ${JSON.stringify(part.filename ?? "without a name")}`;
    const file = fileOf(session, part);
    const kind = file && isSeen(file) ? "seen" : "opened";
    if (!file || file.data.length > room[kind]) return [{ type: "text", text: `${name}: it was given to you earlier, and is not here any more.` }];
    room[kind] -= file.data.length;
    const { data } = file;
    if (kind === "seen" && file.mediaType.startsWith("text/")) return [{ type: "text", text: `${name}:\n\n${data.toString()}` }];
    // Little Harness puts a file of a type that no model reads among the assistant's own files, and says where.
    const mediaType = kind === "opened" && file.mediaType.startsWith("text/") ? "application/octet-stream" : file.mediaType;
    const whole = { type: "file" as const, mediaType, filename: part.filename, url: `data:${mediaType};base64,${data.toString("base64")}` };
    return kind === "seen" ? [{ type: "text", text: `${name}:` }, whole] : [whole];
  });
  const messages = messagesIn(session);
  const stopped = ({ metadata }: UIMessage) => (metadata as { littledb?: { stopped?: boolean } } | undefined)?.littledb?.stopped;
  // The newest first, so they get the room.
  return messages.slice(0, messages.findIndex(({ id }) => id === answers) + 1).reverse()
    .map(message => ({ ...message, parts: [...read(message), ...stopped(message) ? [{ type: "text" as const, text: stoppedNote }] : []] }))
    .filter(({ parts }) => parts.some(({ type }) => type !== "step-start")).reverse();
}
