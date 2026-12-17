import type { AgentRunner, AgentRunnerIO, NamedAgent, ResolvedAgentRun } from "@little-stack/harness";
import { canonicalJson } from "./canonical.js";
import { validateWorkflowAgentSpec, type LwirValidationFinding } from "./lwir.js";

type InstalledModelSlot = {
  readonly slotId: string;
  readonly providerId?: string;
  readonly modelId?: string;
};

/** A trusted host adapter for Workflow's entry into the shared Harness runner port. */
export type WorkflowAgentRunner = {
  readonly runner: AgentRunner;
  /**
   * Bind live authority and a metered facade to this occurrence before dispatch.
   * The host owns model accounting, durable receipts, tool effects and trace emission.
   * It must enforce the selected effort and authority at each actual dispatch.
   */
  bind(
    run: ResolvedAgentRun,
    context: {
      readonly workflowVersionId: string;
      readonly model: unknown;
      readonly modelSlot: string;
      readonly signal: AbortSignal;
    },
  ): AgentRunnerIO | Promise<AgentRunnerIO>;
  /** Recover a proven result for an interrupted occurrence without redispatching it. */
  recover?(
    run: ResolvedAgentRun,
    authority: Pick<AgentRunnerIO, "assertCurrent" | "signal">,
  ): Promise<Awaited<ReturnType<AgentRunner["run"]>> | undefined>;
};

export function isWorkflowAgentRunner(value: unknown): value is WorkflowAgentRunner {
  if (value === null || typeof value !== "object") return false;
  const { bind, runner } = value as Partial<WorkflowAgentRunner>;
  return typeof bind === "function" && typeof runner?.run === "function" &&
    typeof runner.identity === "string" && runner.identity.length > 0;
}

export function workflowAgentDefinitions(agents: readonly NamedAgent[] | undefined): readonly NamedAgent[] {
  if (agents === undefined) return [];
  const copy = JSON.parse(canonicalJson(agents)) as unknown;
  if (!Array.isArray(copy)) throw new TypeError("Workflow agents must be an array of named definitions.");
  const findings: LwirValidationFinding[] = [];
  copy.forEach((agent, index) => validateWorkflowAgentSpec(agent, `$.agents[${index}]`, findings, true));
  if (findings.length > 0) {
    throw new TypeError(findings.map(({ path, message }) => `${path}: ${message}`).join("\n"));
  }
  const names = new Set<string>();
  for (const agent of copy as NamedAgent[]) {
    if (names.has(agent.name)) throw new TypeError(`Duplicate workflow agent '${agent.name}'.`);
    names.add(agent.name);
  }
  return (copy as NamedAgent[]).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

/** Read the model identities from a compiled capability manifest. */
export function agentModelSlots(snapshots: unknown): readonly InstalledModelSlot[] {
  if (!Array.isArray(snapshots)) return [];
  return snapshots.flatMap((snapshot: { slotId?: unknown; modelIdentity?: unknown } | null) => {
    if (typeof snapshot?.slotId !== "string") return [];
    const identity = snapshot.modelIdentity as { providerId?: unknown; modelId?: unknown } | undefined;
    return [{
      slotId: snapshot.slotId,
      ...(typeof identity?.providerId === "string" ? { providerId: identity.providerId } : {}),
      ...(typeof identity?.modelId === "string" ? { modelId: identity.modelId } : {}),
    }];
  });
}

/** A declared Workflow slot acts as a role. Otherwise accept an unambiguous installed model ID. */
export function agentModelSlot(
  choice: string | undefined,
  slots: readonly InstalledModelSlot[],
): InstalledModelSlot | undefined {
  if (choice === undefined || choice === "inherit") return undefined;
  const role = slots.find((slot) => slot.slotId === choice);
  if (role !== undefined) return role;
  const matches = slots.filter(({ providerId, modelId }) => modelId !== undefined &&
    (modelId === choice || (providerId !== undefined && `${providerId}/${modelId}` === choice)));
  return matches.length === 1 ? matches[0] : undefined;
}
