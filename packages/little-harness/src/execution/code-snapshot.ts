import * as contract from "../harness-contract-v1/harness.js";
import { HarnessInputError } from "../errors.js";
import type { SnapshotContent, SnapshotDigest } from "../execution-snapshot.js";
import type {
  CodeBundle,
  CodeEntryPoint,
  CodeSnapshotPins,
  CodeToolDefinition,
  CodeSchema,
  HarnessCodeBlock,
  LegacyHarnessCodeBlock,
} from "../reviewer-code-contract.js";

import { admitCodeAgentSpec, admitCodeSpawnDeclarations } from "./code-agent-admission.js";

type LegacyCodeBlock = LegacyHarnessCodeBlock<Record<string, never>>;
type CodeBlock = LegacyCodeBlock | HarnessCodeBlock;
type Toolchain = Record<
  "compilerHash" | "compilerOptionsHash" | "runnerAbiHash" | "typesModuleHash",
  SnapshotDigest
>;
type Policy = Record<
  "capabilityPolicyHash" | "fallbackPolicyHash" | "flowPolicyHash" | "limitsPolicyHash",
  SnapshotDigest
>;

const FILE_LIMITS = { files: 32, fileBytes: 65_536, totalBytes: 262_144 };

export function codeSnapshotError(message: string): never {
  throw new HarnessInputError(message);
}

export function codeContentParts(value: unknown, expectedFormat?: 2 | 3) {
  const raw = contract.object(contract.json(value), "/content");
  const { harnessFormat, code, ...legacy } = raw;
  if ((harnessFormat !== 2 && harnessFormat !== 3) || (expectedFormat !== undefined && harnessFormat !== expectedFormat) || code === undefined)
    codeSnapshotError(expectedFormat === undefined ? "Expected format 2 or 3 code content." : `Expected harness format ${expectedFormat} code content.`);
  return { legacy: { ...legacy, harnessFormat: 1 }, code, format: harnessFormat as 2 | 3 };
}

export function codeFileLimits(requested?: Partial<typeof FILE_LIMITS>) {
  return {
    files: contract.integer(
      requested?.files ?? FILE_LIMITS.files,
      "/codeLimits/files",
      1,
      FILE_LIMITS.files,
    ),
    fileBytes: contract.integer(
      requested?.fileBytes ?? FILE_LIMITS.fileBytes,
      "/codeLimits/fileBytes",
      1,
      FILE_LIMITS.fileBytes,
    ),
    totalBytes: contract.integer(
      requested?.totalBytes ?? FILE_LIMITS.totalBytes,
      "/codeLimits/totalBytes",
      1,
      FILE_LIMITS.totalBytes,
    ),
  };
}

function names(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.length > 128 || new Set(value).size !== value.length)
    codeSnapshotError(`Expected a bounded list of distinct tool names at ${path}.`);
  return value.map((name) => contract.text(name, path, 128));
}

