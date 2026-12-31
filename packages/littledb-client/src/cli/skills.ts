import { constants } from "node:fs";
import { lstat, open, opendir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { privateSourceName } from "../agents/source.js";
import { CliError, safeMessage, savedOrgApiConnection } from "./auth.js";
import { commandHint } from "./messages.js";
import { cliFetch } from "./network.js";

const skillUploadUsage = [
  "skills upload preview <file.md|directory|-> [--into <skill-id>]",
  "skills upload confirm <preview-id> <candidate-id> [--into <skill-id>] [--name <name>] [--description <text>]",
];

export const skillUsage = [
  "skills list",
  "skills show <skill> [--version <n>]",
  "skills archive <skill> [--yes]",
  ...skillUploadUsage,
];

const libraryPath = "/v1/org/skills";
const importPath = libraryPath + "/import";
const skillId = /^skl_[0-9a-hjkmnp-tv-z]{26}$/;
const skillName = /^[a-z0-9-]{1,64}$/;
const skillSummary = z.looseObject({
  id: z.string().regex(skillId),
  name: z.string().regex(skillName),
  latestVersion: z.int().positive(),
  archivedAt: z.number().nullable(),
  agentCount: z.int().nonnegative(),
});
const detailsResponse = z.object({ skill: skillSummary, agents: z.array(z.unknown()) });
const listResponse = z.object({ skills: z.array(skillSummary), nextCursor: z.string().nullable() });
const filesResponse = z.object({
  version: z.looseObject({ number: z.int().positive() }),
  files: z.array(z.object({ path: z.string(), text: z.string() })),
});
// Mirror LittleDB's upload limits to bound local reads. The server validates every request.
const maxFiles = 64;
const maxFileBytes = 64 * 1024;
const maxBytes = 512 * 1024;
const controls = /[\u007f-\u009f\p{Cf}\u2028\u2029]/gu;

type UploadFile = { path: string; text: string };
type UploadArgs =
  | { action: "help"; text: string }
  | { action: "preview"; input: string; into: string | undefined }
  | { action: "confirm"; selection: { previewId: string; skill: string; into?: string | undefined; name?: string | undefined; description?: string | undefined } };

async function readText(input: AsyncIterable<Buffer | string>) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of input) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += data.length;
    if (bytes > maxFileBytes) throw new CliError("A skill file can be at most 64 KiB.");
    chunks.push(data);
  }
  try {
    return { bytes, text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, bytes)) };
  } catch {
    throw new CliError("Skill files must be UTF-8 text.");
  }
}

async function readFileText(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new CliError("Choose a regular Markdown file or skill directory.");
    return await readText(file.createReadStream({ autoClose: false, end: maxFileBytes }));
  } finally {
    await file.close();
  }
}

/** Reuse the upload bounds and private-file exclusions without accepting stdin or a single file as a folder. */
export async function skillFolder(input: string) {
  return Object.fromEntries((await uploadFiles(input, true)).map(({ path, text }) => [path, text]));
}

export async function ruleFile(input: string) {
  const path = resolve(input);
  try {
    if (privateSourceName(basename(path)) || !(await lstat(path)).isFile()) throw new CliError("Choose a regular rule file.");
    return (await readFileText(path)).text;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not read the rule file.");
  }
}

async function uploadFiles(input: string, folderOnly = false): Promise<UploadFile[]> {
  if (folderOnly && (!input || input === "-" || privateSourceName(basename(resolve(input))))) {
    throw new CliError("Choose a skill directory.");
  }
  if (input === "-") {
    if (process.stdin.isTTY) throw new CliError("Pipe Markdown to the command when using -.");
    return [{ path: "SKILL.md", text: (await readText(process.stdin)).text }];
  }
  const root = resolve(input);
  const files: UploadFile[] = [];
  let total = 0;

  async function add(path: string, relative: string) {
    if (files.length === maxFiles) throw new CliError("An upload can have at most 64 files.");
    const { bytes, text } = await readFileText(path);
    total += bytes;
    if (total > maxBytes) throw new CliError("An upload can be at most 512 KiB.");
    files.push({ path: relative, text });
  }

  async function walk(directory: string, prefix = "") {
    for await (const entry of await opendir(directory)) {
      if (privateSourceName(entry.name)) continue;
      const path = join(directory, entry.name);
      const relative = prefix + entry.name;
      if (relative.length > 1152) throw new CliError("Upload paths must be safe relative file paths.");
      if (entry.isDirectory()) await walk(path, relative + "/");
      else if (entry.isFile()) await add(path, relative);
    }
  }

  try {
    const info = await lstat(root);
    if (info.isDirectory()) {
      if (folderOnly && !(await lstat(join(root, "SKILL.md")).catch(() => undefined))?.isFile()) {
        throw new CliError("Choose a skill directory with a regular SKILL.md file.");
      }
      await walk(root);
    } else if (!folderOnly && info.isFile() && /\.md$/i.test(basename(root)) && !privateSourceName(basename(root))) await add(root, basename(root));
    else throw new CliError("Choose a regular Markdown file or skill directory.");
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not read the skill upload files.");
  }
  if (!files.length) throw new CliError("The skill directory is empty.");
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

function parseUploadArgs(argv: string[]): UploadArgs {
  const usage = () => skillUploadUsage.map(line => commandHint(line)).join("\n");
  const [upload, ...args] = argv;
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        into: { type: "string", multiple: true },
        name: { type: "string", multiple: true },
        description: { type: "string", multiple: true },
        help: { type: "boolean" },
        verbose: { type: "boolean" },
      },
    });
  } catch {
    throw new CliError(usage());
  }
  if (upload === "--help" || parsed.values.help) return { action: "help", text: usage() };

  const { values, positionals } = parsed;
  const [action, first, second] = positionals;
  if (upload !== "upload" || !first || [values.into, values.name, values.description].some(value => (value?.length ?? 0) > 1)) {
    throw new CliError(usage());
  }
  const into = values.into?.[0];
  const name = values.name?.[0];
  const description = values.description?.[0];
  if (action === "preview" && positionals.length === 2 && name === undefined && description === undefined) {
    return { action, input: first, into };
  }
  if (action === "confirm" && positionals.length === 3 && second) {
    return { action, selection: { previewId: first, skill: second, into, name, description } };
  }
  throw new CliError(usage());
}

