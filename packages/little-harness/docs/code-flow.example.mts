import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import type { CodeFlowPolicy, PinnedCodeFlow } from "@little-stack/harness";

type Snapshot = PinnedCodeFlow["snapshot"];
type Digest = Snapshot["executionHash"];

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([name, item]) => `${JSON.stringify(name)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const textHash = (text: string): Digest => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const hash = (value: unknown): Digest => textHash(canonical(value));

export function samplePins(content: Snapshot["content"], modules: PinnedCodeFlow["bundle"]["modules"], policy: CodeFlowPolicy) {
  const files = Object.fromEntries(Object.entries(content.code.files).map(([file, source]) =>
    [file, { sourceHash: textHash(source), artifactHash: textHash(modules[file]!) }],
  ));
  const identity = {
    sourceHash: hash(Object.fromEntries(Object.entries(files).map(([path, pin]) => [path, pin.sourceHash]))),
    artifactHash: hash(Object.fromEntries(Object.entries(files).map(([path, pin]) => [path, pin.artifactHash]))),
    toolchainHash: hash(policy.toolchain),
  };
  const bundle = { hash: hash(identity), modules };
  const core = {
    format: 2 as const, content, registryHash: hash("sample installed registry"),
    envelopeHash: hash("sample owner envelope"), modelDecision: null,
    pins: {
      runtime: hash("sample runtime"), renderer: hash("sample renderer"), accounting: hash("sample accounting"),
      model: hash("sample model"), toolState: hash("sample tools"), memorySnapshot: hash("sample memory policy"),
      code: {
        ...identity, files, bundleHash: bundle.hash, declaredOutputsHash: hash(policy.declaredOutputs),
        policyHash: hash({
          capabilityPolicyHash: policy.capabilityPolicyHash, flowPolicyHash: hash(policy.flow),
          fallbackPolicyHash: hash(policy.fallback), limitsPolicyHash: hash(policy.limits),
        }),
      },
    },
  };
  return { snapshot: { ...core, executionHash: hash(core), warnings: [] } satisfies Snapshot, bundle };
}

export function sampleFlow(): PinnedCodeFlow {
  const policy: CodeFlowPolicy = {
    capabilityPolicyHash: hash("sample capability policy"),
    flow: { models: {}, readTools: [], maxSteps: 4, workflowAdapter: "little-workflow/pinned-code-flow-v1" },
    fallback: { defaultFlow: false },
    limits: { cpuMs: 20, memoryBytes: 8_000_000, outputBytes: 4096, wallMs: 250 },
    toolchain: {
      compilerHash: hash("demo compiler"), compilerOptionsHash: hash("demo options"),
      runnerAbiHash: hash("demo ABI"), typesModuleHash: hash("demo types"),
    },
    declaredOutputs: {},
  };
  const source = 'export const summarize = () => ({ text: "Three paper bookmarks." });';
  const content: Snapshot["content"] = {
    harnessFormat: 2, files: {}, tools: {}, hooks: {},
    code: {
      files: { "summary.ts": source }, tools: [], shapers: [], outputs: [],
      flow: { steps: [{ kind: "code", file: "summary.ts", export: "summarize" }], agents: {} },
    },
  };
  const pinned = samplePins(content, { "summary.ts": source }, policy);
  const scope = { binding: "synthetic-session", grant: "synthetic-grant", revision: "1" };
  return {
    ...pinned, policy, scope, deadlineAtMs: Date.now() + 10_000,
    // Scripted stand-in for an isolated runner. It evaluates no source.
    runner: { async run() { return { status: "ok", value: { text: "Three paper bookmarks." } }; } },
    host: {
      async authorize({ executionHash, scope: requested }) {
        if (executionHash === pinned.snapshot.executionHash && requested.binding === scope.binding) {
          return { ...scope, models: {}, tools: [] };
        }
      },
      async project(value) { return value; },
      trace() {},
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { runPinnedCodeFlow } = await import("@little-stack/harness");
  console.log(await runPinnedCodeFlow(sampleFlow(), { item: "paper bookmarks", count: 3 }));
}