// Other surfaces need their own admission and dispatch before they can be installed.
export function admitCodeTools(
  input: unknown,
  content: SnapshotContent,
  limits: ReturnType<typeof codeFileLimits>,
  callable: ReadonlySet<string>,
  required: readonly string[],
  installed: ReadonlySet<string>,
  compileAgentSchema?: (schema: CodeSchema) => unknown,
): HarnessCodeBlock {
  const format3 = compileAgentSchema !== undefined;
  const raw = contract.object(input, "/code", [
    "files", "tools", "shapers", "outputs", ...(format3 ? ["agents", "flow"] : []),
  ]);
  const source = contract.object(raw.files, "/code/files");
  const paths = Object.keys(source);
  if (paths.length > limits.files) codeSnapshotError("Too many code source files.");
  let totalBytes = 0;
  const files = Object.fromEntries(
    paths.map((path) => {
      if (
        path.length > 512 ||
        !path.endsWith(".ts") ||
        !path.split("/").every((part) => /^[a-zA-Z0-9_.-]+$/.test(part) && part !== "." && part !== "..")
      )
        codeSnapshotError("Code source paths must be canonical version-relative TypeScript paths.");
      const body = contract.text(source[path], "/code/files", limits.fileBytes);
      const bytes = contract.utf8Bytes(body);
      totalBytes += bytes;
      if (bytes > limits.fileBytes || totalBytes > limits.totalBytes)
        codeSnapshotError("Code source exceeds the installed UTF-8 size limits.");
      return [path, body];
    }),
  );
  if (
    !Array.isArray(raw.tools) ||
    raw.tools.length > 32 ||
    !Array.isArray(raw.shapers) ||
    raw.shapers.length !== 0 ||
    !Array.isArray(raw.outputs) ||
    raw.outputs.length !== 0
  )
    codeSnapshotError(
      "The installed code-tool surface requires bounded tools and empty shapers and outputs.",
    );

  const agents = Object.fromEntries(Object.entries(raw.agents === undefined ? {} : contract.object(raw.agents, "/code/agents"))
    .map(([name, value]) => {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,127}$/.test(name)) codeSnapshotError("Invalid declared code agent name.");
      const spec = admitCodeAgentSpec(value, compileAgentSchema!);
      if (spec.tools?.some((tool) => !callable.has(tool) || !Object.hasOwn(content.tools, tool) || !content.tools[tool]?.enabled))
        codeSnapshotError("Code agent tools must be enabled in the installed owner grant.");
      return [name, spec];
    }));
  const entries = new Set<string>();
  const checkedEntry = (entry: Record<string, unknown>, path: string) => {
    const file = contract.text(entry.file, path, 512);
    const exported = contract.text(entry.export, path, 128);
    const key = `${file}#${exported}`;
    if (!Object.hasOwn(files, file) || !/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(exported) || (format3 && entries.has(key)))
      codeSnapshotError("Code entries must name distinct exports in version source files.");
    entries.add(key);
    const calls = names(entry.calls, `${path}/calls`);
    if (calls.some((target) => !callable.has(target) || !Object.hasOwn(content.tools, target) ||
      (format3 && !content.tools[target]?.enabled)))
      codeSnapshotError("Code calls must be within the installed owner grant.");
    return { file, export: exported, calls };
  };
  const toolNames = new Set<string>();
  const tools = raw.tools.map((value): CodeToolDefinition => {
    const entry = contract.object(value, "/code/tools", [
      "name",
      "description",
      "file",
      "export",
      "inputSchema",
      "outputSchema",
      "calls",
      "hides",
      ...(format3 ? ["spawns", "spawnsInline"] : []),
    ]);
    const name = contract.text(entry.name, "/code/tools/name", 64);
    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name) || toolNames.has(name) || installed.has(name))
      codeSnapshotError("Invalid, duplicate or installed code tool name.");
    toolNames.add(name);
    const { file, export: exported, calls } = checkedEntry(entry, "/code/tools");
    const hides = entry.hides === undefined ? undefined : names(entry.hides, "/code/tools/hides");
    if (hides?.some((target) => !calls.includes(target) || required.includes(target)))
      codeSnapshotError("Hidden tools must be declared calls and cannot be owner-required tools.");
    const schema = (input: unknown) =>
      contract.object(input, "/code/tools/schema") as Record<string, contract.Json>;
    return {
      name,
      description: contract.text(entry.description, "/code/tools/description", 512),
      file,
      export: exported,
      inputSchema: schema(entry.inputSchema),
      ...(entry.outputSchema === undefined ? {} : { outputSchema: schema(entry.outputSchema) }),
      calls,
      ...(hides === undefined ? {} : { hides }),
      ...admitCodeSpawnDeclarations(entry, agents, calls),
    };
  });
  const flow = raw.flow === undefined ? undefined : (() => {
    const rawFlow = contract.object(raw.flow, "/code/flow", ["file", "export", "calls", "spawns", "spawnsInline"]);
    const entry = checkedEntry(rawFlow, "/code/flow");
    return { ...entry, ...admitCodeSpawnDeclarations(rawFlow, agents, entry.calls) };
  })();
  return {
    files, tools, shapers: [], outputs: [],
    ...(raw.agents === undefined ? {} : { agents }),
    ...(flow === undefined ? {} : { flow }),
  };
}

export function hiddenCodeTools(code: CodeBlock): Set<string> {
  return new Set(code.tools.flatMap((definition) => definition.hides ?? []));
}

