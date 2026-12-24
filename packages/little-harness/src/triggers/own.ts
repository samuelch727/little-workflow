import type { TriggerRunRecord, TriggerSpec, TriggerWhen } from "./contract.js";

/** What a person sees of one of their triggers. The managed service answers the same shape on a connection. */
export type OwnTrigger = {
  readonly id: string;
  /** The chat it answers in, or null when it opens a new one each time. */
  readonly chatId: string | null;
  readonly description: string | null;
  readonly status: "armed" | "paused" | "pending" | "disarmed" | "failed";
  readonly when: Exclude<TriggerWhen, { kind: "event" }> | { readonly kind: "event" };
  readonly nextAt: string | null;
  readonly lastCheck: OwnTriggerCheck | null;
  readonly lastFiredAt: string | null;
  readonly skippedUntil: string | null;
  readonly days: readonly OwnTriggerDay[];
};
export type OwnTriggerCheck = { readonly at: string; readonly result: "quiet" | "fired" | "failed" };
export type OwnTriggerDay = { readonly date: string; readonly checks: number; readonly fires: number };

const day = (now: number) => new Date(now).toISOString().slice(0, 10);

/** The last seven days, in UTC. */
export const recentOwnDays = (days: readonly OwnTriggerDay[] = [], now: number) =>
  days.filter(({ date }) => date >= day(now - 6 * 86_400_000) && date <= day(now));

/** Counts one check or one fire. A reminder without a check still shows when it fired. */
export function countOwnTrigger(
  counted: { days?: readonly OwnTriggerDay[]; checks?: readonly OwnTriggerCheck[] },
  { record, fired, now }: { record: TriggerRunRecord | undefined; fired: boolean; now: number },
): { days: OwnTriggerDay[]; checks: OwnTriggerCheck[] } {
  const days = recentOwnDays(counted.days, now);
  const today = days.at(-1)?.date === day(now) ? days.pop()! : { date: day(now), checks: 0, fires: 0 };
  const result = record?.status === "failed" ? "failed" : fired ? "fired" : "quiet";
  const checks = counted.checks ?? [];
  return {
    days: [...days, { ...today, checks: today.checks + Number(record !== undefined), fires: today.fires + Number(fired) }],
    checks: record || fired ? [{ at: record?.at ?? new Date(now).toISOString(), result } as const, ...checks].slice(0, 10) : [...checks],
  };
}

export function ownTrigger(id: string, chat: string, entry: {
  spec: TriggerSpec; status: OwnTrigger["status"]; next?: number; lastFiredAt?: string;
  days?: readonly OwnTriggerDay[]; checks?: readonly OwnTriggerCheck[];
}, now = Date.now()): OwnTrigger {
  const { spec: { when, then, description }, status, next, lastFiredAt, days, checks } = entry;
  return {
    id, chatId: then.kind === "turn" && then.session === "new" ? null : chat, description: description ?? null, status,
    when: when.kind === "event" ? { kind: "event" } : when,
    nextAt: next === undefined ? null : new Date(next).toISOString(),
    lastCheck: checks?.[0] ?? null, lastFiredAt: lastFiredAt ?? null, skippedUntil: null, days: recentOwnDays(days, now),
  };
}
