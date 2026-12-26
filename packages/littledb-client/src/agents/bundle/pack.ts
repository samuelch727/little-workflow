/**
 * Builds an agent folder without a filesystem. A deploy sends the folder's files and a
 * {@link PackagePack}: the package files it was built with, and which import led to which file. LittleDB
 * builds from those two when its reviewer has changed a file, so it installs and resolves nothing itself.
 */
import type { BuildFailure, BuildOptions, BuildResult, Loader, Plugin } from "esbuild";
import { agentEntry, assertNoCheckInputs, compileAgentBundle, ENTRY_FILE, type AgentEntry } from "./compiler.js";

export type PackagePack = {
  readonly format: 1;
  /** Everything the build read that isn't one of the folder's own files, by its path from the folder. */
  readonly files: Readonly<Record<string, string>>;
  /** For each of those files, the file that an import led to, by kind and specifier. */
  readonly imports: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** The files behind the package names and aliases that the folder's own files import. */
  readonly names: Readonly<Record<string, string>>;
  /** Files of a package with `"type": "module"`: esbuild gives their default imports another meaning. */
  readonly modules: readonly string[];
  /** Files whose package says that importing them does nothing on its own. */
  readonly pure: readonly string[];
  /** Whether the folder's own files are in a package with `"type": "module"`. */
  readonly module: boolean;
  /** `triggers/`, which the deploy compiles itself. */
  readonly triggers?: AgentEntry["triggers"];
};

/** The folder's own files, by path. */
export type FolderFiles = Readonly<Record<string, string>>;

type Builder = { build: (options: BuildOptions & { metafile: true; write: false }) => Promise<BuildResult<{ metafile: true; write: false }>> };

const SOURCE = /\.(ts|mts|js|mjs)$/;
const TOOL_SOURCE = /\.[cm]?[jt]s$/;
const sourceFile = (path: string, pattern: RegExp) => pattern.test(path) && !/\.(test|spec)\.[^.]+$/.test(path) && !path.endsWith(".d.ts");
export const isSource = (path: string): boolean => sourceFile(path, SOURCE);
export const AGENT_ENTRY_FILES = ["agent.ts", "agent.mts", "agent.js", "agent.mjs"] as const;
const SKILL_MODULES = ["skill.ts", "skill.mts", "skill.js", "skill.mjs"];
const MAX_SKILL_BYTES = 2_000_000;

export type DiscoveredSkill = { name: string; module?: string; files?: Record<string, string> };
export type DiscoveredAgent = {
  readonly agent: string;
  readonly tools: readonly string[];
  readonly toolMocks?: readonly string[];
  readonly workflows: readonly string[];
  readonly schedules: readonly string[];
  readonly skills: readonly DiscoveredSkill[];
};

export const stem = (path: string): string => path.slice(path.lastIndexOf("/") + 1).replace(SOURCE, "");
const toolStem = (path: string) => path.slice(path.lastIndexOf("/") + 1).replace(TOOL_SOURCE, "");

/** What the folder holds, from its paths alone. `read` answers for a skill's files; one that isn't text is left out. */
export async function discoverAgent(
  paths: readonly string[], read: (path: string) => Promise<string | undefined>, warnings: string[] = [],
): Promise<DiscoveredAgent | undefined> {
  const known = new Set(paths);
  const agent = AGENT_ENTRY_FILES.find((file) => known.has(file));
  if (agent === undefined) return undefined;
  const sources = (dir: string, pattern = SOURCE) => [...known]
    .filter((path) => path.startsWith(`${dir}/`) && !path.slice(dir.length + 1).includes("/") && sourceFile(path, pattern))
    .sort();
  // Keep mock files for the compiler, outside the inventory. As on disk, include
  // a CommonJS tool only when it has a sibling mock.
  const candidates = sources("tools", TOOL_SOURCE);
  const toolMocks = candidates.filter(path => toolStem(path).endsWith(".mock"));
  const targets = new Set(toolMocks.map(path => toolStem(path).slice(0, -".mock".length)));
  const tools = candidates.filter(path => {
    const name = toolStem(path);
    return !name.endsWith(".mock") && (SOURCE.test(path) || targets.has(name));
  });
  const names = new Set([...known].flatMap((path) => /^skills\/([^/]+)\/./.exec(path)?.[1] ?? []));
  const skills: DiscoveredSkill[] = [];
  for (const name of [...names].sort((a, b) => a.localeCompare(b))) {
    const dir = `skills/${name}/`;
    const module = SKILL_MODULES.map((file) => dir + file).find((file) => known.has(file));
    if (module !== undefined) {
      skills.push({ name, module });
      continue;
    }
    if (!known.has(`${dir}SKILL.md`)) continue;
    const files: Record<string, string> = {};
    let bytes = 0;
    for (const path of [...known].filter((path) => path.startsWith(dir)).sort()) {
      const text = await read(path);
      // Skills are text; anything that is not UTF-8 is left out.
      if (text === undefined || text.includes("\uFFFD")) continue;
      bytes += new TextEncoder().encode(text).length;
      if (bytes > MAX_SKILL_BYTES) {
        warnings.push(`Skill ${name} is over 2 MB; the rest of its files were left out.`);
        break;
      }
      files[path.slice(dir.length)] = text;
    }
    skills.push({ name, files });
  }
  return { agent, tools, ...(toolMocks.length ? { toolMocks } : {}), workflows: sources("workflows"), schedules: sources("schedules"), skills };
}

