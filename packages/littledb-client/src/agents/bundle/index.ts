/**
 * Builds a Little Harness agent folder into one module the LittleDB runtime loads: `agent.ts`,
 * `instructions.md`, `tools/`, `skills/`, `workflows/`, `schedules/` and `triggers/`, discovered the way
 * `loadHarness` discovers them, but at build time, since a deployment has no filesystem to
 * discover from. Little Harness, the LittleDB client, AI SDK and Zod are not bundled: the
 * runtime provides them, so a deployment is mostly the developer's own code.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { parseSandboxSpec, type AgentManifest, type ScheduleSpec } from "../protocol.js";
import { assertNoCheckInputs, compileAgentBundle } from "./compiler.js";
import { declaration, describeAgent, scheduleSpec, type AgentDefinition, type AgentDescription } from "./describe.js";
import { AGENT_ENTRY_FILES, buildFromPack, discoverAgent, discoveredEntry, isSource, stem, type FolderFiles, type PackagePack } from "./pack.js";
import { checkDirectoryName, privateSourceName } from "../source.js";
import { compilerInputs, packageInputs, resolutionInputs, TraversalInputs } from "./provenance.js";

export type BundleResult = {
  /** The agent's name: the folder's name unless given. */
  readonly name: string;
  /** The module the runtime loads as `agent.js`. */
  readonly bundle: string;
  readonly manifest: AgentManifest;
  readonly warnings: readonly string[];
  /** Real source, resolution metadata and embedded-text paths; excludes runtime-provided packages. */
  readonly inputs: readonly string[];
  /** Link entries used to reach the canonical inputs, retained for Git status. */
  readonly traversals: readonly string[];
  /** Searched configuration/manifest locations; absence alone is not dirtiness. */
  readonly searchPaths: readonly string[];
  /** Whether the available metadata could be inspected; never a complete native read set. */
  readonly provenanceInspected: boolean;
  /** What LittleDB needs next to these source files to build the folder again. Undefined when that
   * wouldn't give this bundle. */
  packages(source: FolderFiles): Promise<PackagePack | undefined>;
};

export { IGNORED_DIRS } from "../source.js";
export { AGENT_ENTRY_FILES, type FolderFiles, type PackagePack } from "./pack.js";

