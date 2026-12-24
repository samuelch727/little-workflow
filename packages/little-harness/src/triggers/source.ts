import { lstat, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, posix, resolve } from "node:path";
import type ts from "typescript";
import { z } from "zod";
import { checkContext, runTriggerCheck } from "./check.js";
import type { TriggerCase, TriggerManifestEntry, TriggerSpec, TriggerTypeDiagnostic } from "./contract.js";
import { manifestTrigger, normalizeTriggerThen, normalizeTriggerWhen, TRIGGER_ID, triggerPreferences, triggerScriptPath, triggerTurnSchema, triggerWhenSchema } from "./definition.js";
import { allowedTriggerPath, MAX_PINNED_BYTES, MAX_PINNED_FILES, pinnedSourceReader, type TriggerSourceReader } from "./source-files.js";
import { triggerDefinitionHelpers, triggerGuestTypes } from "./guest-abi.js";
import { hashTriggerSnapshot } from "./snapshot.js";
import { triggerEventSchema } from "./tools.js";

const caseSchema = z.strictObject({
  name: z.string(),
  args: z.json().optional(),
  event: triggerEventSchema.optional(),
  state: z.json().optional(),
  tools: z.array(z.strictObject({ tool: z.string(), input: z.json().optional(), output: z.json() })),
  expect: z.strictObject({ fire: z.boolean(), data: z.json().optional(), state: z.json().optional() }),
});
const casesSchema = z.array(caseSchema);

export type TriggerCaseIssue =
  | { code: "invalid_json"; path: readonly []; line?: number }
  | { code: "duplicate_name" | "missing_value"; path: readonly (string | number)[] }
  | { code: z.core.$ZodIssue["code"]; path: readonly (string | number)[]; expected?: string };

export type TriggerProgram = {
  entry: string;
  hash: string;
  modules: Record<string, string>;
  imports: Record<string, Record<string, string>>;
  sources: Record<string, string>;
};
export type TriggerSource = { program: TriggerProgram; cases: readonly TriggerCase[] };

export class TriggerSourceError extends Error {
  constructor(message: string, readonly diagnostics?: readonly TriggerTypeDiagnostic[], readonly invalid = false,
    readonly caseIssues?: readonly TriggerCaseIssue[]) { super(message); }

  format(): string {
    const details = this.diagnostics?.map(item => {
      const location = [item.file, item.line, item.column].filter(value => value !== undefined).join(":");
      return location ? `${location}: ${item.message}` : item.message;
    }) ?? [];
    return [this.message, ...details].join("\n");
  }
}

async function invalidCasesJson(text: string): Promise<TriggerCaseIssue> {
  let line: number | undefined;
  try {
    // Loaded only when needed: a bundler that picks the parser's UMD file leaves requires in it that fail
    // when it loads, which would otherwise stop every import of this module.
    const { visit } = await import("jsonc-parser");
    visit(text, { onError: (_error, _offset, _length, startLine) => { line ??= startLine + 1; } }, { disallowComments: true });
  } catch { /* The JSON error code still applies if a location is unavailable. */ }
  return { code: "invalid_json", path: [], ...(line === undefined ? {} : { line }) };
}

function caseSchemaIssue(value: unknown, issue: z.core.$ZodIssue): TriggerCaseIssue {
  // Retain the schema location and type, without parser excerpts, unknown key names or values.
  const path = issue.path.filter(part => typeof part === "number" || typeof part === "string");
  for (const part of path) {
    value = value !== null && typeof value === "object" && Object.hasOwn(value, part) ? Reflect.get(value, part) : undefined;
  }
  if (value === undefined) return { code: "missing_value", path };
  return issue.code === "invalid_type" ? { code: issue.code, path, expected: issue.expected } : { code: issue.code, path };
}

