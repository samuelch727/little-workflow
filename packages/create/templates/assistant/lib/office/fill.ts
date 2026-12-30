import type { Value } from "./sheet.ts";

// How a row of values goes on when somebody pulls the corner of a cell, as in Excel.

/** Names that come again and again, such as the days of a week, in English and in the language of the browser. */
function lists(): string[][] {
  const languages = [...new Set(["en", typeof navigator === "undefined" ? "en" : navigator.language])];
  return languages.flatMap(language => (["long", "short"] as const).flatMap(length => {
    const days = new Intl.DateTimeFormat(language, { weekday: length, timeZone: "UTC" }), months = new Intl.DateTimeFormat(language, { month: length, timeZone: "UTC" });
    return [Array.from({ length: 7 }, (_, day) => days.format(Date.UTC(2024, 0, 1 + day))), Array.from({ length: 12 }, (_, month) => months.format(Date.UTC(2024, month, 1)))];
  }));
}
const steady = (numbers: number[]) => numbers.slice(2).every((number, at) => Math.abs(number - numbers[at + 1]! - (numbers[1]! - numbers[0]!)) < 1e-9);
const around = (at: number, length: number) => (at % length + length) % length;
/** Without the small mistakes of a computer's numbers. */
const tidy = (number: number) => Number(number.toPrecision(14));

/** The value at any place of the row that `values` begin. Places before the first are below 0. `date` is for a day that stands alone. */
export function goesOn(values: Value[], date = false): (at: number) => Value {
  const again = (at: number) => values[around(at, values.length)]!;
  if (!values.length) return () => null;
  if (values.every(value => typeof value === "number")) {
    if (values.length === 1) return date ? at => values[0]! + at : again;
    if (steady(values)) return at => tidy(values[0]! + at * (values[1]! - values[0]!));
    // The straight line that comes closest.
    const middle = (values.length - 1) / 2, mean = values.reduce((sum, each) => sum + each, 0) / values.length;
    const slope = values.reduce((sum, each, at) => sum + (at - middle) * (each - mean), 0) / values.reduce((sum, _, at) => sum + (at - middle) ** 2, 0);
    return at => tidy(mean + (at - middle) * slope);
  }
  if (!values.every(value => typeof value === "string")) return again;
  for (const list of lists()) {
    const places = values.map(value => list.findIndex(each => each.toLowerCase() === value.toLowerCase()));
    if (places.includes(-1)) continue;
    const step = values.length === 1 ? 1 : around(places[1]! - places[0]!, list.length);
    if (places.every((place, at) => place === around(places[0]! + at * step, list.length))) return at => list[around(places[0]! + at * step, list.length)]!;
  }
  const parts = values.map(value => /^(.*?)(\d+)$/su.exec(value)), numbers = parts.map(part => Number(part?.[2]));
  if (parts.every(part => part && part[1] === parts[0]![1]) && steady(numbers)) {
    const [, words = "", digits = ""] = parts[0]!, step = values.length === 1 ? 1 : numbers[1]! - numbers[0]!;
    return at => { const number = numbers[0]! + at * step; return number < 0 ? again(at) : `${words}${String(number).padStart(digits.startsWith("0") ? digits.length : 0, "0")}`; };
  }
  return again;
}
