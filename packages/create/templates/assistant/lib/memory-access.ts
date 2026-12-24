import { notesOf, type Person } from "./people.ts";

/** Whose notes they are: one person's own, a team's, or the whole company's. */
export type Owner = { kind: "person" | "team"; id: string } | { kind: "company" };

/**
 * Who may see which notes on the Memory page, and take one out. LittleDB opens all of them to this app,
 * so this function is what keeps them apart. Change it to give people other rights.
 */
export function access(person: Person, owner: Owner): "none" | "read" | "forget" {
  // Nobody else sees a person's own notes, an admin included.
  if (owner.kind === "person") return owner.id === person.id ? "forget" : "none";
  if (person.role === "admin") return "forget";
  if (owner.kind === "team") return owner.id === notesOf(person.team) ? "forget" : "none";
  return "read";
}
