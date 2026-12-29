import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parse, type ParseError } from "jsonc-parser";
import semver from "semver";
import { providerDependency, resolveModelChoice, resolveProvider, scaffoldAgent, scaffoldDependencyVersions } from "@little-stack/harness/scaffold";
import { agentSource, demoModelSource, liveModelSource, localAgentSource, nextFiles, PULLED_MODELS_DIR, smokeSource, starterWorkflowSource, STARTER_WORKFLOW } from "./setup-templates.js";
import { isFrameworkTemplate, readTemplateFiles, selectTemplate, VERSION_SENTINEL, type BundledTemplate, type FrameworkTemplateName } from "./bundled-templates.js";
import { digest, readContent, readText, STATE, type SetupPlan } from "./setup-transaction.js";

/** What `planSetup` takes. Every field is optional; the defaults match the create CLI. */
export type SetupOptions = {
  /** Framework template or bundled use-case template name. */
  template?: string;
  /** A Harness provider catalog id for the live model. Default `openai`. */
  provider?: string;
  /** The live model id. Default: the provider's catalog choice. */
  model?: string;
  /** Wire the durable, keyless starter workflow into the agent. Default `false`. */
  workflow?: boolean;
  /** Omit the deployed model; local entrypoints inject their own demo model. */
  littledb?: boolean;
  /** Default: project lockfile or `packageManager` field. New projects fall back to the invoking package manager, then npm. Existing apps fall back to npm. */
  packageManager?: "npm" | "pnpm" | "yarn";
  /** Chat route for the Next templates. Default `api/little/chat`. */
  route?: string;
  /** Chat page for the Next templates. Default `little`. */
  page?: string;
};
/** The options a plan was made with, defaults filled in. */
type FrameworkSetupOptions = Omit<SetupOptions, "template"> & { template?: FrameworkTemplateName };
type ResolvedFrameworkOptions = Required<FrameworkSetupOptions> & { agent?: string };
type ResolvedUseCaseOptions = { template: string; packageManager: PackageManager };
export type ResolvedSetupOptions = ResolvedFrameworkOptions | ResolvedUseCaseOptions;
type ProjectPlan<Options = ResolvedSetupOptions> = SetupPlan & { options: Options };
export const SETUP_DEFAULTS = {
  template: "node",
  provider: "openai",
  workflow: false,
  littledb: false,
  route: "api/little/chat",
  page: "little",
} as const satisfies SetupOptions;
type Json = Record<string, any>;
type SetupState<Options> = { schema: 1; options: Options; hashes: Record<string, string> };
type FrameworkStateOptions = Omit<ResolvedFrameworkOptions, "littledb"> & { littledb?: boolean };
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
export const ownVersion = () => (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
const LOCKS = { npm: "package-lock.json", pnpm: "pnpm-lock.yaml", yarn: "yarn.lock" } as const;

async function readObject(root: string, path: string, jsonc = false): Promise<Json | undefined> {
  const text = await readText(root, path);
  if (text === null) return undefined;
  let value: unknown;
  if (jsonc) {
    const errors: ParseError[] = [];
    value = parse(text, errors, { allowTrailingComma: true });
    if (errors.length) throw new Error(`Invalid JSON/JSONC: ${path}`);
  } else {
    try { value = JSON.parse(text); } catch { throw new Error(`Invalid JSON: ${path}`); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Expected JSON object: ${path}`);
  return value as Json;
}
async function isDir(root: string, path: string): Promise<boolean> {
  try { return (await stat(join(root, path))).isDirectory(); } catch { return false; }
}
type PackageManager = NonNullable<SetupOptions["packageManager"]>;

export function invokingPackageManager(): PackageManager {
  const manager = process.env.npm_config_user_agent?.split("/")[0];
  return manager === "pnpm" || manager === "yarn" ? manager : "npm";
}

async function detectPackageManager(root: string, pkg: Json, fallback: PackageManager, requested?: PackageManager): Promise<PackageManager> {
  const locks: string[] = [];
  for (const [manager, path] of Object.entries(LOCKS)) if (await readText(root, path) !== null) locks.push(manager);
  if (await readText(root, "npm-shrinkwrap.json") !== null && !locks.includes("npm")) locks.push("npm");
  if (locks.length > 1) throw new Error(`Multiple lockfiles (${locks.join(", ")}); resolve the package-manager conflict first.`);
  const declared = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : undefined;
  if (declared && !["npm", "pnpm", "yarn"].includes(declared)) throw new Error(`Unsupported packageManager: ${pkg.packageManager}`);
  if (locks[0] && declared && locks[0] !== declared) throw new Error("packageManager disagrees with the lockfile.");
  const detected = locks[0] ?? declared;
  if (requested && detected && requested !== detected) throw new Error(`Use ${detected}: --package-manager ${requested} conflicts with this project.`);
  return (requested ?? detected ?? fallback) as PackageManager;
}

type PullInput = { name: string; load: () => Promise<ReadonlyMap<string, Uint8Array>> };

export function planSetup(root: string, options?: FrameworkSetupOptions): Promise<ProjectPlan<ResolvedFrameworkOptions>>;
export function planSetup(root: string, options: SetupOptions): Promise<ProjectPlan>;
export async function planSetup(root: string, options: SetupOptions = {}): Promise<ProjectPlan> {
  const bundled = await selectTemplate(options.template ?? SETUP_DEFAULTS.template);
  return planSetupProject(root, options, undefined, bundled);
}

export function useCaseOptions(template: BundledTemplate, requested: SetupOptions, extra: string[] = []): void {
  const frameworkOptions = ["workflow", "route", "page", "provider", "model", "littledb"] as const;
  const invalid = [...frameworkOptions.filter(key => requested[key] !== undefined).map(key => `--${key}`), ...extra];
  if (invalid.length) throw new Error(`Template ${template.metadata.name} does not support ${invalid.join(", ")}.`);
}

async function readSetupState<Options>(root: string): Promise<SetupState<Options> | undefined> {
  const state = await readObject(root, STATE) as SetupState<Options> | undefined;
  if (state && (state.schema !== 1 || !state.options || !state.hashes)) throw new Error(`Invalid ${STATE}.`);
  if (await readText(root, ".little/setup-transaction.json") !== null) throw new Error(`Interrupted setup detected. Inspect ${root}/.little/setup-transaction.json, then run npm create @little-stack@alpha '${root.replaceAll("'", "'\\''")}' -- --rollback.`);
  return state;
}

async function assertEmptyTarget(root: string, message: string) {
  let entries: string[] = [];
  try { entries = await readdir(root); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  // A process can exit after creating the recovery directory but before the first journal write.
  if (entries.length === 1 && entries[0] === ".little" && (await readdir(join(root, ".little"))).length === 0) return;
  if (entries.length) throw new Error(message);
}

const projectName = (root: string) => basename(root).toLowerCase().replace(/[^a-z0-9._-]/g, "-");

async function planUseCase(root: string, requested: SetupOptions, template: BundledTemplate): Promise<ProjectPlan<ResolvedUseCaseOptions>> {
  useCaseOptions(template, requested);
  const oldState = await readSetupState<ResolvedUseCaseOptions>(root);
  if (!oldState) await assertEmptyTarget(root, "New-project target must be empty. Choose an empty directory for a use-case template.");
  const files = await readTemplateFiles(template);
  const source = files.get("package.json");
  if (!source) throw new Error(`${template.metadata.name}: template is missing package.json.`);
  let pkg: unknown;
  try { pkg = JSON.parse(source.toString("utf8")); } catch { throw new Error("Invalid template package.json."); }
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) throw new Error("Expected a template package.json object.");
  const manifest = pkg as Json;
  if (manifest.workspaces || files.has("pnpm-workspace.yaml")) throw new Error("Use-case templates must be standalone projects without a workspace.");
  const version = ownVersion();
  for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    const entries: unknown = manifest[section];
    if (entries === undefined) continue;
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) throw new Error(`Template package.json ${section} must be an object.`);
    for (const [name, range] of Object.entries(entries)) {
      if (typeof range !== "string" || /^(?:workspace|catalog|link|file):/.test(range)) {
        throw new Error(`Template dependency ${name} must use a standalone dependency spec.`);
      }
      if (name.startsWith("@little-stack/")) {
        if (range !== VERSION_SENTINEL) throw new Error(`Template dependency ${name} must use ${VERSION_SENTINEL}.`);
        manifest[section][name] = version;
      }
    }
  }
  const savedManager = oldState?.options.packageManager;
  const fallback = savedManager && Object.hasOwn(LOCKS, savedManager) ? savedManager : invokingPackageManager();
  const packageManager = await detectPackageManager(root, manifest, fallback, requested.packageManager);
  const options = { template: template.metadata.name, packageManager };
  if (oldState && JSON.stringify(oldState.options) !== JSON.stringify(options)) {
    throw new Error("Setup options differ from the previous run. Keep its template and package manager; generated files are never replaced implicitly.");
  }
  manifest.name = projectName(root);
  const packageAfter = json(manifest);
  if (packageAfter.includes(VERSION_SENTINEL)) throw new Error(`Unresolved ${VERSION_SENTINEL} in template package.json.`);
  const plan: ProjectPlan<ResolvedUseCaseOptions> = { root, options, files: [], conflicts: [], warnings: [] };
  const native = template.metadata.nativeBuild?.join(", ");
  plan.warnings.push("All installs disable lifecycle scripts. Verification uses the template's keyless command.");
  if (native) plan.warnings.push(`Installing this template requires --allow-native-build for ${native}.`);

  const hashes: Record<string, string> = Object.create(null);
  for (const [path, bytes] of files) {
    if (path === STATE || path === ".little/setup-transaction.json") throw new Error(`Template uses a reserved setup path: ${path}.`);
    if (path === "package.json") {
      const before = await readText(root, path);
      hashes[path] = digest(packageAfter);
      if (before === null) plan.files.push({ path, before, after: packageAfter });
      else if (before !== packageAfter) plan.conflicts.push(`${path}: generated file was edited or its template changed.`);
    } else {
      const before = await readContent(root, path, "base64");
      const after = bytes.toString("base64");
      hashes[path] = digest(bytes);
      if (before === null) plan.files.push({ path, before, after, encoding: "base64" });
      else if (before !== after) plan.conflicts.push(`${path}: generated file was edited or its template changed.`);
    }
  }
  const stateAfter = json({ schema: 1, options, hashes });
  const stateBefore = await readText(root, STATE);
  if (stateBefore !== stateAfter) plan.files.push({ path: STATE, before: stateBefore, after: stateAfter });
  return plan;
}

/** Internal CLI planning with a verified pull, kept out of the public scaffold entry point. */
export async function planSetupProject(rootInput: string, requested: SetupOptions, pull?: PullInput, bundled?: BundledTemplate): Promise<ProjectPlan> {
  const root = resolve(rootInput);
  if (Number(process.versions.node.split(".")[0]) < 22) throw new Error("@little-stack/create requires Node.js >=22.");
  if (bundled) return planUseCase(root, requested, bundled);
  const template = requested.template ?? SETUP_DEFAULTS.template;
  if (!isFrameworkTemplate(template)) throw new Error(`Bundled template was not loaded: ${template}.`);
  const input = {
    template,
    provider: requested.provider ?? SETUP_DEFAULTS.provider,
    workflow: requested.workflow ?? SETUP_DEFAULTS.workflow,
    littledb: pull !== undefined || (requested.littledb ?? false),
    route: requested.route ?? SETUP_DEFAULTS.route,
    page: requested.page ?? SETUP_DEFAULTS.page,
    ...(requested.model === undefined ? {} : { model: requested.model }),
    ...(requested.packageManager === undefined ? {} : { packageManager: requested.packageManager }),
  };
  if (!/^(api\/)[a-zA-Z0-9_/-]+$/.test(input.route) || input.route.split("/").some(x => !x || x === "." || x === "..")) throw new Error("--route must be a plain App Router path such as api/little/chat.");
  if (!/^[a-zA-Z0-9_/-]+$/.test(input.page) || input.page.split("/").some(x => !x || x === "." || x === "..")) throw new Error("--page must be a plain App Router path such as little.");
  const oldState = await readSetupState<FrameworkStateOptions>(root);
  let pkg = await readObject(root, "package.json");
  const existing = input.template.startsWith("existing-");
  const isNext = input.template === "next" || input.template === "existing-next";
  if (existing && !pkg) throw new Error("Existing-project mode needs package.json at the project root.");
  if (!existing && !oldState) await assertEmptyTarget(root, "New-project target must be empty. Use --template existing-node for a Node.js app or --template existing-next for a Next.js app.");
  pkg ??= { name: projectName(root), private: true, type: "module", engines: { node: ">=22" } };
  for (const field of ["scripts", "dependencies", "devDependencies", "peerDependencies", "engines"]) {
    if (pkg[field] !== undefined && (!pkg[field] || typeof pkg[field] !== "object" || Array.isArray(pkg[field]))) throw new Error(`package.json ${field} must be an object.`);
  }
  const packageManager = await detectPackageManager(root, pkg, existing ? "npm" : invokingPackageManager(), input.packageManager);
  const options: ResolvedFrameworkOptions = { template: input.template, provider: input.provider, model: resolveModelChoice(input.provider, input.model), workflow: input.workflow, littledb: input.littledb, packageManager, route: input.route, page: input.page, ...(pull && { agent: pull.name }) };
  // Pre-LittleDB setup states omit this flag. Preserve that representation for local mode.
  const savedOptions = (value: FrameworkStateOptions) => {
    const { littledb, ...rest } = value;
    return littledb ? { ...rest, littledb: true } : rest;
  };
  if (oldState && JSON.stringify(savedOptions(oldState.options)) !== JSON.stringify(savedOptions(options))) {
    const oldLocal = { ...oldState.options, littledb: false };
    const newLocal = { ...options, littledb: false };
    if (JSON.stringify(savedOptions(oldLocal)) === JSON.stringify(savedOptions(newLocal))) {
      throw new Error(`This project was set up ${oldState.options.littledb ? "with" : "without"} --littledb; setup never replaces generated files to switch modes. Follow the by-hand steps in LITTLE.md and https://little-stack.dev/docs/get-started/setup#move-a-little-project-to-littledbs-model.`);
    }
    throw new Error("Setup options differ from the previous run. Keep its template/provider/workflow/paths or integrate changes manually; generated files are never replaced implicitly.");
  }
  const plan: ProjectPlan<ResolvedFrameworkOptions> = { root, files: [], conflicts: [], warnings: [], options };
  const desired: Record<string, string> = {};
  const versions = scaffoldDependencyVersions();
  const provider = resolveProvider(options.provider);
  const version = ownVersion();
  const dependencies: Record<string, string> = { "@little-stack/harness": version, ai: versions.ai, zod: versions.zod };
  if (pull) dependencies["@little-stack/littledb"] = version;
  if (options.workflow) dependencies["@little-stack/workflow"] = version;
  const providerPkg = providerDependency(provider);
  if (providerPkg) dependencies[providerPkg[0]] = providerPkg[1];
  const dev = { ...versions.devDependencies };
  let app = "src/app";
  let agents = isNext ? "src/agents" : "agents";
  if (isNext) {
    dependencies["@ai-sdk/react"] = "^4.0.129";
    dependencies["server-only"] = "^0.0.1";
    if (existing) {
      const next = pkg.dependencies?.next ?? pkg.devDependencies?.next;
      if (typeof next !== "string" || !semver.subset(next, ">=15 <17")) throw new Error("Existing mode supports Next.js 15/16 App Router. Resolve its Next version explicitly first.");
      const src = await isDir(root, "src/app"), plain = await isDir(root, "app");
      if (src === plain) throw new Error("Expected exactly one App Router directory: app/ or src/app/.");
      app = src ? "src/app" : "app";
      agents = src ? "src/agents" : "agents";
      if (!await readText(root, "tsconfig.json")) throw new Error("Existing mode requires a TypeScript Next.js app (tsconfig.json).");
      const tsconfig = await readObject(root, "tsconfig.json", true);
      if (String(tsconfig?.compilerOptions?.moduleResolution ?? "").toLowerCase() !== "bundler") {
        plan.conflicts.push('tsconfig.json: this alpha requires explicit compilerOptions.moduleResolution "bundler" for Next and AI SDK package exports. Review your TypeScript configuration first; setup never rewrites it.');
      }
      plan.warnings.push(`App Router: ${app}; aliases: ${Object.keys(tsconfig?.compilerOptions?.paths ?? {}).join(", ") || "none"}. Generated imports are relative.`);
      const react = pkg.dependencies?.react ?? pkg.devDependencies?.react;
      if (!react || !semver.subset(react, ">=18 <20")) throw new Error("Existing Next app needs a compatible React 18/19 range.");
    } else {
      dependencies.next = "^16.3.8";
      dependencies.react = "^19.2.7";
      dependencies["react-dom"] = "^19.2.7";
      dev["@types/react"] = "^19.2.0";
      dev["@types/react-dom"] = "^19.2.0";
      desired[`${app}/layout.tsx`] = 'import type { ReactNode } from "react";\nexport default function RootLayout({ children }: { children: ReactNode }) { return <html lang="en"><body>{children}</body></html>; }\n';
      desired[`${app}/page.tsx`] = `import Link from "next/link";\nexport default function Home() { return <main><h1>Little</h1><Link href="/${options.page}">Open keyless chat</Link></main>; }\n`;
      // Preserve arbitrary existing configs: only the fresh template owns a Next config.
      desired["next.config.ts"] = 'import type { NextConfig } from "next";\nconst config: NextConfig = { serverExternalPackages: ["@little-stack/harness", "@little-stack/workflow", "better-sqlite3"] };\nexport default config;\n';
      pkg.scripts = { dev: "next dev", build: "next build", start: "next start", ...pkg.scripts };
    }
    if (existing) {
      for (const [folder, name] of [[options.route, "route"], [options.page, "page"]]) {
        for (const ext of ["js", "jsx", "tsx", "ts"]) {
          const candidate = `${app}/${folder}/${name}.${ext}`;
          if (candidate === `${app}/${options.route}/route.ts` || candidate === `${app}/${options.page}/page.tsx`) continue;
          if (await readText(root, candidate) !== null) plan.conflicts.push(`${candidate}: existing route/page conflicts with generated ${name}. Choose a different path.`);
        }
        const opposite = name === "route" ? "page" : "route";
        for (const ext of ["js", "jsx", "tsx", "ts"]) {
          const candidate = `${app}/${folder}/${opposite}.${ext}`;
          if (await readText(root, candidate) !== null) plan.conflicts.push(`${candidate}: Next does not allow a page and route in the same segment.`);
        }
      }
    }
    const files = nextFiles(app, agents, options.route, options.page, options.littledb, pull?.name, options.workflow);
    if (existing) delete files["next-env.d.ts"];
    Object.assign(desired, files);
  }
  if (pkg.engines?.node && !semver.satisfies(process.versions.node, pkg.engines.node)) throw new Error(`Current Node ${process.versions.node} does not satisfy project engines.node ${pkg.engines.node}.`);
  for (const [name, range] of Object.entries(dependencies)) {
    const prior = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name] ?? pkg.peerDependencies?.[name];
    if (prior) {
      if (typeof prior !== "string" || !semver.validRange(prior) || !semver.subset(prior, range, { includePrerelease: true })) {
        plan.conflicts.push(`Dependency ${name}: existing ${String(prior)}; required ${range}. Resolve explicitly; setup never upgrades existing dependencies.`);
      }
    } else pkg.dependencies = { ...pkg.dependencies, [name]: range };
  }
  for (const [name, range] of Object.entries(dev)) {
    if (!pkg.dependencies?.[name] && !pkg.devDependencies?.[name]) pkg.devDependencies = { ...pkg.devDependencies, [name]: range };
  }
  const agentDir = `${agents}/${pull?.name ?? "support"}`;
  pkg.scripts = { ...pkg.scripts };
  for (const [name, command] of Object.entries({ "little:smoke": "tsx scripts/little-smoke.mts", "little:agent": options.littledb ? "tsx scripts/little-agent.mts" : "little-harness test support", "little:typecheck": "tsc --noEmit -p tsconfig.little.json", ...(pull && { "little:deploy": `littledb deploy ${agentDir}` }) })) {
    if (pkg.scripts[name] !== undefined && pkg.scripts[name] !== command) plan.conflicts.push(`Script ${name} already exists. Rename it or integrate the generated command manually.`);
    else pkg.scripts[name] = command;
  }
  if (options.workflow && packageManager === "pnpm") {
    // No workspace/YAML edits or policy broadening. The exact package is an explicit install flag.
    plan.warnings.push("Workflow install needs --allow-native-build to compile only better-sqlite3; all other lifecycle scripts remain disabled.");
  }
  if (!existing && !pkg.packageManager) pkg.packageManager = { npm: "npm@10.9.8", pnpm: "pnpm@10.27.0", yarn: "yarn@1.22.22" }[packageManager];
  desired["package.json"] = json(pkg);
  const harness = await readObject(root, "little-harness.json");
  if (harness?.agents !== undefined && harness.agents !== agents) plan.conflicts.push(`little-harness.json already points to ${harness.agents}; expected ${agents}.`);
  desired["little-harness.json"] = json({ ...harness, agents });
  if (pull) {
    desired[`${PULLED_MODELS_DIR}/demo-model.ts`] = demoModelSource(options.workflow);
    desired[`${PULLED_MODELS_DIR}/live-model.ts`] = liveModelSource(options.provider, options.model);
    if (options.workflow) desired[`${agentDir}/workflows/${STARTER_WORKFLOW}/workflow.ts`] = starterWorkflowSource();
  } else {
    if (input.template === "existing-node") desired[`${agents}/support/package.json`] = json({ private: true, type: "module" });
    const staging = await mkdtemp(join(tmpdir(), "little-setup-"));
    try {
      await scaffoldAgent(staging, "support", { provider: options.provider, model: options.model });
      desired[`${agents}/support/instructions.md`] = (await readText(staging, "support/instructions.md"))!;
      desired[`${agents}/support/skills/answer-clearly/SKILL.md`] = (await readText(staging, "support/skills/answer-clearly/SKILL.md"))!;
      desired[`${agents}/support/tools/echo.ts`] = (await readText(staging, "support/tools/echo.ts"))!;
    } finally { await rm(staging, { recursive: true, force: true }); }
    for (const [path, text] of Object.entries(agentSource(options.provider, options.model, options.workflow, options.littledb))) desired[`${agents}/support/${path}`] = text;
  }
  desired["scripts/little-smoke.mts"] = smokeSource(agents, options.workflow, options.littledb, pull?.name);
  if (options.littledb) desired["scripts/little-agent.mts"] = localAgentSource(agents, pull?.name, options.workflow);
  desired["tsconfig.little.json"] = json({
    ...(existing && isNext ? { extends: "./tsconfig.json" } : {}),
    compilerOptions: { target: "ES2022", module: input.template === "node" ? "NodeNext" : "ESNext", moduleResolution: input.template === "node" ? "NodeNext" : "Bundler", strict: true, allowImportingTsExtensions: true, types: ["node"], skipLibCheck: true, esModuleInterop: true, noEmit: true, ...(!isNext ? {} : { jsx: "react-jsx" }) },
    include: [`${agents}/**/*.ts`, ...(pull ? [`${PULLED_MODELS_DIR}/*.ts`] : []), "scripts/little-smoke.mts", ...(options.littledb ? ["scripts/little-agent.mts"] : []), ...(!isNext ? [] : [`${app}/${options.route}/route.ts`, `${app}/${options.page}/**/*`, "next-env.d.ts"])], exclude: ["node_modules"],
  });
  if (!existing) desired["tsconfig.json"] = json({ extends: "./tsconfig.little.json", compilerOptions: { ...(input.template === "node" ? {} : { plugins: [{ name: "next" }], isolatedModules: true, resolveJsonModule: true }) }, include: ["**/*.ts", "**/*.tsx", "**/*.mts", ".next/types/**/*.ts"], exclude: ["node_modules"] });
  const ignore = await readText(root, ".gitignore") ?? "";
  const ignores = ["node_modules/", ".next/", ".little-harness/", ".little-workflow/", ".little/setup-transaction.json", ".env", ".env.local"];
  desired[".gitignore"] = ignore + (ignore && !ignore.endsWith("\n") ? "\n" : "") + ignores.filter(x => !ignore.split(/\r?\n/).includes(x)).map(x => `${x}\n`).join("");
  const envVars = provider.envVars ?? [provider.apiKeyEnvVar];
  desired[".env.little.example"] = `# Keyless by default. Explicit LITTLE_DEMO=0 enables real calls and charges.\nLITTLE_DEMO=1\n${envVars.map(x => `# ${x}=`).join("\n")}\n`;
  desired["LITTLE.md"] = `# Little project\n\nNode.js 22+, AI SDK 7. Created with @little-stack/create ${version}.\n\nRun \`${packageManager} run little:smoke\` for a deterministic keyless Harness${options.workflow ? ' + durable Workflow' : ''} test. Run \`${packageManager} run little:agent\` to chat in the terminal using the same agent module.${isNext ? ` Run \`${packageManager} run dev\` and open /${options.page} for useChatUI (an app-local wrapper over AI SDK useChat).` : ''}\n\nProvider: ${options.provider}; model: ${options.model}. Copy values from .env.little.example into your environment${pull ? ". CLI sign-in stays in the LittleDB CLI configuration." : "; setup never reads or writes credentials."} Set LITTLE_DEMO=0 yourself to opt into real model calls. Next reads .env.local; terminal scripts need exported environment values.\n\nAgent definitions: ${agentDir}. Shared by CLI and web; Next's server-only initializer is outside agent.ts.${options.workflow ? ` The ${STARTER_WORKFLOW} workflow (workflows/${STARTER_WORKFLOW}) is wired into ${pull ? "the local runners" : "the agent"} as the ${STARTER_WORKFLOW} tool; the keyless model calls it, and smoke also runs it directly. It runs a fixed plan, so it needs no model. Replace the plan and its tool with your own steps, or swap \`plan\` for \`model\` to let a planner draft them. Its definition identity comes from its source files, so an edit is a new definition; there is no identity to bump by hand.` : ''}\n\nLocal persistence in .little-harness/ and .little-workflow/ assumes one local process and filesystem. This is not hosted or multi-tenant storage. The sample web API has no login, ignores browser userId/session ids, and chooses a fresh session per request. It refuses production live chat until you implement server-verified authentication and authorization. LITTLE_DEMO=1 explicitly enables keyless production smoke only. Add rate limits and a suitable durable host before deployment.\n\nExisting routes, scripts, configs, aliases, and env are preserved. Relative imports avoid alias assumptions. The server-only wrapper uses native Node loading from the project root for Little packages and shared definitions, avoiding bundling filesystem/native runtime internals. Keep the definitions present on disk. Setup does not rewrite your config.\n\nLittleDB mode lets a deployed project select the agent model. Local chat and smoke tests use the included keyless demo model. ${pull ? "Deploy uses the current LittleDB CLI sign-in." : "Sign-in and deployment are separate steps."}\n\n${pull ? "Edited generated files become conflicts." : "Rerun with identical options for a no-op. Edited generated files become conflicts."} Use --plan to preview. On an interrupted generation, inspect .little/setup-transaction.json and run \`npm create @little-stack@alpha -- --here --rollback\` from the project directory; only unchanged CLI-written bytes are restored. Dependency installs can leave node_modules/cache/lockfiles, which rollback preserves.\n`;
  if (pull) desired["LITTLE.md"] += `
## LittleDB agent

The local runner and smoke load the pulled instructions from \`${agentDir}/instructions.md\`. LittleDB chooses the deployed model.

Run \`${packageManager} run little:deploy\` to deploy this folder. The deployment uses your current LittleDB CLI sign-in. To refresh production files in an existing checkout, review your local edits and run \`littledb pull ${pull.name} ${agentDir} --force\`. This can overwrite pulled files. For a standard production deployment it also restores the agent folder's \`package.json\` and \`.gitignore\`. You can delete those two files and use the project-level files. After your code becomes production, use pull to refresh this project.
`;
  else desired["LITTLE.md"] += `
## Model mode and manual migration

Current mode: ${options.littledb ? "LittleDB project-selected model. agent.ts intentionally has no model. Use little:agent for local chat, not little-harness test support (which requires a model)." : "Local model selection in agent.ts; the keyless demo is the default, LITTLE_DEMO=0 opts into live-model.ts."}

Setup never switches an existing project's model mode or replaces edited generated files. Follow the [Move a Little project to LittleDB’s model](https://little-stack.dev/docs/get-started/setup#move-a-little-project-to-littledbs-model) guide for the complete by-hand edits in both directions. Keep setup state; it records the original generation, not subsequent manual edits.

To move to LittleDB: remove the demo-model import, the const model selection, and the model property from agent.ts. After loadHarness in scripts/little-smoke.mts add harness.config.model = (await import("../${agents}/support/demo-model.ts")).demoModel. Add the documented scripts/little-agent.mts local runner and set little:agent to "tsx scripts/little-agent.mts"; include that filename in tsconfig.little.json. For Next, add the documented local model injection to ${agents}/server.ts, outside the deployable agent.

To return to local model selection: restore the demo-model import, const model = process.env.LITTLE_DEMO === "0" ? (await import("./live-model${isNext ? "" : ".ts"}")).model : demoModel, and model property in agent.ts. Remove the smoke and Next-wrapper overrides, restore little:agent to "little-harness test support", and remove the now-unused scripts/little-agent.mts and its tsconfig include. These are manual edits, not a rerun with different flags. Re-run little:typecheck and little:smoke after either change.

instructions.md is the agent's system prompt when agent.ts omits system; write only instructions intended for the model there. A system field in agent.ts takes precedence. Neither mode installs, logs in to, or deploys LittleDB.
`;
  if (isNext) {
    const agentName = pull?.name ?? "support";
    desired["LITTLE.md"] += `
## Connect the browser to a deployed agent

The generated page calls your local Next route. A new LittleDB agent requires a signed user and starts with an empty allowed-origin list. Try a deployed branch with \`littledb chat ${agentName} --branch <branch>\` using your developer sign-in.

If you switch the page to call LittleDB directly, set its exact browser origin, including the scheme and any port. Replace the example with your site's origin and [supply a signed user token from your server](https://little-stack.dev/docs/littledb/managed-agents/website#3-sign-the-person-on-your-server).

\`\`\`sh
littledb settings set ${agentName} --users signed --allowed-origins '["http://localhost:3000"]'
\`\`\`

For an intentionally anonymous demo, choose \`--users anonymous\` explicitly and keep the same exact origin. These settings require project write permission.
`;
  }

  if (isNext) {
    // Next source uses extensionless TS imports so the user's root tsconfig needs
    // no allowImportingTsExtensions edit. jiti/tsx resolve the same shared modules.
    for (const [path, text] of Object.entries(desired)) {
      if (path.endsWith(".ts") || path.endsWith(".tsx")) desired[path] = text.replace(/(from\s+|import\()\s*("[.][^"]*)\.ts"/g, '$1$2"');
    }
  }
  if (options.workflow) {
    const manifest = await readObject(root, "little-workflow.json");
    if (manifest?.workflows !== undefined && (!manifest.workflows || typeof manifest.workflows !== "object" || Array.isArray(manifest.workflows))) throw new Error("little-workflow.json workflows must be an object.");
    const path = `./${agentDir}/workflows/${STARTER_WORKFLOW}`;
    if (manifest?.workflows?.[STARTER_WORKFLOW] && manifest.workflows[STARTER_WORKFLOW] !== path) plan.conflicts.push(`Workflow manifest already registers ${STARTER_WORKFLOW} elsewhere.`);
    desired["little-workflow.json"] = json({ ...manifest, workflows: { ...manifest?.workflows, [STARTER_WORKFLOW]: path } });
  }
  try {
    const dirty = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (dirty) plan.warnings.push("Git tree has uncommitted work. Review the preview; only listed files are changed.");
  } catch { /* new/unversioned directory */ }
  plan.warnings.push("All installs disable lifecycle scripts. Native Workflow build needs explicit --allow-native-build. No keys, paid provisioning, model charges, or deployment during setup/verify.");
  const hashes: Record<string, string> = {};
  const mergeFiles = ["package.json", ".gitignore", "little-harness.json", "little-workflow.json"];
  for (const [path, after] of Object.entries(desired)) {
    const before = await readText(root, path);
    hashes[path] = digest(after);
    if (before === after) continue;
    if (before !== null && !mergeFiles.includes(path)) {
      plan.conflicts.push(`${path}: ${oldState?.hashes[path] ? 'generated file was edited or its template changed' : 'file already exists'}. Choose another --route/--page or move it yourself.`);
    } else plan.files.push({ path, before, after });
  }
  if (pull) {
    // A name can be valid in LittleDB and still collide with a generated path.
    const agentPath = agentDir.toLowerCase();
    if (Object.keys(desired).some(path => agentPath === path.toLowerCase() || agentPath.startsWith(path.toLowerCase() + "/"))) {
      plan.conflicts.push(`${agentDir}: agent directory conflicts with a scaffold file.`);
    }
    for (const [file, bytes] of await pull.load()) {
      const path = `${agentDir}/${file}`;
      const before = await readContent(root, path, "base64");
      const after = Buffer.from(bytes).toString("base64");
      hashes[path] = digest(bytes);
      if (before === after) continue;
      if (before !== null) plan.conflicts.push(`${path}: file already exists with different contents. Use littledb pull to refresh an existing project.`);
      else plan.files.push({ path, before, after, encoding: "base64" });
    }
  }
  const stateAfter = json({ schema: 1, options: savedOptions(options), hashes });
  const stateBefore = await readText(root, STATE);
  if (stateBefore !== stateAfter) plan.files.push({ path: STATE, before: stateBefore, after: stateAfter });
  return plan;
}
