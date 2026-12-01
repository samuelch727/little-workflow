import { readFileSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import {
  providerDependency,
  renderAgentSource,
  resolveProvider,
  scaffoldAgent,
  scaffoldDependencyVersions,
} from "@little-stack/harness/scaffold";

type AddWorkflowOptions = {
  readonly workflowName: string;
  readonly dir?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly force?: boolean;
};

type AddHarnessOptions = {
  readonly agentName?: string;
  readonly workflowName?: string;
  readonly newWorkflowName?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly force?: boolean;
};

type LittleWorkflowManifest = {
  workflows?: Record<string, string>;
};

const DEFAULT_PROVIDER = "openai";
const PNPM_VERSION = "pnpm@10.27.0";
// The Local World event store's native binding; pnpm 10 skips dependency build scripts
// unless they are allow-listed, which leaves `require("better-sqlite3")` failing at run time.
const NATIVE_BUILD_DEPENDENCIES = ["better-sqlite3"];

export function workflowPackageVersion(): string {
  // src/cli/ and dist/cli/ both sit two levels below the package root.
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    readonly version: string;
  };
  return pkg.version;
}

export async function addWorkflowToProject(
  root: string,
  options: AddWorkflowOptions,
): Promise<string[]> {
  assertSafeWorkflowName(options.workflowName);
  const workflowRoot = resolve(root, options.dir ?? "workflows");
  assertWithinProject(root, workflowRoot, "Workflow directory");
  const workflowDir = join(workflowRoot, options.workflowName);
  assertWithinProject(root, workflowDir, "Workflow folder");
  if (!options.force) {
    await assertWorkflowSlotAvailable(root, options.workflowName, workflowDir);
  }
  await mkdir(join(workflowDir, "tools"), { recursive: true });
  const provider = resolveProvider(options.provider ?? DEFAULT_PROVIDER);
  const model = options.model ?? provider.defaultModel;
  const writes: ReadonlyArray<readonly [string, string]> = [
    [join(workflowDir, "workflow.ts"), workflowSource(options.workflowName, provider.id, model)],
    [join(workflowDir, "instructions.md"), workflowInstructions(options.workflowName)],
    [join(workflowDir, "tools", "echo.ts"), echoToolSource()],
  ];
  for (const [path, contents] of writes) {
    await writeFile(path, contents);
  }
  const manifestPath = await updateWorkflowManifest(root, options.workflowName, workflowDir);
  return [manifestPath, ...writes.map(([path]) => path)];
}

export async function addHarnessToWorkflowProject(
  root: string,
  options: AddHarnessOptions,
): Promise<string[]> {
  if (options.workflowName !== undefined && options.newWorkflowName !== undefined) {
    throw new Error("Choose either --workflow-name or --new-workflow, not both.");
  }
  const agentName = options.agentName ?? "support";
  assertSafeWorkflowName(agentName);
  const created: string[] = [];
  const workflowName = options.newWorkflowName ?? options.workflowName;
  if (workflowName === undefined) {
    throw new Error("A workflow name is required for harness scaffolding.");
  }
  assertSafeWorkflowName(workflowName);
  if (options.newWorkflowName !== undefined) {
    created.push(...await addWorkflowToProject(root, {
      workflowName: options.newWorkflowName,
      provider: options.provider ?? DEFAULT_PROVIDER,
      ...(options.model === undefined ? {} : { model: options.model }),
      force: options.force,
    }));
  } else {
    const manifest = await readManifest(root);
    if (manifest.workflows?.[workflowName] === undefined) {
      throw new Error(`Unknown workflow '${workflowName}' in little-workflow.json.`);
    }
  }

  const harnessMarker = join(root, "little-harness.json");
  const hasHarnessMarker = await exists(harnessMarker);
  if (!hasHarnessMarker) {
    await writeFile(harnessMarker, `${JSON.stringify({ agents: "agents" }, null, 2)}\n`);
    created.push(harnessMarker);
  }
  const agentsDir = await readHarnessAgentsDir(root);
  await mkdir(agentsDir, { recursive: true });
  const agentDir = join(agentsDir, agentName);
  if (options.force || !(await exists(agentDir))) {
    created.push(...await scaffoldAgent(agentsDir, agentName, {
      force: options.force ?? false,
      provider: options.provider ?? DEFAULT_PROVIDER,
      ...(options.model === undefined ? {} : { model: options.model }),
    }));
  }
  const shimPath = await writeWorkflowShim(root, agentsDir, agentName, workflowName, options.force ?? false);
  created.push(shimPath);
  await updatePackageJson(root, {
    provider: options.provider ?? DEFAULT_PROVIDER,
    workflowName,
    agentName,
  });
  return unique(created);
}

