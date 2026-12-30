import { z } from "zod";
import { HarnessInputError } from "../errors.js";
import type { Json } from "../json-value.js";
import { assertTimeZone, parseCron } from "../schedules/cron.js";
import type { TriggerCheck, TriggerManifestEntry, TriggerScript, TriggerSpec, TriggerThen, TriggerThenInput, TriggerWhen } from "./contract.js";

const TRIGGER = Symbol.for("little-harness.trigger");
export const TRIGGER_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const text = z.string().refine(value => value.trim() !== "" && !value.includes("\0"), "Expected nonempty text without NUL.");
const eventName = z.string().refine(value => value.length > 0, "Expected a nonempty event name.");
const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export function intervalMs(value: string): number {
  const duration = /^(\d+(?:\.\d+)?)([smhd])$/u.exec(value);
  const ms = duration ? Number(duration[1]) * units[duration[2] as keyof typeof units] : NaN;
  if (!Number.isFinite(ms) || ms <= 0) throw new HarnessInputError("Use a positive trigger interval such as '30s', '1m', '2h' or '1d'.");
  return ms;
}

export function every(value: string): Extract<TriggerWhen, { kind: "every" }> {
  intervalMs(value);
  return { kind: "every", every: value };
}

export function cron(value: string, options: { timezone?: string } = {}): Extract<TriggerWhen, { kind: "cron" }> {
  const timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  parseCron(value);
  assertTimeZone(timezone);
  return { kind: "cron", cron: value, timezone };
}

export function at(value: string): Extract<TriggerWhen, { kind: "at" }> {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/u.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new HarnessInputError("An at trigger needs an ISO 8601 moment with an explicit offset.");
  }
  return { kind: "at", at: value };
}

export function on(value: string): Extract<TriggerWhen, { kind: "event" }> {
  return { kind: "event", event: eventName.parse(value) };
}

export const triggerScriptPath = text.refine(value => {
  const path = value.replace(/^agent:|^\/persistent\//u, "");
  return /\.(?:ts|mts|js|mjs|py)$/u.test(path) && !/[:\\]/u.test(path) &&
    path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}, "Use an existing script path under /persistent or an agent: path. Check source is supplied as a file.");

export function script(path: string, args?: Json): TriggerScript {
  return { path: triggerScriptPath.parse(path), ...(args === undefined ? {} : { args: z.json().parse(args) }) };
}

export const triggerWhenSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("every"), every: text }),
  z.strictObject({ kind: z.literal("cron"), cron: text, timezone: text }),
  z.strictObject({ kind: z.literal("at"), at: text }),
  z.strictObject({ kind: z.literal("event"), event: eventName }),
]);

export function normalizeTriggerWhen(input: TriggerWhen): TriggerWhen {
  const when = triggerWhenSchema.parse(input);
  switch (when.kind) {
    case "every": return every(when.every);
    case "cron": return cron(when.cron, when);
    case "at": return at(when.at);
    case "event": return on(when.event);
  }
}

export const triggerTurnSchema = z.strictObject({ kind: z.literal("turn").optional(), prompt: text, session: text.optional() });

export function normalizeTriggerThen(input: unknown): Extract<TriggerThen, { kind: "turn" }> {
  const turn = triggerTurnSchema.parse(input);
  return { kind: "turn", prompt: turn.prompt, ...(turn.session === undefined ? {} : { session: turn.session }) };
}

export const triggerPreferences = {
  fire: z.enum(["edge", "every"]).optional().describe(
    "When a check on a clock wakes you. `edge`, the default: when its answer goes from no to yes, such as stock that falls below 5. " +
    "`every`: each time it says yes. Use `every` when the check keeps what it has seen in `state` and looks for something new, " +
    "such as a new order. With `edge`, news in two checks in a row wakes you only for the first.",
  ),
  once: z.boolean().optional(),
  description: z.string().optional(),
};

export type HarnessTriggerOptions = Omit<TriggerSpec, "id" | "check" | "then"> & {
  check?: TriggerScript | TriggerCheck;
  then: Extract<TriggerThenInput, { prompt: string }>;
};

export type HarnessTriggerDefinition = Readonly<Omit<HarnessTriggerOptions, "then"> & {
  then: Extract<TriggerThen, { kind: "turn" }>;
  [TRIGGER]: true;
}>;

export function defineTrigger(options: HarnessTriggerOptions): HarnessTriggerDefinition {
  const { when, then, check, ...preferences } = options;
  z.strictObject(triggerPreferences).parse(preferences);
  return Object.freeze({
    ...preferences,
    when: Object.freeze(normalizeTriggerWhen(when)),
    then: Object.freeze(normalizeTriggerThen(then)),
    ...(check === undefined ? {} : { check: typeof check === "function" ? check : Object.freeze(script(check.path, check.args)) }),
    [TRIGGER]: true as const,
  });
}

export function manifestTrigger(spec: TriggerSpec, check?: TriggerManifestEntry["check"]): TriggerManifestEntry {
  return {
    id: spec.id,
    when: spec.when,
    ...(spec.description === undefined ? {} : { description: spec.description }),
    fire: spec.fire ?? (check && (spec.when.kind === "cron" || spec.when.kind === "every") ? "edge" : "every"),
    once: spec.when.kind === "at" || spec.once === true,
    ...(check === undefined ? {} : { check }),
    then: spec.then.kind,
  };
}
