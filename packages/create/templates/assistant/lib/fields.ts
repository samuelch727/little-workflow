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
/** Who can open a page or a document besides its owner. */
export const shared = z.object({ everyone: z.boolean().default(false), teams: z.array(z.string()).default([]), people: z.array(z.string()).default([]) });
/** A name such as Europe/Paris. The assistant reads it, so nothing else gets through. */
export const timeZone = z.string().refine(name => {
  try {
    return Boolean(new Intl.DateTimeFormat("en", { timeZone: name }));
  } catch {
    return false;
  }
}, "That is not a time zone.");
/** Who something in the assistant's memory, or a skill, is for. `lib/memory-access.ts` says who may change it. */
export const owner = z.discriminatedUnion("kind", [z.object({ kind: z.enum(["person", "team", "assistant"]), id: z.string() }), z.object({ kind: z.literal("company") })]);
/** What people use an app for. The assistant reads it in every chat. */
const use = z.string().trim().max(2000, "Say what you use it for in fewer words.");
/** An app to connect: one of the list, or an MCP server at an address of its own. LittleDB says which addresses it takes. */
export const appForm = z.union([
  z.object({ owner, use: use.optional(), listed: z.string() }),
  z.object({
    owner, use: use.optional(), title: z.string().trim().min(1, "Give it a name.").max(200, "This name is too long.").regex(/^\P{Cc}*$/u, "A name is one line."),
    address: z.string().trim().pipe(z.url("This is not an address.")), signIn: z.enum(["none", "shared", "person"]),
  }),
]);
/** What somebody says about an app, and what the assistant can't do there. One of the two is enough. */
export const appNoteForm = z.object({ text: use, hidden: z.array(z.string().min(1).max(200)).max(200) })
  .refine(({ text, hidden }) => text || hidden.length, "Say what you use it for.");
/** How somebody wants a thing done. Without `when` it holds in every chat. */
export const skillForm = z.object({
  title: z.string().trim().min(1, "Give it a name.").max(200, "This name is too long.").regex(/^\P{Cc}*$/u, "A name is one line."),
  when: z.string().trim().min(1, "Say when.").max(800, "Say when in fewer words.").optional(),
  what: z.string().trim().min(1, "Say what it should do."),
});
