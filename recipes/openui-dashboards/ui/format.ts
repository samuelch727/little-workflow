export type Format = "number" | "percent" | "days" | undefined;

const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const months = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });

export function printValue(value: unknown, format?: Format): string {
  if (typeof value !== "number") return value === null || value === undefined ? "" : String(value);
  const text = whole.format(value);
  if (format === "percent") return `${text}%`;
  if (format === "days") return `${text} ${value === 1 ? "day" : "days"}`;
  return text;
}

/** Axis ticks leave the unit to the title, except percent, which is one character. */
export function printTick(value: unknown, format?: Format): string {
  return printValue(value, format === "percent" ? "percent" : "number");
}

const month = /^(\d{4})-(\d{2})$/;
export const isMonth = (value: unknown): value is string => typeof value === "string" && month.test(value);

export function printGroup(value: unknown): string {
  const match = typeof value === "string" ? month.exec(value) : null;
  return match ? months.format(Date.UTC(Number(match[1]), Number(match[2]) - 1)) : String(value ?? "");
}

/** "perPerson" -> "Per person", "ratePct" -> "Rate". */
export function printKey(key: string): string {
  const words = key.replace(/Pct$/, "").replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
