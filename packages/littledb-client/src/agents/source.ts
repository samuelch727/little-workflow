export const MAX_SOURCE_FILE_BYTES = 25_000_000;
export const MAX_SOURCE_BYTES = 200_000_000;
export const MAX_SOURCE_FILES = 200;
export const SHA256 = /^[a-f0-9]{64}$/;
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;

export type SourceFile = { readonly path: string; readonly sha256: string; readonly bytes: number };
type KnowledgeContent = { kind: "stored" } | { kind: "inline"; text: string };

const WORKFLOW_STATE_DIR = ".little-workflow";
export const IGNORED_DIRS: ReadonlySet<string> = new Set(["node_modules", ".git", ".little-harness", WORKFLOW_STATE_DIR, ".littledb", "dist"]);

const privateNames = new Set([
  ...IGNORED_DIRS, ".ssh", ".aws", ".config",
  ".docker", ".gnupg", ".kube", ".netrc", ".npmrc", ".pypirc", ".yarnrc", ".yarnrc.yml",
  ".git-credentials", "credentials.json", "id_rsa", "id_ed25519",
]);

/** Subject directories reserved for checks and practice traffic. */
export function checkDirectoryName(name: string): boolean {
  return ["evals", "cases", "guardrails", "practice"].includes(name.toLowerCase());
}

export function privateSourceName(name: string): boolean {
  const lower = name.toLowerCase();
  return privateNames.has(lower) || lower.startsWith(".env") || lower.startsWith(".dev.vars")
    || lower.startsWith(".little-agent-inspect") || lower.startsWith(".little-agent-pull-")
    || /\.(?:key|pem|p12|pfx|tfstate(?:\.backup)?)$/.test(lower);
}

/** Portable relative paths. Pull deliberately refuses names that alias on common filesystems. */
export function validFolderPath(path: string): boolean {
  return !UNPAIRED_SURROGATE.test(path) && new TextEncoder().encode(path).length <= 1024 && path.split("/").every((part) =>
    part.length > 0 && part !== "." && part !== ".." && !/[\\<>:"|?*\x00-\x1f\x7f]/.test(part)
    && !/[ .]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)
    && !privateSourceName(part));
}

export function sourcePath(path: string): boolean {
  return validFolderPath(path) && path.split("/", 1)[0]!.toLowerCase() !== "knowledge";
}

export function checkFolderPaths(paths: readonly string[]): void {
  const files = new Set<string>();
  const directories = new Map<string, string>();
  for (const path of paths) {
    if (!validFolderPath(path)) throw new Error("The folder contains an invalid relative file path.");
    const parts = path.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const key = prefix.normalize("NFC").toLowerCase();
      const directory = directories.get(key);
      if (files.has(key) || directory !== undefined && (directory !== prefix || i === parts.length))
        throw new Error("The folder contains conflicting file or directory paths.");
      if (i === parts.length) files.add(key);
      else directories.set(key, prefix);
    }
  }
}

export function readSourceFiles(value: unknown, purpose: "pull" | "reuse"): SourceFile[] {
  if (Array.isArray(value) && value.length <= MAX_SOURCE_FILES) {
    const isWorkflowState = (entry: unknown): boolean => {
      const path = (entry as { path?: unknown } | null)?.path;
      return typeof path === "string" && path.split("/").some((part) => part.toLowerCase() === WORKFLOW_STATE_DIR);
    };
    if (purpose === "reuse") {
      // A deploy can recover using its local source even if the previous manifest included run state.
      value = value.filter((entry) => !isWorkflowState(entry));
    } else if (value.some(isWorkflowState)) {
      throw new Error("The production deployment contains local .little-workflow state. Redeploy the production branch from the original agent folder with an updated LittleDB CLI, then retry pull.");
    }
  }
  return readFolderFiles(value, sourcePath, "deployment source", () => ({}));
}

/** Export manifests describe originals relative to knowledge/, not deployment source. */
export function readKnowledgeOriginals(value: unknown): (SourceFile & KnowledgeContent)[] {
  return readFolderFiles(value, (path) => validFolderPath(`knowledge/${path}`), "knowledge export", ({ kind, text }): KnowledgeContent => {
    if (kind === "inline") {
      if (typeof text !== "string" || UNPAIRED_SURROGATE.test(text)) throw new Error("Invalid inline knowledge text.");
      return { kind, text };
    }
    if (kind !== undefined && kind !== "stored") {
      throw new Error("Unknown knowledge export file kind. Update the LittleDB CLI and try again.");
    }
    if (text !== undefined) throw new Error("Invalid knowledge export file.");
    return { kind: "stored" };
  });
}

function readFolderFiles<Fields extends object>(
  value: unknown, validPath: (path: string) => boolean, label: string,
  readFields: (entry: Record<string, unknown>) => Fields,
): (SourceFile & Fields)[] {
  if (!Array.isArray(value) || value.length > MAX_SOURCE_FILES) throw new Error(`Invalid ${label} list.`);
  let total = 0;
  const files = value.map((entry: unknown) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`Invalid ${label} file.`);
    const fields = entry as Record<string, unknown>;
    const extra = readFields(fields);
    const { path, sha256, bytes } = fields;
    if (typeof path !== "string" || !validPath(path) || typeof sha256 !== "string" || !SHA256.test(sha256)
      || typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_SOURCE_FILE_BYTES)
      throw new Error(`Invalid ${label} file.`);
    total += bytes;
    return { path, sha256, bytes, ...extra };
  });
  if (total > MAX_SOURCE_BYTES) throw new Error(`The ${label} exceeds 200 MB.`);
  checkFolderPaths(files.map((file) => file.path));
  return files;
}
