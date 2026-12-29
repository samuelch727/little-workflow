import { turnCallbackRoute, type TurnCallback } from "@little-stack/littledb/agents/server";
import { eq } from "drizzle-orm";
import { assistantIn } from "../../../agents/assistant/shared.ts";
import { assistantsOf } from "../../../lib/assistants.ts";
import { assistant } from "../../../lib/brand.ts";
import { db } from "../../../lib/db.ts";
import { connection } from "../../../lib/littledb.ts";
import { sendMail } from "../../../lib/mail.ts";
import { activePerson } from "../../../lib/people.ts";
import { chatPage } from "../../../lib/places.ts";
import { mailedTurn } from "../../../lib/schema.ts";

/**
 * Emails a person what the assistant wrote to them after a reminder or a watch. LittleDB calls this route,
 * and only once you give it the address. The README has the command.
 */
export async function POST(request: Request) {
  const site = process.env.BETTER_AUTH_URL ?? request.url;
  return turnCallbackRoute(connection()?.secret ?? [], turn => tell(turn, site))(request);
}

async function tell({ id: turn, user, chatId, status, reply }: TurnCallback, site: string) {
  const person = user && activePerson(user);
  if (!person || status !== "completed" || !reply.trim()) return;
  const id = assistantIn(chatId);
  const name = id === undefined ? assistant : assistantsOf(person).find(each => each.id === id)?.name;
  if (!name) return; // They don't have this assistant any more.
  // LittleDB calls again when it got no answer in time, with the same id.
  const { changes } = db().insert(mailedTurn).values({ id: turn }).onConflictDoNothing().run();
  if (!changes) return;
  try {
    await sendMail({ to: person.email, subject: `${name} wrote to you`, text: `${reply.trim()}\n\n${new URL(chatPage(chatId), site).href}` });
  } catch (error) {
    db().delete(mailedTurn).where(eq(mailedTurn.id, turn)).run();
    throw error;
  }
}