/** The compiler's entry for a discovered folder at `at("")`. */
export function discoveredEntry(
  found: DiscoveredAgent, at: (path: string) => string, triggers: AgentEntry["triggers"], readText: (path: string) => Promise<string | undefined>,
) {
  return agentEntry({
    agent: at(found.agent),
    tools: [...found.tools, ...(found.toolMocks ?? [])].map((path) => ({ name: toolStem(path), file: at(path) })),
    workflows: found.workflows.map(at),
    schedules: found.schedules.map((path) => ({ name: stem(path), file: at(path) })),
    ...(triggers === undefined ? {} : { triggers }),
    skills: found.skills.map(({ name, module, files }) => module === undefined ? { name, files: files ?? {} } : { name, module: at(module) }),
    instructions: "instructions.md",
  }, async (path) => {
    const text = (await readText(path))?.trim();
    return text ? text : undefined;
  });
}

/** What is wrong with the folder's code, for whoever changed it. */
export type BuildProblem = { readonly text: string; readonly file?: string; readonly line?: number; readonly column?: number; readonly code?: string };

export class AgentBuildError extends Error {
  constructor(readonly problems: readonly BuildProblem[]) {
    super(problems.map(({ text, file, line }) => file === undefined ? text : `${file}:${line}: ${text}`).join("\n"));
  }
}

/** Build a folder from its files and the packages of the deployment it came from. */
export async function buildFromPack(builder: Builder, files: FolderFiles, pack: PackagePack) {
  // Paths above the folder keep their place: the folder is put as deep as the highest of them needs.
  const depth = Math.max(0, ...Object.keys(pack.files).map((path) => path.split("/").filter((part) => part === "..").length));
  const directory = `/${"up/".repeat(depth)}agent`;
  const read = async (path: string) => files[path] ?? pack.files[path];
  const found = await discoverAgent([...Object.keys(files), ...Object.keys(pack.files)], read);
  if (found === undefined) throw new AgentBuildError([{ text: "The folder has no agent.ts." }]);
  const at = (path: string) => absolute(directory, path);
  const { entry, instructions } = await discoveredEntry(found, at, pack.triggers, read);
  const shown = new Map<string, string>();
  const built = await compileAgentBundle(builder, entry, directory, [packPlugin(directory, files, pack, shown)]).catch((error: unknown) => {
    const { errors } = error as Partial<BuildFailure>;
    if (!errors?.length) throw error;
    const real = (text: string) => [...shown].reduce((text, [name, path]) => text.replaceAll(`"${name}"`, `"${path}"`), text);
    throw new AgentBuildError(errors.map(({ text, location }) => location === null || location.file === ENTRY_FILE ? { text: real(text) } : {
      text: real(text), file: shown.get(location.file) ?? location.file, line: location.line, column: location.column + 1, code: location.lineText,
    }));
  });
  try {
    assertNoCheckInputs(directory, Object.keys(built.metafile.inputs));
  } catch (error) {
    throw new AgentBuildError([{ text: (error as Error).message }]);
  }
  return { bundle: built.outputFiles[0]!.text, found, instructions };
}

function absolute(directory: string, path: string): string {
  const parts = directory.split("/");
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  return parts.join("/");
}

