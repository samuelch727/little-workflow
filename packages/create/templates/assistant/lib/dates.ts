import type { AgentTrigger } from "@little-stack/littledb/agents/client";
import type { Schedule } from "../agents/assistant/functions.ts";

/** Dates and times in words. Every one is in the person's own time zone. */

const time = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long" });
const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long" });
const dateAndYear = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "long", year: "numeric" });

const startOfDay = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
const daysAgo = (at: Date) => Math.round((startOfDay(new Date()) - startOfDay(at)) / 86_400_000);

export const timeWords = (at: string) => time.format(new Date(at));

/** Today, Yesterday, Tomorrow, Monday, 14 December or 14 December 2025. */
export function dayWords(at: string) {
  const day = new Date(at);
  const ago = daysAgo(day);
  if (ago === 0) return "Today";
  if (ago === 1) return "Yesterday";
  if (ago === -1) return "Tomorrow";
  if (ago > 1 && ago < 7) return weekday.format(day);
  return (day.getFullYear() === new Date().getFullYear() ? date : dateAndYear).format(day);
}

/** The same words in the middle of a sentence. */
export const inSentence = (words: string) => words.replace(/^(?:Today|Yesterday|Tomorrow)/u, day => day.toLowerCase());

/** The time for something of today, and the day for anything older. */
export const sinceWords = (at: string) => daysAgo(new Date(at)) === 0 ? timeWords(at) : dayWords(at);

export const momentWords = (at: string) => `${dayWords(at)}, ${timeWords(at)}`;

const weekdays = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays"];
const units: Record<string, [one: string, more: string]> = { s: ["second", "seconds"], m: ["minute", "minutes"], h: ["hour", "hours"], d: ["day", "days"] };

/** How often something is checked: "Every hour", "Weekdays at 09:00", "Once, 26 December, 09:00". `once` is a reminder that comes a single time. */
export function whenWords(when: AgentTrigger["when"], once = false) {
  if (when.kind === "event") return "When something happens";
  if (when.kind === "at") return `Once, ${inSentence(momentWords(when.at))}`;
  if (when.kind === "every") {
    const [, count, unit] = /^(\d+)([smhd])$/u.exec(when.every) ?? [];
    const names = units[unit ?? ""];
    if (once) return `Once, after ${names ? `${count} ${names[count === "1" ? 0 : 1]}` : when.every}`;
    return names ? `Every ${count === "1" ? names[0] : `${count} ${names[1]}`}` : `Every ${when.every}`;
  }
  const [, minute, hour, days] = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[0-7]|1-5|0,6|6,0)$/u.exec(when.cron) ?? [];
  const zone = zoneWords(when.timezone);
  const often = once ? ", only once" : "";
  if (!days) return `On the schedule ${when.cron}${zone}${often}`;
  const on = days === "*" ? "Every day" : days === "1-5" ? "Weekdays" : days.length > 1 ? "Weekends" : weekdays[Number(days)];
  return `${on} at ${hour!.padStart(2, "0")}:${minute!.padStart(2, "0")}${zone}${often}`;
}

/** The person's own time zone needs no words. */
const zoneWords = (timeZone: string) => timeZone === Intl.DateTimeFormat().resolvedOptions().timeZone ? "" : ` (${timeZone.split("/").at(-1)!.replaceAll("_", " ")} time)`;

/** When a page does something by itself, in the same words. */
export function scheduleWords(schedule: Schedule) {
  if ("every" in schedule) return whenWords({ kind: "every", every: schedule.every });
  const days = [...new Set(schedule.days)].sort();
  const names: Record<string, string> = { "": "Every day", "0123456": "Every day", "12345": "Weekdays", "06": "Weekends" };
  return `${names[days.join("")] ?? days.map(day => weekdays[day]).join(", ")} at ${schedule.at}${zoneWords(schedule.timeZone)}`;
}

/** A page keeps a moment as the milliseconds since 1970. A column has moments when everything in it is one between 2001 and 2100. */
export const isMoment = (values: unknown[]) => values.some(value => value != null) && values.every(value => value == null || typeof value === "number" && Number.isInteger(value) && value > 978_307_200_000 && value < 4_102_444_800_000);

/** Such as 640 KB or 12 MB. */
export const sizeWords = (bytes: number) => bytes < 1_000_000 ? `${Math.ceil(bytes / 1000)} KB` : `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 1 : 0)} MB`;
