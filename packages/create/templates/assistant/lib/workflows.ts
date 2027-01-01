import type { AgentWorkflow, AgentWorkflowRun, AgentWorkflowRunStep, AgentWorkflowStep } from "@little-stack/littledb/agents/client";
import type { Tries } from "./better-workflows.ts";
import type { Sharing } from "./roles.ts";

// What the pages show of a workflow. LittleDB keeps the workflows, their steps and their runs.

/**
 * Other agents of your project in LittleDB, for example
 * `{ name: "front-desk", label: "Front desk", does: "Answers customers" }`. `name` is what LittleDB calls the agent.
 * A person can let them run a workflow too. It still runs in this assistant, as the person who talks with that agent.
 */
export const otherAgents: readonly { name: string; label: string; does: string }[] = [];

/** `monday_briefing` is "Monday briefing" on the page. */
export function workflowTitle(id: string) {
  const name = id.replace(/[._]+/gu, " ").trim();
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export const workflowPage = (name: string) => `/workflows/${encodeURIComponent(name)}`;

/** LittleDB makes these conversations when another agent runs a workflow of this one. Nobody talks in them. */
export const isWorkflowChat = (chat: string) => /^workflow-[0-9a-f]{32}$/u.test(chat);

/** Who can run it, in the words of `roles.ts`. */
export function sharingIn({ shared, builtIn }: Pick<AgentWorkflow, "shared" | "builtIn">): Sharing {
  return builtIn ? "all" : !shared?.people ? "me" : shared.people === "everyone" ? "all" : "team";
}

/** The steps from top to bottom. The ones that can run at the same time are in one row. */
export function rowsOf(steps: readonly AgentWorkflowStep[]) {
  const row = new Map<string, number>();
  const rows: AgentWorkflowStep[][] = [];
  for (const step of steps) {
    const at = Math.max(-1, ...step.needs.map(need => row.get(need) ?? -1)) + 1;
    row.set(step.id, at);
    (rows[at] ??= []).push(step);
  }
  return rows;
}

/** What a step did in this run. A step that ran again has done what its last time says. */
export function didIn(run: AgentWorkflowRun | undefined, { id }: AgentWorkflowStep) {
  return run?.steps.findLast(({ path }) => path === id || path.startsWith(`${id}.visit[`));
}

/** What ran inside a step that has steps of its own. */
export function insideOf(run: AgentWorkflowRun | undefined, step: AgentWorkflowStep) {
  return run?.steps.filter(each => each.id !== step.id && each.path.startsWith(`${step.id}.`)) ?? [];
}

/** "4.8 s", and nothing for what took no time. */
export function tookWords({ startedAt, endedAt }: Pick<AgentWorkflowRunStep, "startedAt" | "endedAt">) {
  const seconds = endedAt ? (Date.parse(endedAt) - Date.parse(startedAt)) / 1000 : 0;
  if (seconds < 0.1) return "";
  return seconds < 9.95 ? `${seconds.toFixed(1)} s` : seconds < 100 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`;
}

/**
 * What a model step is asked, in pieces. `{{ steps.week_range.output }}` stands where the run puts what an earlier
 * step gave, and becomes the name of that step.
 */
export function askedParts(asked: string): { text: string; from: boolean }[] {
  return asked.split(/(\{\{[^}]+\}\})/u).filter(Boolean).map(piece => {
    const [, kind, name] = /^\{\{\s*(steps|input)\b\.?([\w-]*).*\}\}$/su.exec(piece) ?? [];
    return kind ? { text: workflowTitle(name || "input"), from: true } : { text: piece, from: false };
  });
}

/** What a better version comes from, and how much of that it was tried on. */
export function betterWords({ learnedFrom, tries }: Tries) {
  const from = `Learned from ${learnedFrom === 1 ? "one" : learnedFrom} of your conversations.`;
  const done = tries.filter(({ state }) => state === "done").length;
  if (tries.some(({ state }) => state === "running")) return `${from} It is being tried there now.`;
  return !done ? from : done < learnedFrom ? `${from} Tried on ${done} of them first.` : `${from} Tried there first.`;
}

/** A text in sentences, to find what is new in another version of it. */
export const sentencesOf = (text: string) => text.split(/\n+|(?<=[.!?])\s+|(?<=[。！？])/u).map(each => each.trim()).filter(Boolean);