export async function bundleAgent(folder: string, options: { name?: string | undefined } = {}): Promise<BundleResult> {
  const dir = resolve(folder);
  const warnings: string[] = [];
  const found = await discoverAgent(await folderPaths(dir), async (path) => (await readFile(join(dir, path)).catch(() => undefined))?.toString("utf8"), warnings);
  if (found === undefined) throw new Error(`${dir} is not an agent folder: it has no agent.ts.`);
  const at = (path: string) => join(dir, path);
  const agentFile = at(found.agent);
  const workflows = found.workflows;
  const schedules = found.schedules.map(at);
  const skills = found.skills;
  const triggers = (await sourceFiles(dir, "triggers")).length === 0 ? [] : await loadDeveloperTriggers(dir);
  const triggerEntries = triggers.length === 0 ? undefined
    : Object.fromEntries(triggers.map(({ files: _files, ...trigger }) => [trigger.spec.id, trigger]));
  const { entry, instructions } = await discoveredEntry(found, at, triggerEntries, (path) => readFile(join(dir, path), "utf8").catch(() => undefined));
  const built = await compileAgentBundle(esbuild, entry, dir).catch((error: unknown) => {
    throw new Error(`Building ${basename(dir)} failed:\n${formatEsbuildError(error)}`);
  });
  const bundle = built.outputFiles[0]!.text;

  const graphDir = realpathSync(dir);
  assertNoCheckInputs(graphDir, Object.keys(built.metafile!.inputs));
  const codeInputs = Object.keys(built.metafile!.inputs).map((file) => resolve(graphDir, file)).filter(existsSync);
  const textInputs = [
    ...(instructions === undefined ? [] : [join(dir, "instructions.md")]),
    ...triggers.flatMap(trigger => trigger.files.map(file => join(dir, file))),
    ...skills.flatMap((skill) => Object.keys(skill.files ?? {}).map((file) => join(dir, "skills", skill.name, file))),
  ];
  const compiler = compilerInputs([join(graphDir, "little-agent-entry.js"), ...codeInputs]);
  const resolution = await resolutionInputs(dir, built.metafile!);
  const packages = packageInputs([join(graphDir, "little-agent-entry.js"), ...codeInputs, ...resolution.routes, ...compiler.inputs]);
  const searchPaths = [...new Set([...compiler.searchPaths, ...packages.searchPaths])];
  const paths = new TraversalInputs();
  const traversals = [...new Set([dir, ...resolution.routes, ...textInputs, ...compiler.inputs, ...packages.inputs].flatMap((file) => paths.links(file)))];
  const inspected = await inspectFolder(dir, agentFile, entry, schedules, warnings);
  const manifest: AgentManifest = {
    format: 1,
    tools: inspected.tools,
    ...(inspected.mcp === undefined ? {} : { mcp: inspected.mcp }),
    skills: skills.map((skill) => skill.name),
    schedules: inspected.schedules,
    ...(triggers.length === 0 ? {} : { triggers: triggers.map(trigger => trigger.manifest) }),
    workflows: workflows.map(stem),
    ...(inspected.shapes === undefined ? {} : { shapes: inspected.shapes }),
    instructions: instructions !== undefined,
    ...(inspected.managed ? { managed: true } : {}),
    ...(inspected.managedKnowledge ? { managedKnowledge: true } : {}),
    ...(inspected.sandbox === undefined ? {} : { sandbox: inspected.sandbox }),
    ...(inspected.network === undefined ? {} : { network: inspected.network }),
    ...(inspected.triggerApproval === undefined ? {} : { triggerApproval: inspected.triggerApproval }),
    sdk: { harness: packageVersion(dir, "@little-stack/harness"), ai: packageVersion(dir, "ai") },
    files: await hashFolder(dir),
  };
  const inputs = [...new Set([...codeInputs, ...textInputs, ...compiler.inputs, ...packages.inputs].map((file) => realpathSync(file)))];
  const provenanceInspected = resolution.complete && compiler.complete;
  if (!provenanceInspected) warnings.push("Could not inspect available resolution metadata for Git provenance.");
  return { name: options.name ?? basename(dir).toLowerCase(), bundle, manifest, warnings, inputs, traversals, searchPaths, provenanceInspected,
    async packages(source) {
      const pack = await packageFiles(graphDir, built.metafile!, resolution.pure, source, triggerEntries);
      const again = await buildFromPack(esbuild, source, pack).catch(() => undefined);
      return again?.bundle === bundle ? pack : undefined;
    },
  };
}

/** The part of a build that isn't the folder's own source. */
async function packageFiles(dir: string, metafile: esbuild.Metafile, pure: ReadonlySet<string>, source: FolderFiles, triggers: PackagePack["triggers"]): Promise<PackagePack> {
  const files: Record<string, string> = {};
  const imports: Record<string, Record<string, string>> = {};
  const names: Record<string, string> = {};
  const modules: string[] = [];
  const types = new Map<string, boolean>();
  const isModule = async (folder: string): Promise<boolean> => {
    const known = types.get(folder);
    if (known !== undefined) return known;
    const manifest = await readFile(join(folder, "package.json"), "utf8").catch(() => undefined);
    const parent = dirname(folder);
    let module = false;
    if (manifest !== undefined) {
      try { module = (JSON.parse(manifest) as { type?: unknown }).type === "module"; } catch { /* esbuild ignores it too */ }
    } else if (parent !== folder) module = await isModule(parent);
    types.set(folder, module);
    return module;
  };
  for (const [path, input] of Object.entries(metafile.inputs)) {
    const file = resolve(dir, path);
    const own = Object.hasOwn(source, path);
    if (!own && !existsSync(file)) continue; // The entry, and the stubs that the compiler makes.
    const edges = input.imports.filter((edge) => !edge.external && edge.original !== undefined);
    if (own) {
      for (const edge of edges) if (!/^\.{0,2}(\/|$)/.test(edge.original!)) names[edge.original!] = edge.path;
      continue;
    }
    files[path] = await readFile(file, "utf8");
    imports[path] = Object.fromEntries(edges.map((edge) => [`${edge.kind}:${edge.original!}`, edge.path]));
    if (await isModule(dirname(file))) modules.push(path);
  }
  return { format: 1, files, imports, names, modules, pure: Object.keys(files).filter((path) => pure.has(path)),
    module: await isModule(dir), ...(triggers === undefined ? {} : { triggers }) };
}

