import { z } from "zod";
import { groupForm, timeZone } from "../../../../lib/fields.ts";
import { decide, stopAnswer, undo } from "../../../../lib/group-answers.ts";
import { markRead, messagesOf, say } from "../../../../lib/group-messages.ts";
import { changeGroup, deleteGroup, groupOf, leaveGroup } from "../../../../lib/groups.ts";
import { read, signedIn } from "../../../../lib/guard.ts";

type Params = { id: string };

/** The last messages, or with `?before=80` the ones before that. */
export const GET = signedIn<Params>(async (request, person, { id }) =>
  Response.json(messagesOf(person, id, Number(new URL(request.url).searchParams.get("before")) || undefined)));

const something = z.union([
  /** A message. `text` can tag an assistant. */
  z.object({ text: z.string().trim().min(1, "Write something first.").max(50_000, "This message is too long."), replyTo: z.int().optional(), timeZone: timeZone.optional() }),
  z.object({ read: z.int() }),
  z.object({ stop: z.int() }),
  z.object({ undo: z.int() }),
  /** Allows what an assistant wants to write, or doesn't. */
  z.object({ message: z.int(), call: z.string(), allow: z.boolean() }),
]);

/** What a person does in a group. */
export const POST = signedIn<Params>(async (request, person, { id }) => {
  const what = await read(request, something);
  if ("text" in what) return Response.json({ message: say(person, id, what) });
  groupOf(person, id);
  if ("read" in what) markRead(person, id, what.read);
  else if ("stop" in what) stopAnswer(person, id, what.stop);
  else if ("undo" in what) await undo(person, id, what.undo);
  else await decide(person, id, what.message, what.call, what.allow);
  return Response.json({});
});

export const PATCH = signedIn<Params>(async (request, person, { id }) => {
  changeGroup(person, id, await read(request, groupForm));
  return Response.json({});
});

/** Deletes it for everyone, or only takes this person out of it. */
export const DELETE = signedIn<Params>(async (request, person, { id }) => {
  const { leave } = await read(request, z.object({ leave: z.boolean() }));
  await (leave ? leaveGroup : deleteGroup)(person, id);
  return Response.json({});
});