async function assertWorkflowSlotAvailable(root: string, workflowName: string, workflowDir: string): Promise<void> {
  if (await exists(workflowDir)) {
    throw new Error(`Workflow folder already exists: ${workflowDir} (use --force to overwrite)`);
  }
  const manifest = await readManifest(root);
  const existing = manifest.workflows?.[workflowName];
  const relativePath = `./${relative(root, workflowDir).split(/[\\/]+/u).join("/")}`;
  if (existing !== undefined && existing !== relativePath) {
    throw new Error(
      `Workflow '${workflowName}' is already registered at ${existing} (use --force to overwrite)`,
    );
  }
}

async function updatePackageJson(
  root: string,
  options: {
    readonly provider: string;
    readonly workflowName: string;
    readonly agentName: string;
  },
): Promise<string> {
  const packagePath = join(root, "package.json");
  const existing = await readJsonFile<Record<string, any>>(packagePath, {});
  const provider = resolveProvider(options.provider);
  const versions = scaffoldDependencyVersions();
  const dependencies = {
    ...(existing.dependencies ?? {}),
    "@little-stack/workflow": existing.dependencies?.["@little-stack/workflow"] ?? `^${workflowPackageVersion()}`,
    "@little-stack/harness": existing.dependencies?.["@little-stack/harness"] ?? versions.littleHarness,
    ai: existing.dependencies?.ai ?? versions.ai,
    zod: existing.dependencies?.zod ?? versions.zod,
  };
  const providerPackage = providerDependency(provider);
  if (providerPackage !== undefined) {
    dependencies[providerPackage[0]] ??= providerPackage[1];
  }
  const existingPnpm = existing.pnpm ?? {};
  const onlyBuiltDependencies = [
    ...new Set([...(existingPnpm.onlyBuiltDependencies ?? []), ...NATIVE_BUILD_DEPENDENCIES]),
  ];
  const scripts = {
    ...(existing.scripts ?? {}),
    "test:workflow": `little test ${options.workflowName} --input input.example.json`,
    "test:agent": `little-harness test ${options.agentName}`,
    typecheck: "tsc --noEmit",
  };
  const next = {
    name: existing.name ?? basename(root),
    type: existing.type ?? "module",
    private: existing.private ?? true,
    ...existing,
    scripts,
    dependencies,
    devDependencies: {
      ...(existing.devDependencies ?? {}),
      ...versions.devDependencies,
    },
    pnpm: { ...existingPnpm, onlyBuiltDependencies },
    packageManager: existing.packageManager ?? PNPM_VERSION,
  };
  await writeFile(packagePath, `${JSON.stringify(next, null, 2)}\n`);
  return packagePath;
}

async function updateWorkflowManifest(root: string, name: string, workflowDir: string): Promise<string> {
  const manifestPath = join(root, "little-workflow.json");
  const manifest = await readJsonFile<LittleWorkflowManifest>(manifestPath, {});
  const relativePath = `./${relative(root, workflowDir).split(/[\\/]+/u).join("/")}`;
  const next: LittleWorkflowManifest = {
    ...manifest,
    workflows: {
      ...(manifest.workflows ?? {}),
      [name]: relativePath,
    },
  };
  await writeFile(manifestPath, `${JSON.stringify(next, null, 2)}\n`);
  return manifestPath;
}

