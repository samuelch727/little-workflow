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
/** The assistant's program takes 10 MB at a time, and a file grows by a third on its way there. */
const together = 7 * mega, each = 5 * mega;

/** What the page asks before its first file. It makes larger pictures smaller by itself. */
export const fileLimits = () => Response.json({
  ...Object.fromEntries(["image", "pdf", "word", "sheet", "deck", "text"].map(kind => [kind, { maxBytes: each }])), maxMessageBytes: together, imageEdge: 2000,
});

const tooLarge = (maxBytes: number) => Response.json({ code: "attachment_too_large", maxBytes, maxMessageBytes: together }, { status: 413 });

/** Keeps a file of a conversation. Its name in the message is the hash of what is in it. */
export async function takeFile(request: Request, session: string) {
  const filename = new URL(request.url).searchParams.get("name") ?? undefined;
  const mediaType = mediaTypeOf({ mediaType: request.headers.get("content-type") ?? "", filename });
  if (!mediaType) return Response.json({ code: "unsupported_attachment_type" }, { status: 415 });
  if (Number(request.headers.get("content-length")) > each) return tooLarge(each);
  const data = Buffer.from(await request.arrayBuffer());
  if (data.length > each) return tooLarge(each);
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
  if (files.reduce((sum, file) => sum + file!.data.length, 0) > together) return tooLarge(together);
}

/**
 * A conversation as the assistant reads it, up to the message that it answers now. There is only room for some of the
 * files, so it gets the newest ones. What an answer began and didn't finish is left out, because a model doesn't take a
 * call without its result.
 */
export function readUpTo(session: string, answers: string): UIMessage[] {
  let room = together;
  const read = (message: UIMessage): UIMessage["parts"] => message.parts.flatMap((part): UIMessage["parts"] => {
    if (part.type === "text" && message.role === "user" && isTask(message)) return [{ type: "text", text: taskPrompt(part.text) }];
    if (part.type !== "file") return isToolUIPart(part) && !part.state.startsWith("output") ? [] : [part];
    const name = `File ${JSON.stringify(part.filename ?? "without a name")}`;
    const file = fileOf(session, part);
    if (!file || file.data.length > room) return [{ type: "text", text: `${name}: it was given to you earlier, and is not here any more.` }];
    room -= file.data.length;
    const { mediaType, data } = file;
    if (mediaType.startsWith("text/")) return [{ type: "text", text: `${name}:\n\n${data.toString()}` }];
    if (!isPicture(file) && mediaType !== "application/pdf") return [{ type: "text", text: `${name}: you can't read this kind of file on this computer.` }];
    return [{ type: "text", text: `${name}:` }, { type: "file", mediaType, filename: part.filename, url: `data:${mediaType};base64,${data.toString("base64")}` }];
  });
  const messages = messagesIn(session);
  // The newest first, so they get the room.
  return messages.slice(0, messages.findIndex(({ id }) => id === answers) + 1).reverse().map(message => ({ ...message, parts: read(message) }))
    .filter(({ parts }) => parts.some(({ type }) => type !== "step-start")).reverse();
}
