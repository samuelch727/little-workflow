import type { Owner } from "./memory-access.ts";

/** One thing the assistant remembers. `line` says it all in one line. */
export type Note = {
  id: string; line: string; text: string; changedAt: string;
  /** Whose chat a shared note came from. */
  by?: string;
  /** LittleDB's own check changed it, and `why` is its reason. */
  corrected?: boolean; why?: string;
  /** It is part of the project's files, so it cannot be taken out here. */
  fixed?: boolean;
};

/** Where the assistant's notes are kept. */
export type Notebook = {
  notes(owner: Owner): Promise<Note[]>;
  remove(owner: Owner, id: string): Promise<void>;
  /** Every team that has notes. */
  teams(): Promise<string[]>;
};

/** Reads a note's file. It begins with one line that says it all, between quotes or folded over several lines. */
export function noteFrom(content: string, name: string) {
  const [, about = "", body = content] = /^---\r?\n(.*?)\r?\n---(?:\r?\n|$)(.*)$/su.exec(content) ?? [];
  const text = body.trim();
  return { line: description(about) || text.split("\n")[0]!.replace(/^#+ /u, "") || name, text };
}

function description(about: string) {
  const value = /^description:[ \t]*(.*(?:\r?\n[ \t]+.*)*)/mu.exec(about)?.[1]!.replace(/^[>|][+-]?\s/u, "").replace(/\s+/gu, " ").trim() ?? "";
  if (value.startsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  try {
    return value.startsWith("\"") ? String(JSON.parse(value)) : value;
  } catch {
    return value;
  }
}
