import { relative, resolve, sep } from "node:path";
import { checkDirectoryName } from "../source.js";
import type { BuildOptions, BuildResult, Plugin } from "esbuild";
import {
  sharedModules,
  workerdBuildOptions,
  workerdBuiltins,
  workerdJustBash,
  workerdStubs,
  workerdWorkflowStorage,
} from "./plugins.js";

export type AgentEntry = {
  agent: string;
  tools: readonly { name: string; file: string }[];
  workflows: readonly string[];
  schedules: readonly { name: string; file: string }[];
  triggers?: Readonly<Record<string, Omit<import("@little-stack/harness/compiler").DeveloperTrigger, "files">>>;
  skills: readonly ({ name: string; module: string } | { name: string; files: Readonly<Record<string, string>> })[];
  instructions: string;
};

/** What esbuild calls the generated entry. */
export const ENTRY_FILE = "little-agent-entry.js";

/** Generate the entry from discovered sources without importing any of the agent's code. */
export async function agentEntry(
  sources: AgentEntry, readText: (file: string) => Promise<string | undefined>,
): Promise<{ entry: string; instructions: string | undefined }> {
  const imports = [`import * as agent_module from ${JSON.stringify(sources.agent)};`];
  const add = (name: string, file: string) => {
    imports.push(`import ${name} from ${JSON.stringify(file)};`);
    return name;
  };
  // Node inspection and the deployed module must see exactly the same tools.
  const toolFiles = sources.tools.filter(({ name }) => !name.endsWith(".mock"));
  const toolNames = new Set(toolFiles.map(tool => tool.name));
  const mocks = new Map<string, string>();
  for (const { name, file } of sources.tools) {
    if (!name.endsWith(".mock")) continue;
    const target = name.slice(0, -".mock".length);
    if (!toolNames.has(target)) throw new Error(`No matching tool for ${file}.`);
    mocks.set(target, file);
  }
  if (mocks.size > 0) imports.push('import { withMock } from "@little-stack/harness";');
  const checks: string[] = [];
  const tools = toolFiles.map(({ name, file }, index) => {
    const tool = add(`tool_${index}`, file);
    const mock = mocks.get(name);
    if (mock === undefined) return `${JSON.stringify(name)}: ${tool}`;
    const standIn = add(`mock_${index}`, mock);
    const label = JSON.stringify(`Tool mock tools/${mock.split(/[\\/]/).at(-1)}`);
    checks.push(`if (typeof ${standIn} !== "function") throw new Error(${label} + " must default-export a function.");`);
    return `${JSON.stringify(name)}: withMock(${tool}, ${standIn})`;
  });
  const workflows = sources.workflows.map((file, index) => add(`workflow_${index}`, file));
  const schedules = sources.schedules.map(({ name, file }, index) => `${JSON.stringify(name)}: ${add(`schedule_${index}`, file)}`);
  const skills = sources.skills.map((skill, index) => "module" in skill ? add(`skill_${index}`, skill.module) : JSON.stringify(skill));
  const instructions = await readText(sources.instructions);
  const entry = `${[...imports, ...checks].join("\n")}\n` +
    `export default { harness: agent_module.default, managed: agent_module.managed, sandbox: agent_module.sandbox, network: agent_module.network, tools: { ${tools.join(", ")} }, skills: [${skills.join(", ")}], workflows: [${workflows.join(", ")}], schedules: { ${schedules.join(", ")} }` +
    `${sources.triggers === undefined ? "" : `, triggers: ${JSON.stringify(sources.triggers)}`}` +
    `${instructions === undefined ? "" : `, instructions: ${JSON.stringify(instructions)}`} };\n`;
  return { entry, instructions };
}

/** The caller supplies native esbuild or its WASM equivalent and any filesystem adapter. */
export function compileAgentBundle(
  builder: { build: (options: BuildOptions & { metafile: true; write: false }) => Promise<BuildResult<{ metafile: true; write: false }>> },
  entry: string, directory: string, plugins: readonly Plugin[] = [],
) {
  return builder.build({
    ...workerdBuildOptions(),
    absWorkingDir: directory,
    minify: true,
    // Tool code can use function and class names at runtime.
    keepNames: true,
    metafile: true,
    stdin: { contents: entry, resolveDir: directory, loader: "js", sourcefile: ENTRY_FILE },
    write: false,
    outfile: "agent.js",
    plugins: [
      sharedModules(),
      workerdBuiltins(),
      workerdStubs(),
      workerdJustBash(),
      workerdWorkflowStorage(),
      ...plugins,
    ],
  });
}


/** Esbuild follows imports outside the discovered entry directories. Reject those check inputs. */
export function assertNoCheckInputs(directory: string, inputs: string[]) {
  for (const file of inputs) {
    const [top, child] = relative(directory, resolve(directory, file)).split(sep);
    if (top && child !== undefined && checkDirectoryName(top)) {
      throw new Error(`The deployment imports files from ${top}/. Keep checks and practice files out of deployed code.`);
    }
  }
}
