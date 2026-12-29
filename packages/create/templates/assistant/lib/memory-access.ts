import { assistantsOf, isAssistantNotes } from "./assistants.ts";
import { teamMemory } from "./memory-writers.ts";
import { notesOf, type Person } from "./people.ts";

/** Whose notes they are: one person's own, a team's, a shared assistant's, or the whole company's. */
export type Owner = { kind: "person" | "team" | "assistant"; id: string } | { kind: "company" };

/**
 * Who may see which notes on the Memory page, and take one out. LittleDB opens all of them to this app,
 * so this function is what keeps them apart. Change it to give people other rights.
 */
export function access(person: Person, owner: Owner): "none" | "read" | "forget" {
  // Nobody else sees a person's own notes, an admin included.
  if (owner.kind === "person") return owner.id === person.id ? "forget" : "none";
  // Only the people who have an assistant see what it knows. Who can update its memory can also take something out.
  if (owner.kind === "assistant") {
    const assistant = assistantsOf(person).find(({ id }) => id === owner.id);
    return !assistant ? "none" : assistant.may.update ? "forget" : "read";
  }
  if (owner.kind === "team" && isAssistantNotes(owner.id)) return "none";
  if (person.role === "admin") return "forget";
  if (owner.kind === "team") return owner.id !== notesOf(person.team) ? "none" : teamMemory(person, owner.id).may ? "forget" : "read";
  return "read";
}