type OrgConnection = Awaited<ReturnType<typeof savedOrgApiConnection>>;

async function skillRequest(
  { url, key, organization }: OrgConnection,
  path: string,
  method: "GET" | "POST",
  body?: unknown,
  invalidResponse = "LittleDB returned an invalid skill response.",
): Promise<unknown> {
  const response = await cliFetch(url + path, {
    method,
    redirect: "manual",
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      authorization: `Bearer ${key}`,
      ...(organization ? { "x-littledb-org": organization } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    throw new CliError(`LittleDB returned HTTP ${response.status}. Redirects are disabled.`);
  }
  if (!response.ok) {
    const error = (await response.json().catch(() => null))?.error?.message;
    const detail = typeof error === "string" ? safeMessage(error, [key]).replace(controls, " ").replace(/[\n\t]/g, " ").slice(0, 1000) : "";
    throw new CliError(`LittleDB returned HTTP ${response.status}.${detail ? " " + detail : ""}`);
  }
  return await response.json().catch(() => {
    throw new CliError(invalidResponse);
  });
}

function render(result: unknown) {
  return terminalJson(JSON.stringify(result, null, 2));
}

export function terminalJson(json: string) {
  // Keep terminal controls and directional overrides inert while preserving valid JSON.
  return json.replace(controls,
    character => character.split("").map(unit => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")).join(""));
}

async function runSkillUpload(argv: string[], write: (line: string) => void) {
  const args = parseUploadArgs(argv);
  if (args.action === "help") return write(args.text);
  const connection = await savedOrgApiConnection();
  const path = args.action === "confirm" ? importPath : importPath + "/preview";
  const body = args.action === "confirm" ? args.selection : { upload: { files: await uploadFiles(args.input), into: args.into } };
  write(render(await skillRequest(connection, path, "POST", body, "LittleDB returned an invalid upload response.")));
}

function parseLibraryArgs(argv: string[]) {
  const usage = skillUsage.map(line => commandHint(line)).join("\n");
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        version: { type: "string", multiple: true },
        yes: { type: "boolean" },
        help: { type: "boolean" },
        verbose: { type: "boolean" },
      },
    });
  } catch {
    throw new CliError(usage);
  }
  const { positionals, values } = parsed;
  if (values.help || argv.length === 0) return { action: "help", usage } as const;
  const [action, skill] = positionals;
  if (action === "list" && positionals.length === 1 && values.version === undefined && !values.yes) {
    return { action } as const;
  }
  if (positionals.length === 2 && skill && (skillId.test(skill) || skillName.test(skill))) {
    if (action === "archive" && values.version === undefined) return { action, skill, yes: values.yes } as const;
    if (action === "show" && !values.yes) {
      if (values.version === undefined) return { action, skill, version: undefined } as const;
      const [rawVersion] = values.version;
      const version = Number(rawVersion);
      if (values.version.length === 1 && rawVersion && /^[1-9][0-9]*$/.test(rawVersion) && Number.isSafeInteger(version)) {
        return { action, skill, version } as const;
      }
      throw new CliError("Choose a positive integer with --version.");
    }
  }
  throw new CliError(usage);
}

async function readSkillResponse<T extends z.ZodType>(connection: OrgConnection, path: string, schema: T): Promise<z.infer<T>> {
  const result = schema.safeParse(await skillRequest(connection, path, "GET"));
  if (!result.success) throw new CliError("LittleDB returned an invalid skill response.");
  return result.data;
}

async function listSkills(connection: OrgConnection) {
  const skills: z.infer<typeof skillSummary>[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const path: string = cursor === null ? libraryPath : libraryPath + "?" + new URLSearchParams({ cursor });
    const page = await readSkillResponse(connection, path, listResponse);
    skills.push(...page.skills);
    cursor = page.nextCursor;
    if (cursor !== null) {
      if (seen.has(cursor)) throw new CliError("LittleDB returned a repeated skill list cursor.");
      seen.add(cursor);
    }
  } while (cursor !== null);
  return { skills };
}

export async function runSkills(argv: string[], write: (line: string) => void) {
  if (argv[0] === "upload") return runSkillUpload(argv, write);
  const args = parseLibraryArgs(argv);
  if (args.action === "help") return write(args.usage);
  const connection = await savedOrgApiConnection();
  if (args.action === "list") return write(render(await listSkills(connection)));

  const path = libraryPath + "/" + args.skill;
  if (args.action === "archive" && args.yes) {
    return write(render(await skillRequest(connection, path + "/archive", "POST")));
  }
  const { skill, agents } = await readSkillResponse(connection, path, detailsResponse);
  if (args.action === "archive") {
    const count = skill.agentCount;
    const pins = count === 1 ? "1 agent keeps its pinned version." : `${count} agents keep their pinned versions.`;
    const message = skill.archivedAt === null ? "Pass --yes to archive this skill." : "This skill is already archived.";
    return write(render({ skill, message: `${message} ${pins}` }));
  }
  const version = args.version ?? skill.latestVersion;
  const selected = await readSkillResponse(connection, `${libraryPath}/${skill.id}/versions/${version}/files`, filesResponse);
  write(render({ skill, agents, ...selected }));
}