async function readManifest(root: string): Promise<LittleWorkflowManifest> {
  return readJsonFile(join(root, "little-workflow.json"), {});
}

async function readHarnessAgentsDir(root: string): Promise<string> {
  const marker = await readJsonFile<{ agents?: unknown }>(join(root, "little-harness.json"), {});
  const agents = typeof marker.agents === "string" && marker.agents.length > 0 ? marker.agents : "agents";
  const agentsDir = resolve(root, agents);
  assertWithinProject(root, agentsDir, "Harness agents directory");
  return agentsDir;
}

async function workflowDirFromManifest(root: string, workflowName: string): Promise<string> {
  const manifest = await readManifest(root);
  const manifestValue = manifest.workflows?.[workflowName];
  if (manifestValue === undefined) {
    throw new Error(`Unknown workflow '${workflowName}' in little-workflow.json.`);
  }
  const workflowDir = resolve(root, manifestValue);
  assertWithinProject(root, workflowDir, "Workflow manifest path");
  return workflowDir;
}

async function writeWorkflowShim(
  root: string,
  agentsDir: string,
  agentName: string,
  workflowName: string,
  force: boolean,
): Promise<string> {
  const shimDir = join(agentsDir, agentName, "workflows");
  await mkdir(shimDir, { recursive: true });
  const shimPath = join(shimDir, `${workflowName}.ts`);
  if (!force && await exists(shimPath)) {
    throw new Error(`Workflow shim already exists: ${shimPath} (use --force to overwrite)`);
  }
  const workflowDir = await workflowDirFromManifest(root, workflowName);
  const workflowUrl = relative(dirname(shimPath), workflowDir).split(/[\\/]+/u).join("/");
  await writeFile(shimPath, `import { loadWorkflow } from "@little-stack/workflow";

export default await loadWorkflow(
  new URL("${workflowUrl}", import.meta.url),
  {
    executionMode: "durable",
    allowUntypedInput: true,
  },
);
`);
  return shimPath;
}

async function readJsonFile<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function workflowSource(workflowName: string, providerId: string, modelId: string): string {
  const provider = resolveProvider(providerId);
  const id = workflowName.replace(/-/gu, ".");
  return `import { defineWorkflow } from "@little-stack/workflow";
import { ${provider.exportName} } from "${provider.importModule}";
import { z } from "zod";

export default defineWorkflow({
  id: ${JSON.stringify(id)},
  description: ${JSON.stringify(`Starter workflow for ${workflowName}.`)},
  input: z.object({ value: z.string() }),
  model: ${provider.exportName}(${JSON.stringify(modelId)}),
  // tools/echo.ts in this folder supplies the echo tool.
  tools: ["echo"],
  // A fixed plan runs as written, without a model call. Delete \`plan\` to let a planner draft
  // the steps with \`model\` and the instructions in instructions.md.
  plan: {
    steps: [
      {
        id: "echo",
        uses: "tool.call",
        with: { tool: "echo", args: {} },
        output: { mode: "json", schema: true },
      },
    ],
  },
});
`;
}

function workflowInstructions(workflowName: string): string {
  return `You are running the ${workflowName} workflow.

Replace this file with task-specific planning instructions.
`;
}

function echoToolSource(): string {
  return `export default {
  description: "Return a small starter response.",
  inputSchema: true,
  execute: async () => ({ ok: true }),
};
`;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function assertSafeWorkflowName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(name) || name.includes("..") || name.includes("/") || name.includes("\\")) {
    throw new Error(`Invalid workflow or agent name: ${name}`);
  }
}

function assertWithinProject(root: string, path: string, label: string): void {
  const absoluteRoot = resolve(root);
  const absolutePath = resolve(path);
  const prefix = absoluteRoot.endsWith("/") ? absoluteRoot : `${absoluteRoot}/`;
  if (absolutePath !== absoluteRoot && !absolutePath.startsWith(prefix)) {
    throw new Error(`${label} escapes the project root: ${path}`);
  }
}