/** The paths that decide what the folder holds. Links to files count, as they do for Node. */
async function folderPaths(dir: string): Promise<string[]> {
  const paths = (await readdir(dir).catch(() => [] as string[])).filter((name) => (AGENT_ENTRY_FILES as readonly string[]).includes(name));
  // Let discoverAgent pair tool files across extensions exactly as it does for a saved pack.
  for (const file of await readdir(join(dir, "tools")).catch(() => [] as string[])) paths.push(`tools/${file}`);
  for (const folder of ["workflows", "schedules"]) paths.push(...(await sourceFiles(dir, folder)));
  const skills = await readdir(join(dir, "skills"), { withFileTypes: true }).catch(() => []);
  for (const skill of skills.filter((entry) => entry.isDirectory())) {
    const folder = join(dir, "skills", skill.name);
    for (const file of [...await walk(folder), ...(await readdir(folder)).filter((name) => /^(SKILL\.md|skill\.m?[tj]s)$/.test(name)).map((name) => join(folder, name))])
      paths.push(relative(dir, file).split(sep).join("/"));
  }
  return paths;
}

async function loadDeveloperTriggers(dir: string) {
  const require = createRequire(join(dir, "package.json"));
  const compiler = await import(pathToFileURL(require.resolve("@little-stack/harness/compiler")).href) as typeof import("@little-stack/harness/compiler");
  if (typeof compiler.discoverTriggers !== "function") throw new Error("Update Little Harness to bundle developer trigger files.");
  return compiler.discoverTriggers(dir);
}

/**
 * The tools as the model sees them (name, description and JSON Schema), whether the agent has
 * managed settings, and the container it asks for. Read by loading the folder in Node once (as
 * `little-harness dev` would), from a separate Node build of the entry.
 */
