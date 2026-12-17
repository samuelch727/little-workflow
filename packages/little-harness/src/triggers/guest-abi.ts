export const triggerDefinitionHelpers = `
export const every = every => ({ kind: "every", every });
export const cron = (cron, { timezone = "UTC" } = {}) => ({ kind: "cron", cron, timezone });
export const at = at => ({ kind: "at", at });
export const on = event => ({ kind: "event", event });
export const script = (path, args) => args === undefined ? { path } : { path, args };
export const defineTrigger = options => {
  const then = options.then?.kind === undefined && options.then ? { ...options.then, kind: "turn" } : options.then;
  return Object.freeze({ ...options, then, __triggerDefinition: true });
};
`;
// The sandbox provides these types only. Runtime imports use the captured source graph.
export const triggerGuestTypes = `
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type TriggerCheckContext<Args extends Json = Json> = {
  tools: Readonly<Record<string, (input?: Json) => Promise<Json>>>;
  args: Args; event?: { id: string; name: string; at: string; from: "server" | "agent" | "littledb"; data: Json; cause: readonly string[] };
  state: Json; now: string; trigger: { id: string; lastCheckedAt?: string; lastFiredAt?: string; fires: number };
  log(...values: Json[]): void;
};
export type TriggerCheckResult = boolean | { fire: boolean; data?: Json; state?: Json; note?: string };
export type TriggerCheck<Args extends Json = Json> = (context: TriggerCheckContext<Args>) => TriggerCheckResult | Promise<TriggerCheckResult>;
export type TriggerWhen =
  | { kind: "cron"; cron: string; timezone: string }
  | { kind: "every"; every: string }
  | { kind: "at"; at: string }
  | { kind: "event"; event: string };
export type TriggerScript = { path: string; args?: Json };
export function every(value: string): Extract<TriggerWhen, { kind: "every" }>;
export function cron(value: string, options?: { timezone?: string }): Extract<TriggerWhen, { kind: "cron" }>;
export function at(value: string): Extract<TriggerWhen, { kind: "at" }>;
export function on(value: string): Extract<TriggerWhen, { kind: "event" }>;
export function script(path: string, args?: Json): TriggerScript;
type Turn = { kind: "turn"; prompt: string; session?: "here" | "new" | (string & {}) };
export type HarnessTriggerOptions = {
  when: TriggerWhen;
  check?: TriggerScript | TriggerCheck;
  then: Turn | Omit<Turn, "kind">;
  fire?: "edge" | "every";
  once?: boolean;
  description?: string;
};
export function defineTrigger(options: HarnessTriggerOptions): Readonly<Omit<HarnessTriggerOptions, "then"> & {
  then: Turn;
  __triggerDefinition: true;
}>;
`;