/** The way back from {@link absolute}. */
function fromFolder(directory: string, path: string): string {
  const from = directory.split("/");
  const to = path.split("/");
  let same = 0;
  while (same < from.length && from[same] === to[same]) same++;
  return [...from.slice(same).map(() => ".."), ...to.slice(same)].join("/");
}

const LOADERS: Readonly<Record<string, Loader>> = {
  js: "js", mjs: "js", cjs: "js", jsx: "jsx", ts: "ts", mts: "ts", cts: "ts", tsx: "tsx", json: "json", css: "css", txt: "text",
};
/** Whether a build can read this file of the folder. The rest need not be fetched. */
export const buildReads = (path: string): boolean =>
  path === "instructions.md" || path.startsWith("skills/") || extension(path).slice(1) in LOADERS;
/** esbuild's own order for an import without an extension. */
const EXTENSIONS = [".tsx", ".ts", ".jsx", ".js", ".css", ".json"];
/** TypeScript names the file it will emit. */
const EMITTED: Readonly<Record<string, readonly string[]>> = { ".js": [".ts", ".tsx"], ".jsx": [".ts", ".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };
const extension = (path: string) => /\.[^./]+$/.exec(path)?.[0] ?? "";

/** `shown` collects the names that esbuild knows the files by, where they aren't the files' own. */
function packPlugin(directory: string, files: FolderFiles, pack: PackagePack, shown: Map<string, string>): Plugin {
  const modules = new Set(pack.modules);
  const pure = new Set(pack.pure);
  const has = (path: string) => Object.hasOwn(files, path) || Object.hasOwn(pack.files, path);
  const folderModule = (path: string): boolean => {
    for (let dir = path; dir !== "";) {
      dir = dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
      const manifest = files[dir === "" ? "package.json" : `${dir}/package.json`];
      if (manifest === undefined) continue;
      try { return (JSON.parse(manifest) as { type?: unknown } | null)?.type === "module"; } catch { return false; }
    }
    return pack.module;
  };
  const give = (path: string) => {
    const module = Object.hasOwn(files, path) ? folderModule(path) : modules.has(path);
    // esbuild reads `"type": "module"` from the disk, which isn't there. The extension says the same.
    const name = module ? path.replace(/\.(js|ts)$/, ".m$1") : path;
    if (name !== path) shown.set(name, path);
    return {
      path: absolute(directory, name),
      pluginData: path,
      ...(pure.has(path) ? { sideEffects: false } : {}),
    };
  };
  const nearby = (path: string): string | undefined => {
    const ext = extension(path);
    const stemmed = path.slice(0, path.length - ext.length);
    return [
      path,
      ...(EMITTED[ext] ?? []).map((other) => stemmed + other),
      ...EXTENSIONS.map((other) => path + other),
      ...EXTENSIONS.map((other) => `${path}/index${other}`),
    ].find(has);
  };
  return {
    name: "folder-and-packages",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        const importer = args.pluginData as string | undefined;
        if (importer !== undefined && Object.hasOwn(pack.files, importer)) {
          const target = pack.imports[importer]?.[`${args.kind}:${args.path}`];
          // The deploy's own build left it as it was: a Node module, or an optional package that isn't there.
          return target === undefined ? { path: args.path, external: true } : give(target);
        }
        if (args.path.startsWith("node:")) return { path: args.path, external: true };
        if (/^\.{0,2}\//.test(args.path) || args.path === "." || args.path === "..") {
          const path = args.path.startsWith("/") ? args.path : absolute(args.resolveDir, args.path);
          const target = nearby(fromFolder(directory, path));
          return target === undefined ? { errors: [{ text: `Could not resolve "${args.path}"` }] } : give(target);
        }
        const target = Object.hasOwn(pack.names, args.path) ? pack.names[args.path] : undefined;
        if (target !== undefined) return give(target);
        return { errors: [{ text: `Could not resolve "${args.path}". The developer's deployment doesn't use this package, and LittleDB installs none.` }] };
      });
      build.onLoad({ filter: /.*/, namespace: "file" }, (args) => {
        const path = args.pluginData as string;
        const loader = LOADERS[extension(path).slice(1)];
        if (loader === undefined) return { errors: [{ text: `No loader is configured for "${extension(path)}" files: ${path}` }] };
        const real = absolute(directory, path);
        return { contents: files[path] ?? pack.files[path]!, loader, pluginData: path, resolveDir: real.slice(0, real.lastIndexOf("/")) };
      });
    },
  };
}
