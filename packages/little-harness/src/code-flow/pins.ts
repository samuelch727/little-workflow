import { digest, textDigest } from "../harness-contract-v1/harness.js";
import type { CodeFlowStep } from "../reviewer-code-contract.js";
import type { PinnedCodeFlow } from "./types.js";

type Models = Readonly<Record<string, unknown>>;
const DIGEST = /^sha256:[a-f0-9]{64}$/u;

export function verifyCodeFlowPins(flow: PinnedCodeFlow): void {
  const { snapshot, bundle, policy } = flow;
  const { format, content, registryHash, envelopeHash, modelDecision, pins, executionHash } = snapshot;
  const code = pins?.code;
  if (format !== 2 || content?.harnessFormat !== 2 || !code || !content.code?.flow ||
      ![registryHash, envelopeHash, pins.runtime, pins.renderer, pins.accounting, pins.model,
        pins.toolState, pins.memorySnapshot].every((pin) => typeof pin === "string" && DIGEST.test(pin))) {
    throw new Error("Pinned code flow requires a complete format 2 snapshot.");
  }
  const { files } = content.code;
  const paths = Object.keys(files);
  if (paths.length !== Object.keys(bundle.modules).length || paths.length !== Object.keys(code.files ?? {}).length) {
    throw new Error("Pinned code flow file maps differ.");
  }
  const sources: [string, string][] = [];
  const artifacts: [string, string][] = [];
  for (const path of paths) {
    const module = bundle.modules[path];
    const source = files[path];
    if (!path.endsWith(".ts") || path.includes("\\") || path.includes("\0") ||
        path.split("/").some((segment) => segment === "" || segment === "." || segment === "..") ||
        !Object.hasOwn(bundle.modules, path) || !Object.hasOwn(code.files, path) ||
        typeof module !== "string" || typeof source !== "string") {
      throw new Error("Pinned code flow file is missing or invalid.");
    }
    const sourceHash = textDigest(source);
    const artifactHash = textDigest(module);
    if (code.files[path]?.sourceHash !== sourceHash || code.files[path]?.artifactHash !== artifactHash) {
      throw new Error("Pinned code flow file hash differs.");
    }
    sources.push([path, sourceHash]);
    artifacts.push([path, artifactHash]);
  }
  const bundleIdentity = {
    sourceHash: digest(Object.fromEntries(sources)),
    artifactHash: digest(Object.fromEntries(artifacts)),
    toolchainHash: digest(policy.toolchain),
  };
  const policyHash = digest({
    capabilityPolicyHash: policy.capabilityPolicyHash,
    flowPolicyHash: digest(policy.flow),
    fallbackPolicyHash: digest(policy.fallback),
    limitsPolicyHash: digest(policy.limits),
  });
  if (code.sourceHash !== bundleIdentity.sourceHash || code.artifactHash !== bundleIdentity.artifactHash ||
      code.toolchainHash !== bundleIdentity.toolchainHash || code.policyHash !== policyHash ||
      code.declaredOutputsHash !== digest(policy.declaredOutputs) || code.bundleHash !== digest(bundleIdentity) ||
      bundle.hash !== code.bundleHash ||
      executionHash !== digest({ format, content, registryHash, envelopeHash, modelDecision, pins })) {
    throw new Error("Pinned code flow identity differs.");
  }
}

function exactFields(value: object, required: readonly string[], optional: readonly string[] = []): boolean {
  return required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

export function validateCodeFlow(flow: PinnedCodeFlow): void {
  const { snapshot, policy, host } = flow;
  const { code } = snapshot.content;
  const definition = code.flow!;
  const { steps, agents } = definition;
  if (!exactFields(definition, ["steps", "agents"]) || !Array.isArray(steps) ||
      steps.length < 1 || steps.length > policy.flow.maxSteps || !agents ||
      typeof agents !== "object" || Array.isArray(agents)) {
    throw new Error("Invalid bounded, inline code flow.");
  }
  if (![policy.flow.maxSteps, policy.limits.cpuMs, policy.limits.memoryBytes, policy.limits.outputBytes,
    policy.limits.wallMs, flow.deadlineAtMs].every((limit) => Number.isSafeInteger(limit) && limit > 0) ||
    policy.limits.wallMs > 1000 || !exactFields(flow.scope, ["binding", "grant", "revision"]) ||
    !Object.values(flow.scope).every((value) => typeof value === "string" && value.length > 0)) {
    throw new Error("Invalid pinned code flow scope or limits.");
  }
  // Tool definitions and shapers are admitted by their own lanes.
  if (code.tools.length !== 0 || code.shapers.length !== 0 ||
      code.outputs.length > 1 || (code.outputs.length === 1 && !host.beforeReply)) {
    throw new Error("Pinned code flow requires the installed tool, shaper or output adapter.");
  }
  const admittedTools = snapshot.content.tools;
  if (policy.flow.readTools.some((name) => !Object.hasOwn(admittedTools, name) || !admittedTools[name]?.enabled)) {
    throw new Error("Pinned code flow catalog includes a tool outside the admitted catalog.");
  }
  const catalog = new Set(policy.flow.readTools);
  function validateModel(value: { model: string; prompt: string; tools?: readonly string[] }) {
    if (!host.generate || typeof value.model !== "string" || !Object.hasOwn(policy.flow.models, value.model) ||
        !policy.flow.models[value.model] || typeof value.prompt !== "string" || !value.prompt.trim() ||
        (value.tools !== undefined && (!Array.isArray(value.tools) ||
          value.tools.some((tool) => !catalog.has(tool)) || new Set(value.tools).size !== value.tools.length))) {
      throw new Error("Invalid pinned code flow model or tool selection.");
    }
  }
  for (const profile of Object.values(agents)) {
    if (!profile || !exactFields(profile, ["model", "prompt", "tools"]) || !Array.isArray(profile.tools)) {
      throw new Error("Invalid inline code flow child profile.");
    }
    validateModel(profile);
  }
  for (const step of steps as readonly CodeFlowStep<Models>[]) {
    if (!step || typeof step !== "object") throw new Error("Invalid pinned code flow step.");
    if (step.kind === "code" && exactFields(step, ["kind", "file", "export"]) &&
        typeof step.file === "string" && Object.hasOwn(code.files, step.file) &&
        typeof step.export === "string" && step.export.length > 0) continue;
    if (step.kind === "model" && exactFields(step, ["kind", "model", "prompt"], ["tools"])) {
      validateModel(step);
      continue;
    }
    if (step.kind === "agent" && exactFields(step, ["kind", "agent"]) && typeof step.agent === "string" &&
        Object.hasOwn(agents, step.agent) && policy.flow.child?.runner && policy.flow.child.resultAuthority &&
        flow.childRunner?.identity === policy.flow.child.runner &&
        flow.resultAuthority?.identity === policy.flow.child.resultAuthority) continue;
    throw new Error("Unsupported or unbound pinned code flow step.");
  }
}