export function triggerSourcePath(value: string, agentDir: string, workspace?: { dataDir: string; persistent: string }) {
  const path = triggerScriptPath.parse(value);
  if (path.startsWith("agent:")) return { entry: path.slice(6), read: pinnedSourceReader(agentDir) };
  if (workspace === undefined) throw new TriggerSourceError("A workspace script needs its owning local session. Use agent:<path> for a developer-shipped script.");
  return { entry: path.replace(/^\/persistent\//u, ""), read: pinnedSourceReader(workspace.dataDir, workspace.persistent) };
}

const extensions = [".ts", ".mts", ".js", ".mjs"];
const supported = /\.(?:ts|mts|js|mjs)$/u;
const contractName = "@little-stack/harness";
const contractFile = "/trigger-types.d.ts";
const definitionDsl = "/trigger-definition.js";
const definitionDriver = "/inspect-trigger.js";
const inlineDriver = "/inline-check.js";
/** The project's TypeScript, or the one installed beside the harness. TypeScript 7 has no compiler API to check with. */
export function compilerFor(agentDir: string, harness = import.meta.url): typeof ts {
  let version: string | undefined;
  for (const from of [join(resolve(agentDir), "package.json"), harness]) {
    try {
      const compiler = createRequire(from)("typescript") as typeof ts;
      if (typeof compiler.preProcessFile === "function") return compiler;
      version ??= compiler.version;
    } catch { /* Not installed there. */ }
  }
  throw new TriggerSourceError(version === undefined
    ? "Install the typescript package in the agent project to compile and test local trigger checks."
    : `Local trigger checks can't use TypeScript ${version}. Install typescript@6 in the agent project.`);
}

async function compileTrigger(compiler: typeof ts, sourceFile: string, read: TriggerSourceReader, definitionTimezone?: string): Promise<TriggerProgram> {
  const sources = new Map<string, string>();
  const graph: TriggerProgram["imports"] = Object.create(null);
  const diagnostics: TriggerTypeDiagnostic[] = [];
  let bytes = 0;

  async function capture(file: string, source: string) {
    if (sources.has(file)) return;
    bytes += Buffer.byteLength(source);
    if (sources.size >= MAX_PINNED_FILES || bytes > MAX_PINNED_BYTES) {
      throw new TriggerSourceError("The check and its imports exceed the retained agent source limits.");
    }
    sources.set(file, source);
    const imports: Record<string, string> = graph[file] = Object.create(null);
    const parsed = compiler.preProcessFile(source, true, true);
    for (const item of [...parsed.referencedFiles, ...parsed.typeReferenceDirectives, ...parsed.libReferenceDirectives]) {
      diagnostics.push({ file, message: `Check sources cannot use triple-slash references: ${item.fileName}.` });
    }
    for (const { fileName: specifier } of parsed.importedFiles) {
      if (specifier === contractName) {
        if (definitionTimezone !== undefined) imports[specifier] = definitionDsl;
        continue;
      }
      const path = posix.normalize(posix.join(posix.dirname(file), specifier));
      if (!(specifier.startsWith("./") || specifier.startsWith("../")) || !allowedTriggerPath(path)) {
        diagnostics.push({ file, message: `Import '${specifier}' must be a relative path inside the permitted source directory.` });
        continue;
      }
      const paths = supported.test(path)
        ? [path, path.replace(/\.mjs$/u, ".mts").replace(/\.js$/u, ".ts")]
        : [...extensions.map(extension => path + extension), ...extensions.map(extension => join(path, "index" + extension))];
      let captured = false;
      for (const candidate of new Set(paths)) {
        const imported = sources.get(candidate) ?? await read(candidate).catch(error => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        });
        if (imported === undefined) continue;
        imports[specifier] = candidate;
        await capture(candidate, imported);
        captured = true;
        break;
      }
      if (!captured) diagnostics.push({ file, message: `Cannot resolve check import '${specifier}'.` });
    }
  }

  const source = await read(sourceFile);
  // Contextually type a plain default-exported check against the sandbox ABI.
  const virtualSource = new Map<string, string>();
  await capture(sourceFile, source);
  const original = compiler.createSourceFile(sourceFile, source, compiler.ScriptTarget.ES2022, true);
  const statement = original.statements.find(compiler.isExportAssignment);
  if (definitionTimezone === undefined && /\.m?ts$/u.test(sourceFile) && statement && !statement.isExportEquals) {
    const end = statement.expression.getEnd();
    const start = statement.expression.getStart(original);
    virtualSource.set(sourceFile, source.slice(0, start) + "(" + source.slice(start, end) + ') satisfies import("@little-stack/harness").TriggerCheck<any>' + source.slice(end));
  }
  const options: ts.CompilerOptions = {
    target: compiler.ScriptTarget.ES2022, module: compiler.ModuleKind.ESNext,
    allowJs: true, noEmit: true, strict: true, types: [], lib: ["lib.es2022.d.ts"], skipLibCheck: true,
  };
  const host = compiler.createCompilerHost(options);
  const defaultSource = host.getSourceFile.bind(host);
  host.getCurrentDirectory = () => "/";
  const libraries = posix.dirname(compiler.getDefaultLibFilePath(options).replaceAll("\\", "/"));
  host.getSourceFile = (path, ...args) => {
    const relative = path.replace(/^\//u, "");
    const source = virtualSource.get(relative) ?? sources.get(relative) ?? (path === contractFile ? triggerGuestTypes : undefined);
    if (source !== undefined) return compiler.createSourceFile(path, source, args[0], true);
    if (path.replaceAll("\\", "/").startsWith(libraries + "/lib.")) return defaultSource(path, ...args);
    return undefined;
  };
  host.resolveModuleNames = (names, from) => names.map(name => {
    const target = name === contractName ? contractFile : graph[from.replace(/^\//u, "")]?.[name];
    if (target === undefined) return undefined;
    const extension = target.endsWith(".d.ts") ? compiler.Extension.Dts :
      target.endsWith(".mts") ? compiler.Extension.Mts : target.endsWith(".mjs") ? compiler.Extension.Mjs :
      target.endsWith(".js") ? compiler.Extension.Js : compiler.Extension.Ts;
    return { resolvedFileName: target, extension };
  });
  const program = compiler.createProgram([...sources.keys(), contractFile], options, host);
  for (const diagnostic of compiler.getPreEmitDiagnostics(program)) {
    const file = diagnostic.file?.fileName;
    const location = diagnostic.file && diagnostic.start !== undefined
      ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start) : undefined;
    diagnostics.push({
      ...(file ? { file } : {}),
      ...(location ? { line: location.line + 1, column: location.character + 1 } : {}),
      message: compiler.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    });
  }
  if (diagnostics.length > 0) throw new TriggerSourceError("The trigger script has type errors.", diagnostics);
  const entry = program.getSourceFile(sourceFile);
  const symbol = entry && program.getTypeChecker().getSymbolAtLocation(entry);
  if (!symbol || !program.getTypeChecker().getExportsOfModule(symbol).some(item => item.name === "default")) {
    throw new TriggerSourceError("The trigger script must default-export a check.", [{ file: sourceFile, message: "Missing default export." }]);
  }
  const modules = Object.fromEntries([...sources].map(([path, source]) => [
    path, compiler.transpileModule(source, { compilerOptions: { ...options, noEmit: false }, fileName: path }).outputText,
  ]));
  if (definitionTimezone !== undefined) {
    modules[definitionDsl] = triggerDefinitionHelpers.replace('"UTC"', JSON.stringify(definitionTimezone));
  }
  return {
    entry: sourceFile, hash: hashTriggerSnapshot(sourceFile, [...sources].map(([path, source]) => ({ path, source }))),
    modules, imports: graph, sources: Object.fromEntries(sources),
  };
}

async function readCases(entry: string, read: TriggerSourceReader): Promise<readonly TriggerCase[]> {
  const path = entry.replace(/\.[^.]+$/u, ".cases.json");
  const invalid = (issues?: readonly TriggerCaseIssue[]) =>
    new TriggerSourceError(`Could not read unique, valid saved cases in '${path}'.`, undefined, true, issues);
  let text: string;
  try {
    text = await read(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw invalid();
  }

  let data: unknown;
  try { data = JSON.parse(text); }
  catch { throw invalid([await invalidCasesJson(text)]); }

  let checked: ReturnType<typeof casesSchema.safeParse>;
  try { checked = casesSchema.safeParse(data); }
  catch { throw invalid(); }
  if (!checked.success) throw invalid(checked.error.issues.map(issue => caseSchemaIssue(data, issue)));

  const names = new Set<string>();
  const duplicates: TriggerCaseIssue[] = [];
  for (const [index, { name }] of checked.data.entries()) {
    if (names.has(name)) duplicates.push({ code: "duplicate_name", path: [index, "name"] });
    names.add(name);
  }
  if (duplicates.length) throw invalid(duplicates);
  // JSON.parse cannot produce explicit undefined values in the optional fields.
  return checked.data as TriggerCase[];
}

export async function loadTriggerSource(agentDir: string, entry: string, read: TriggerSourceReader): Promise<TriggerSource> {
  if (entry.endsWith(".py")) throw new TriggerSourceError("Python trigger checks require the machine runner (02d).");
  return { program: await compileTrigger(compilerFor(agentDir), entry, read), cases: await readCases(entry, read) };
}

/** Compile retained source offline using the caller's trusted compiler and deployment-scoped reader. */
export async function compilePinnedTriggerSource(compiler: typeof ts, entry: string, snapshot: string,
  read: (path: string) => Promise<string | undefined>): Promise<TriggerSource> {
  if (!allowedTriggerPath(entry) || !supported.test(entry)) {
    throw new TriggerSourceError("A pinned check needs a relative TypeScript or JavaScript source path.", undefined, true);
  }
  if (!/^sha256:[a-f0-9]{64}$/u.test(snapshot)) throw new TriggerSourceError("A pinned check needs a valid source snapshot hash.");
  const retained: TriggerSourceReader = async path => {
    const source = allowedTriggerPath(path) ? await read(path) : undefined;
    if (source === undefined) throw Object.assign(new TriggerSourceError(`The deployment does not retain '${path}'.`), { code: "ENOENT" });
    return source;
  };
  const program = await compileTrigger(compiler, entry, retained);
  if (program.hash !== snapshot) throw new TriggerSourceError("The retained check does not match its source snapshot hash.");
  return { program, cases: await readCases(entry, retained) };
}

export async function developerTriggerPaths(agentDir: string): Promise<string[]> {
  const directory = join(agentDir, "triggers");
  const before = await lstat(directory, { bigint: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!before) return [];
  if (!before.isDirectory()) throw new TriggerSourceError("The agent's triggers directory must be a regular directory.");
  const entries = await readdir(directory, { withFileTypes: true });
  const after = await lstat(directory, { bigint: true });
  if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) {
    throw new TriggerSourceError("The agent's triggers directory moved while being discovered.");
  }
  return entries.filter(item => supported.test(item.name) && !/\.(?:test|spec|d)\.[^.]+$/u.test(item.name))
    .map(item => `triggers/${item.name}`).sort();
}

export type DeveloperTrigger = {
  files: readonly string[];
  spec: TriggerSpec;
  manifest: TriggerManifestEntry;
  source?: TriggerSource;
  python?: { path: string; source: string };
};

const definitionShape = z.strictObject({
  when: triggerWhenSchema, then: triggerTurnSchema, ...triggerPreferences,
  check: z.union([z.strictObject({ inline: z.literal(true) }), z.strictObject({ path: triggerScriptPath, args: z.json().optional() })]).optional(),
});

function programWithDriver(program: TriggerProgram, driver: string, source: string): TriggerProgram {
  return {
    ...program, entry: driver,
    modules: { ...program.modules, [driver]: source },
    imports: { ...program.imports, [driver]: { "./definition": program.entry } },
  };
}

export async function discoverTriggers(agentDir: string): Promise<DeveloperTrigger[]> {
  const triggers: DeveloperTrigger[] = [];
  const read = pinnedSourceReader(agentDir);
  const used = new Set<string>();
  for (const path of await developerTriggerPaths(agentDir)) {
    const id = posix.basename(path).replace(/\.[^.]+$/u, "");
    if (!TRIGGER_ID.test(id) || used.has(id)) throw new TriggerSourceError(`Invalid or duplicate trigger file name '${path}'.`);
    used.add(id);
    const program = await compileTrigger(compilerFor(agentDir), path, read, Intl.DateTimeFormat().resolvedOptions().timeZone);
    const inspect = programWithDriver(program, definitionDriver, `
      import value from "./definition";
      export default () => {
        if (!value || value.__triggerDefinition !== true) return false;
        const { check, __triggerDefinition, ...metadata } = value;
        return { fire: true, data: { ...metadata, ...(check === undefined ? {} :
          { check: typeof check === "function" ? { inline: true } : check }) } };
      };
    `);
    const found = await runTriggerCheck(inspect, checkContext(id, new Date().toISOString()), async () => {
      throw new Error("A trigger definition has no tools.");
    });
    const inspected = definitionShape.safeParse(found.record.result?.data);
    if (!found.record.result?.fire || !inspected.success) {
      throw new TriggerSourceError(`'${path}' must default-export a valid defineTrigger(...) from the trigger DSL.`);
    }
    const { check, ...metadata } = inspected.data;
    const when = normalizeTriggerWhen(metadata.when);
    const then = normalizeTriggerThen(metadata.then);
    const spec: TriggerSpec = {
      id, when, then, ...(check === undefined ? {} : { check: "inline" in check ? check : {
        path: check.path, ...(check.args === undefined ? {} : { args: check.args }),
      } }),
      ...(metadata.fire === undefined ? {} : { fire: metadata.fire }),
      ...(metadata.once === undefined ? {} : { once: metadata.once }),
      ...(metadata.description === undefined ? {} : { description: metadata.description }),
    };
    let source: TriggerSource | undefined;
    let python: DeveloperTrigger["python"];
    let snapshot: string | undefined;
    if (check && "inline" in check) {
      const inline = programWithDriver(program, inlineDriver, 'import value from "./definition"; export default context => value.check(context);');
      snapshot = inline.hash;
      source = { program: inline, cases: await readCases(path, read) };
    } else if (check !== undefined) {
      const entry = check.path.replace(/^agent:/u, "");
      if (entry.endsWith(".py")) {
        const content = await read(entry);
        python = { path: entry, source: content };
        snapshot = hashTriggerSnapshot(entry, [{ path: entry, source: content }]);
      } else {
        source = await loadTriggerSource(agentDir, entry, read);
        snapshot = source.program.hash;
      }
    }
    const manifest = manifestTrigger(spec, snapshot === undefined ? undefined : { kind: check && "inline" in check ? "inline" : "script", snapshot });
    const files = [...new Set([...Object.keys(program.sources), ...Object.keys(source?.program.sources ?? {})])];
    const cases = (source?.program.entry === inlineDriver ? path : source?.program.entry ?? python?.path)?.replace(/\.[^.]+$/u, ".cases.json");
    if (cases && (await read(cases).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    })) !== undefined) files.push(cases);
    if (python) files.push(python.path);
    triggers.push({ files, spec, manifest, ...(source ? { source } : {}), ...(python ? { python } : {}) });
  }
  return triggers;
}
