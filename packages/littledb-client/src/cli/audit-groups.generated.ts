// Generated from littledb/packages/core/src/audit-groups.ts. Keep the audit format in sync.
import type { AuditAction } from "./audit-history.generated.js";

export const auditReadActions = ["memory.layer.open", "memory.person.open"] as const satisfies readonly AuditAction[];

/** Stable History filter names, shared by the browser and the redacted CLI. */
export const auditAboutGroups = {
  anything: { label: "Anything", targets: [] },
  agents: { label: "Agents", targets: ["subject", "agent", "workflow_approval"] },
  versions: { label: "Versions and trials", targets: ["version", "trial"] },
  proposals: { label: "Proposals and reviews", targets: ["proposal", "review"] },
  issues: { label: "Issues", targets: ["issue"] },
  evals: { label: "Evals and tests", targets: ["evaluator", "dataset", "dataset_items", "score", "experiment", "obligation", "obligation_target"] },
  memory: {
    label: "Memory",
    targets: [
      "memory_space", "memory_file", "memory_change", "memory_environment", "memory_judge", "memory_key",
      "memory_person", "memory_routing", "selfDestination", "org_memory", "org_memory_part", "org_memory_request",
    ],
  },
  models: { label: "Models", targets: ["model_connection", "model_role"] },
  keys: { label: "Keys", targets: ["api_key", "management_key"] },
  settings: { label: "Project settings", targets: ["project", "guardrail", "install_defaults", "organization", "invitation", "user"] },
  deleted: { label: "Deleted data", targets: ["deletion_job", "end_user"] },
  reads: { label: "Reads", targets: [] },
} as const;

export type AuditAbout = keyof typeof auditAboutGroups;
export type AuditTargetType = (typeof auditAboutGroups)[AuditAbout]["targets"][number];

export const auditAboutNames = Object.keys(auditAboutGroups) as AuditAbout[];

export function isAuditAbout(name: string): name is AuditAbout {
  return Object.hasOwn(auditAboutGroups, name);
}

export function isGroupedAuditTarget(target: string): target is AuditTargetType {
  return auditAboutNames.some(group => auditGroupTargets(group).includes(target));
}

export function auditGroupTargets(group: AuditAbout): readonly string[] {
  return auditAboutGroups[group].targets;
}

export const auditActorGroups = {
  littledb: { label: "LittleDB", prefix: "littledb" },
  reviewer: { label: "Reviewer", prefix: "reviewer:" },
  "management-keys": { label: "Management keys", prefix: "key:mkey_" },
} as const;

export type AuditActorGroup = keyof typeof auditActorGroups;
export const auditActorGroupNames = Object.keys(auditActorGroups) as AuditActorGroup[];

export function isAuditActorGroup(name: string): name is AuditActorGroup {
  return Object.hasOwn(auditActorGroups, name);
}