export function codeToolCatalogBudget(
  code: CodeBlock,
  parts: Record<string, contract.StaticPart>,
  ownerLimits: Parameters<typeof contract.accountHarnessStatic>[1],
) {
  const visible = { ...parts };
  for (const name of hiddenCodeTools(code)) delete visible[`tool:${name}`];
  for (const { name, description, inputSchema, outputSchema } of code.tools) {
    visible[`tool:${name}`] = {
      category: "tools",
      text: JSON.stringify({ name, description, inputSchema, outputSchema }),
    };
  }
  if (!contract.accountHarnessStatic(visible, ownerLimits).pass)
    codeSnapshotError("Code tool catalog exceeds the installed static context budget.");
}

export type CodeArtifactLoader = (
  files: CodeBlock["files"],
  entries: readonly CodeEntryPoint[],
  profile?: Readonly<{ format: 3; toolchainHash: SnapshotDigest }>,
) => CodeBundle["modules"] | Promise<CodeBundle["modules"]>;

export function codeInstallationPins(toolchain: Toolchain, policy: Policy, format: 2 | 3 = 2) {
  const toolchainKeys = [
    "compilerHash",
    "compilerOptionsHash",
    "runnerAbiHash",
    "typesModuleHash",
  ] as const;
  const policyKeys = [
    "capabilityPolicyHash",
    "fallbackPolicyHash",
    "flowPolicyHash",
    "limitsPolicyHash",
  ] as const;
  contract.object(toolchain, "/codeInstallation/toolchain", toolchainKeys);
  contract.object(policy, "/codeInstallation/policy", policyKeys);
  for (const key of toolchainKeys) contract.hash(toolchain[key], `/codeInstallation/toolchain/${key}`);
  for (const key of policyKeys) contract.hash(policy[key], `/codeInstallation/policy/${key}`);
  return {
    toolchainHash: contract.digest(format === 2 ? toolchain : { ...toolchain, format }),
    policyHash: contract.digest({ ...policy }),
    declaredOutputsHash: contract.digest({}),
  };
}

export async function resolveCodeBundle(
  code: HarnessCodeBlock,
  loadArtifacts: CodeArtifactLoader,
  installation: ReturnType<typeof codeInstallationPins>,
  format: 2 | 3,
): Promise<{ pins: CodeSnapshotPins; bundle: CodeBundle }> {
  const sources = Object.freeze({ ...code.files });
  const entries = [...code.tools, ...(code.flow === undefined ? [] : [code.flow])]
    .map(({ file, export: exported }) => ({ file, export: exported }));
  let loaded: unknown;
  try {
    loaded = format === 2
      ? await loadArtifacts(sources, entries)
      : await loadArtifacts(sources, entries, { format, toolchainHash: installation.toolchainHash });
  } catch {
    codeSnapshotError("The pinned code artifacts or their entry exports are unavailable.");
  }
  const artifacts = contract.object(loaded, "/artifacts");
  const paths = Object.keys(sources);
  if (
    paths.length !== Object.keys(artifacts).length ||
    paths.some((path) => !Object.hasOwn(artifacts, path))
  )
    codeSnapshotError("Code artifact map must exactly match the pinned source paths.");
  const modules = Object.fromEntries(
    paths.map((path) => [path, contract.text(artifacts[path], "/artifacts")]),
  );
  const files = Object.fromEntries(
    paths.map((path) => [
      path,
      {
        sourceHash: contract.textDigest(sources[path]!),
        artifactHash: contract.textDigest(modules[path]!),
      },
    ]),
  );
  const bundleIdentity = {
    sourceHash: contract.digest(
      Object.fromEntries(paths.map((path) => [path, files[path]!.sourceHash])),
    ),
    artifactHash: contract.digest(
      Object.fromEntries(paths.map((path) => [path, files[path]!.artifactHash])),
    ),
    toolchainHash: installation.toolchainHash,
  };
  const bundleHash = contract.digest(bundleIdentity);
  return {
    pins: { ...installation, ...bundleIdentity, files, bundleHash },
    bundle: Object.freeze({ hash: bundleHash, modules: Object.freeze(modules) }),
  };
}
