import { randomUUID } from "node:crypto";
import { open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";
import { apiUrl, requestApi } from "./api.js";
import { CliError, origin, safeMessage } from "./auth.js";
import { git } from "./git.js";
import { commandHint } from "./messages.js";

type Connection = { url: string; key: string; project: string };

/** An app sends its runs and gets the live version. Neither scope reads a chat. */
const appScopes = ["ingest", "resolve"];
const label = z.string().transform(value => safeMessage(value.replace(/[\p{Cc}\p{Cf}]+/gu, " ").trim()));
const id = z.string().regex(/^key_[a-zA-Z0-9]+$/);
const prefix = z.string().regex(/^ldb_[A-Za-z0-9_-]{1,12}$/);
const created = z.object({ id, key: z.string().regex(/^ldb_[A-Za-z0-9_-]{20,}$/), prefix });
const timestamp = z.iso.datetime();
const listed = z.object({ keys: z.array(z.object({
  id, name: label, prefix, scopes: z.array(z.string().regex(/^[a-z:_-]{1,40}$/)),
  createdAt: timestamp, lastUsedAt: timestamp.nullable(), revokedAt: timestamp.nullable(),
})) });

export async function listProjectKeys(connection: Connection) {
  const raw = await requestApi(connection, "GET", apiUrl(connection.url, "/v1/keys"), undefined, { usingSavedLogin: true });
  const parsed = listed.safeParse(raw && JSON.parse(raw));
  if (!parsed.success) throw new CliError("LittleDB returned an invalid response.");
  return parsed.data;
}

export async function createProjectKey(connection: Connection, name: string, envFile: string | undefined) {
  const file = envFile === undefined ? undefined : await openEnvFile(envFile, connection.url);
  try {
    const raw = await requestApi(connection, "POST", apiUrl(connection.url, "/v1/keys"),
      JSON.stringify({ name, scopes: appScopes }), { usingSavedLogin: true });
    const parsed = created.safeParse(raw && JSON.parse(raw));
    if (!parsed.success) {
      throw new CliError(`Could not confirm the new key. Look at ${commandHint(`keys list --project ${connection.project}`)} before you try again.`);
    }
    const { key, ...shown } = parsed.data;
    const result = { ...shown, name, scopes: appScopes, project: connection.project, url: connection.url };
    if (!file) return { ...result, key };
    await file.save(key).catch(() => {
      throw new CliError(`LittleDB made the key ${shown.id}, but ${envFile} could not be written. Revoke that key in LittleDB, then try again.`);
    });
    return { ...result, file: envFile };
  } finally {
    await file?.close();
  }
}

/** Checked and opened before the key exists, so a key is never made that has nowhere to go. */
export async function openEnvFile(path: string, url: string) {
  const target = await realpath(path).catch(() => resolve(path));
  const info = await stat(target).catch(() => undefined);
  if (info && !info.isFile()) throw new CliError(`${path} is not a file.`);
  const unreadable = () => new CliError(`Could not read ${path}.`);
  const text = info ? await readFile(target, "utf8").catch(() => { throw unreadable(); }) : "";
  const now = parseEnv(text);
  if (now.LITTLEDB_API_KEY) throw new CliError(`${path} already has a LITTLEDB_API_KEY. Remove that line first, or name another file. No key was made.`);
  if (now.LITTLEDB_URL && !sameOrigin(now.LITTLEDB_URL, url)) {
    throw new CliError(`LITTLEDB_URL in ${path} is not ${url}, where you are signed in. Change that line first, or name another file. No key was made.`);
  }

  const temporary = resolve(dirname(target), `.${basename(target)}.${randomUUID()}`);
  const handle = await open(temporary, "wx", 0o600).catch(() => {
    throw new CliError(`Could not write in the folder of ${path}. No key was made.`);
  });
  return {
    async save(key: string) {
      await handle.writeFile(withValues(text, { ...(now.LITTLEDB_URL ? {} : { LITTLEDB_URL: url }), LITTLEDB_API_KEY: key }));
      await handle.sync();
      await rename(temporary, target);
    },
    async close() {
      await handle.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
    },
  };
}

function sameOrigin(value: string, url: string): boolean {
  try { return origin(value) === origin(url); } catch { return false; }
}

/** Fill a line that has the name and no value, or add one. Every other line stays as it is. */
function withValues(text: string, values: Record<string, string>): string {
  const end = text.includes("\r\n") ? "\r\n" : "\n";
  for (const [name, value] of Object.entries(values)) {
    const blank = new RegExp(`^([ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=)[^\\r\\n]*`, "mu");
    if (blank.test(text)) text = text.replace(blank, (_line, start: string) => start + value);
    else text += `${text && !text.endsWith("\n") ? end : ""}${name}=${value}${end}`;
  }
  return text;
}

/** What to say when the next commit could carry the key. */
export function gitWarning(path: string): string | undefined {
  const folder = dirname(resolve(path)), file = basename(path);
  if (git(folder, ["rev-parse", "--is-inside-work-tree"]) !== "true") return;
  if (git(folder, ["ls-files", "--error-unmatch", "--", file]) !== undefined) {
    return `Git tracks ${path}, so the next commit would hold the key. Run git rm --cached ${path} and add it to .gitignore.`;
  }
  if (git(folder, ["check-ignore", "--quiet", "--", file]) === undefined) {
    return `Git does not ignore ${path}. Add it to .gitignore before you commit.`;
  }
}