async function inspectFolder(
  dir: string,
  agentFile: string,
  entry: string,
  scheduleFiles: readonly string[],
  warnings: string[],
): Promise<AgentDescription & { schedules: ScheduleSpec[] }> {
  // Timer errors must refuse deployment even when the agent cannot load to describe its tools.
  const schedules = await inspectSchedules(dir, scheduleFiles);
  const scratch = await mkdtemp(join(tmpdir(), "little-agent-"));
  try {
    const built = await esbuild.build({
      stdin: { contents: entry, resolveDir: dir, loader: "js", sourcefile: "little-agent-inspect.js" },
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node22",
      packages: "external",
      write: false,
      outfile: join(scratch, "inspect.mjs"),
      logLevel: "silent",
    });
    // Write next to the folder so its bare imports resolve from its node_modules.
    const file = join(dir, `.little-agent-inspect-${randomUUID()}.mjs`);
    await writeFile(file, built.outputFiles[0]!.text);
    let definition: { default: AgentDefinition };
    try {
      definition = await import(pathToFileURL(file).href);
    } finally {
      await rm(file, { force: true });
    }
    const requireFromFolder = createRequire(join(dir, "package.json"));
    const { asSchema } = (await import(pathToFileURL(requireFromFolder.resolve("ai")).href)) as typeof import("ai");
    const described = await describeAgent(definition.default, {
      asSchema, toolEffect: await folderToolEffect(requireFromFolder),
      workflow: () => import(pathToFileURL(requireFromFolder.resolve("@little-stack/workflow/internals")).href),
    }, warnings);
    return { ...described, schedules };
  } catch (error) {
    if (error instanceof Error && (error.message.startsWith("agent.ts") ||
        error.message.startsWith("Tool mock ") || error.message.startsWith("withMock()"))) throw error;
    warnings.push(`Could not load the folder to list its tools: ${error instanceof Error ? error.message : String(error)}`);
    // Still say whether it has managed settings, so its experiments run, and which container it asks for.
    const source = await readFile(agentFile, "utf8").catch(() => "");
    if (/export\s+(const|let|var)\s+network\b/.test(source)) {
      throw new Error(`agent.ts's \`network\` export needs the folder to load: ${error instanceof Error ? error.message : String(error)}`);
    }
    const declared = /export\s+(const|let|var)\s+sandbox\b/.test(source);
    if (declared && /\b(hosts|internet)\s*:/.test(source)) {
      // Guessing the network rules from the source could lock out a host the agent needs.
      throw new Error(`agent.ts's \`sandbox\` export sets the machine's network, which needs the folder to load: ${error instanceof Error ? error.message : String(error)}`);
    }
    const instanceType = /instanceType\s*:\s*["']([\w-]+)["']/.exec(source)?.[1];
    const sandbox = declared
      ? declaration("sandbox", { ...(instanceType === undefined ? {} : { instanceType }), ...(/snapshots\s*:\s*true\b/.test(source) ? { snapshots: true } : {}) }, parseSandboxSpec)
      : undefined;
    return { tools: [], ...(/export\s+(const|let|var)\s+managed\b/.test(source) ? { managed: true } : {}), ...(sandbox === undefined ? {} : { sandbox }), schedules };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function folderToolEffect(requireFromFolder: NodeJS.Require): Promise<typeof import("@little-stack/harness").toolEffect | undefined> {
  let path: string;
  try {
    path = requireFromFolder.resolve("@little-stack/harness");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return undefined;
    throw error;
  }
  // The harness is an optional peer of the CLI. Older agent folders may lack this export.
  const { toolEffect } = (await import(pathToFileURL(path).href)) as Partial<Pick<typeof import("@little-stack/harness"), "toolEffect">>;
  return toolEffect;
}

/** Load each module separately so an import-time validation error names the schedule file. */
async function inspectSchedules(dir: string, files: readonly string[]): Promise<ScheduleSpec[]> {
  if (files.length === 0) return [];
  const require = createRequire(join(dir, "package.json"));
  const { isHarnessSchedule } = await import(pathToFileURL(require.resolve("@little-stack/harness/internals")).href) as typeof import("@little-stack/harness/internals");
  const { defineSchedule } = await import(pathToFileURL(require.resolve("@little-stack/harness")).href) as typeof import("@little-stack/harness");
  const seen = new Set<string>();
  const specs: ScheduleSpec[] = [];
  for (const source of files) {
    const name = `schedules/${basename(source)}`;
    const id = stem(source);
    const output = join(dir, `.little-agent-inspect-${randomUUID()}.mjs`);
    try {
      if (seen.has(id)) throw new Error(`Schedule id ${JSON.stringify(id)} is defined by more than one file.`);
      seen.add(id);
      const built = await esbuild.build({ entryPoints: [source], bundle: true, format: "esm", platform: "node", target: "node22", packages: "external", write: false, logLevel: "silent" });
      await writeFile(output, built.outputFiles[0]!.text);
      const loaded = (await import(pathToFileURL(output).href)) as { default?: unknown };
      specs.push(scheduleSpec(id, loaded.default, { isHarnessSchedule, defineSchedule }));
    } catch (error) {
      throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      await rm(output, { force: true });
    }
  }
  return specs;
}

async function sourceFiles(dir: string, folder: string): Promise<string[]> {
  const entries = await readdir(join(dir, folder)).catch(() => [] as string[]);
  return entries.map((entry) => `${folder}/${entry}`).filter(isSource).sort();
}

async function walk(dir: string, excludeChecks = false): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (privateSourceName(entry.name) || excludeChecks && checkDirectoryName(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out.sort();
}

async function hashFolder(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const file of await walk(dir, true)) {
    if (relative(dir, file).split(sep, 1)[0]?.toLowerCase() === "knowledge") continue;
    if ((await stat(file)).size > 5_000_000) continue;
    out[relative(dir, file).split(sep).join("/")] = createHash("sha256").update(await readFile(file)).digest("hex").slice(0, 16);
  }
  return out;
}

async function readText(file: string): Promise<string | undefined> {
  try {
    const text = (await readFile(file, "utf8")).trim();
    return text.length > 0 ? text : undefined;
  } catch {
    return undefined;
  }
}

function packageVersion(dir: string, name: string): string | undefined {
  try {
    const require = createRequire(join(dir, "package.json"));
    return (require(`${name}/package.json`) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

function formatEsbuildError(error: unknown): string {
  const errors = (error as { errors?: { text: string; location?: { file: string; line: number } | null }[] }).errors;
  if (errors === undefined) return error instanceof Error ? error.message : String(error);
  return errors.map((e) => `  ${e.location ? `${e.location.file}:${e.location.line}: ` : ""}${e.text}`).join("\n");
}
