import { z } from "zod";
import { isAssistantNotes } from "./assistants.ts";
import { passwordLength } from "./auth.ts";
import { roles } from "./roles.ts";

/** What people type into the account forms, checked in one place. */
export const name = z.string().trim().min(1, "Write a name.").max(200, "This name is too long.");
export const email = z.string().trim().toLowerCase().pipe(z.email("This is not an email address."));
export const password = z.string().min(passwordLength, `A password has at least ${passwordLength} characters.`).max(128, "This password is too long.");
export const role = z.enum(roles, "Choose a role.");
/** LittleDB uses the team as a memory key, and a key cannot hold a slash. */
export const team = z.string().trim().min(1, "Write a team.").max(200, "This team name is too long.").regex(/^[^/\p{Cc}]*$/u, "A team name cannot have a slash in it.")
  .refine(name => !isAssistantNotes(name), "Choose another name for this team.");
/** The only people who can update a shared memory. Null when everyone who reads it can. */
export const writers = z.array(z.string()).nullable();
/** A shared assistant. Everyone who has it reads its name and what it does, and so does the assistant itself. */
export const assistantForm = z.object({
  name: z.string().trim().min(1, "Give it a name.").max(40, "This name is too long.").regex(/^\P{Cc}*$/u, "A name is one line."),
  does: z.string().trim().max(500, "Say what it helps with in fewer words."),
  stone: z.int().min(1).max(4),
  people: z.array(z.string()), team: z.boolean(), writers,
});
/** A group chat. Who made it is always in it. */
export const groupForm = z.object({
  name: z.string().trim().min(1, "Give it a name.").max(60, "This name is too long.").regex(/^\P{Cc}*$/u, "A name is one line."),
  people: z.array(z.string()), assistants: z.array(z.string()),
});
/** A name such as Europe/Paris. The assistant reads it, so nothing else gets through. */
export const timeZone = z.string().refine(name => {
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: name }));
  } catch {
    return false;
  }
}, "That is not a time zone.");
