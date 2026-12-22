import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const FRAMEWORK_TEMPLATES = ["node", "next", "existing-next", "existing-node"] as const;
export type FrameworkTemplateName = (typeof FRAMEWORK_TEMPLATES)[number];
export const isFrameworkTemplate = (name: string): name is FrameworkTemplateName => FRAMEWORK_TEMPLATES.some(template => template === name);
export const VERSION_SENTINEL = "__LITTLE_STACK_VERSION__";
export const NATIVE_BUILD_PACKAGE = "better-sqlite3";
const BUNDLED_ROOT = fileURLToPath(new URL("../templates/", import.meta.url));
const KEBAB_CASE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type TemplateMetadata = {
  name: string;
  title: string;
  job: string;
  runs: "managed" | "own-server" | "workflow";
  shows: string[];
  subjects: { kind: "harness" | "workflow"; slug: string }[];
  firstRun: string[];
  verify: string;
  nativeBuild?: (typeof NATIVE_BUILD_PACKAGE)[];
  practiceCost: { usd: number; model: string; date: string } | null;
  status: "preview" | "ready";
};

export type BundledTemplate = { folder: string; metadata: TemplateMetadata };
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
const isText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
const isTextArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(isText);
const hasOnly = (value: Record<string, unknown>, allowed: readonly string[]) => Object.keys(value).every(key => allowed.includes(key));

function isDate(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value;
}

export function readTemplateMetadata(source: string, folderName: string): TemplateMetadata {
  const invalid = (detail: string): never => { throw new Error(`${folderName}/template.json: ${detail}`); };
  let value: unknown;
  try { value = JSON.parse(source); } catch { invalid("Invalid JSON."); }
  if (!isObject(value)) return invalid("Expected an object.");
  const allowed = ["name", "title", "job", "runs", "shows", "subjects", "firstRun", "verify", "nativeBuild", "practiceCost", "status"];
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) invalid(`Unknown field(s): ${unknown.join(", ")}.`);
  const { name, title, job, runs, shows, subjects, firstRun, verify, nativeBuild, practiceCost, status } = value;
  if (typeof name !== "string" || !KEBAB_CASE.test(name) || name !== folderName || isFrameworkTemplate(name)) {
    invalid("name must be kebab case, match the folder name, and differ from the framework templates.");
  }
  if (!isText(title)) invalid("title must be a nonempty string.");
  if (!isText(job)) invalid("job must be a nonempty string.");
  if (runs !== "managed" && runs !== "own-server" && runs !== "workflow") invalid("runs must be managed, own-server, or workflow.");
  if (!isTextArray(shows) || shows.length > 5) invalid("shows must be an array of up to five nonempty strings.");
  if (!Array.isArray(subjects) || !subjects.every(subject => isObject(subject) && hasOnly(subject, ["kind", "slug"]) &&
      (subject.kind === "harness" || subject.kind === "workflow") && isText(subject.slug) && subject.slug.length <= 200)) {
    invalid("subjects must be an array of { kind: harness | workflow, slug: string } objects.");
  }
  if (!isTextArray(firstRun) || firstRun.length === 0) invalid("firstRun must be a nonempty array of commands.");
  if (verify !== undefined && !isText(verify)) invalid("verify must be a nonempty command.");
  if (nativeBuild !== undefined && (!Array.isArray(nativeBuild) || nativeBuild.length > 1 ||
      !nativeBuild.every(pkg => pkg === NATIVE_BUILD_PACKAGE))) {
    invalid(`nativeBuild may name only ${NATIVE_BUILD_PACKAGE}, once.`);
  }
  if (practiceCost !== null && (!isObject(practiceCost) || !hasOnly(practiceCost, ["usd", "model", "date"]) ||
      typeof practiceCost.usd !== "number" || !Number.isFinite(practiceCost.usd) || practiceCost.usd < 0 ||
      !isText(practiceCost.model) || !isDate(practiceCost.date))) {
    invalid("practiceCost must be null or { usd: nonnegative number, model: string, date: YYYY-MM-DD }.");
  }
  if (status !== "preview" && status !== "ready") invalid("status must be preview or ready.");
  return { ...value, verify: verify ?? "npm test" } as TemplateMetadata;
}

export async function discoverTemplates(root = BUNDLED_ROOT): Promise<BundledTemplate[]> {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const templates: BundledTemplate[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
    if (!entry.isDirectory()) continue;
    const folder = join(root, entry.name);
    const path = join(folder, "template.json");
    if (!(await lstat(path)).isFile()) throw new Error(`${entry.name}/template.json must be a regular file.`);
    templates.push({ folder, metadata: readTemplateMetadata(await readFile(path, "utf8"), entry.name) });
  }
  return templates;
}

export async function selectTemplate(name: string, root?: string): Promise<BundledTemplate | undefined> {
  if (isFrameworkTemplate(name)) return undefined;
  const templates = await discoverTemplates(root);
  const match = templates.find(template => template.metadata.name === name);
  if (!match) {
    const names = [...FRAMEWORK_TEMPLATES, ...templates.map(template => template.metadata.name)];
    throw new Error(`Unknown template ${JSON.stringify(name)}. Valid templates: ${names.join(", ")}.`);
  }
  return match;
}

export async function readTemplateFiles(template: BundledTemplate): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  async function walk(parent: string) {
    const entries = await readdir(join(template.folder, parent), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      const path = parent ? `${parent}/${entry.name}` : entry.name;
      if (path === "template.json") continue;
      if (entry.isDirectory()) {
        await walk(path);
      } else {
        if (!entry.isFile()) throw new Error(`Template file must be a regular file: ${path}.`);
        if (entry.name === ".gitignore") throw new Error(`Store ${path} as gitignore.template so npm packs it.`);
        const target = entry.name === "gitignore.template" ? (parent ? `${parent}/.gitignore` : ".gitignore") : path;
        files.set(target, await readFile(join(template.folder, path)));
      }
    }
  }
  await walk("");
  return files;
}
