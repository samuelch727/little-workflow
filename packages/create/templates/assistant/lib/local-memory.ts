import { readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { assistantFolder, listFolder } from "./local.ts";
import type { Owner } from "./memory-access.ts";
import { noteFrom, type Notebook } from "./notes.ts";

const teamFolder = "team-";

/**
 * The assistant's notes on this computer: the folders that `agents/assistant/local.ts` gives it.
 * `turbopackIgnore` keeps the build from packing the whole project because of these paths.
 */
export const localMemory: Notebook = {
  async notes(owner) {
    const folder = folderOf(owner);
    return listFolder(folder, true).filter(file => file.endsWith(".md")).map(file => {
      const path = `${folder}/${file}`;
      return {
        id: file,
        ...noteFrom(readFileSync(/* turbopackIgnore: true */ path, "utf8"), file),
        changedAt: statSync(/* turbopackIgnore: true */ path).mtime.toISOString(),
        // These files are part of the project, so only a developer changes them.
        ...owner.kind === "company" && { fixed: true },
      };
    });
  },
  async remove(owner, id) {
    rmSync(/* turbopackIgnore: true */ `${folderOf(owner)}/${id}`, { force: true });
  },
  async teams() {
    return listFolder(assistantFolder).filter(name => name.startsWith(teamFolder)).map(name => decodeURIComponent(name.slice(teamFolder.length)));
  },
};

function folderOf(owner: Owner) {
  if (owner.kind === "company") return join("world", "company");
  return join(assistantFolder, owner.kind === "team" ? `${teamFolder}${encodeURIComponent(owner.id)}` : `person-${owner.id}`, "memory");
}
