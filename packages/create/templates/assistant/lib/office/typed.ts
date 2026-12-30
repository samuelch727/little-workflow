import { whole, type Value } from "./sheet.ts";

// What somebody means by what they type into a cell, as in Excel: a number, a day, a time, a formula, or a text.

const amount = "(?:\\d{1,3}(?:,\\d{3})+|\\d+)?(?:\\.\\d*)?(?:[eE][+-]?\\d+)?";
const money: [RegExp, (places: boolean) => string][] = [
  [/^(?:NT\$)|NT\$$/u, places => `"NT$"#,##0${places ? ".00" : ""}`], [/^\$|\$$/u, places => `"$"#,##0${places ? ".00" : ""}`], [/^£|£$/u, places => `"£"#,##0${places ? ".00" : ""}`], [/^[¥￥]|[¥￥]$/u, places => `"¥"#,##0${places ? ".00" : ""}`],
  [/^€|€$/u, places => `#,##0${places ? ".00" : ""} "€"`],
];
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

const numberIn = (text: string) => text !== "" && /\d/u.test(text) && new RegExp(`^[+-]?${amount}$`, "u").test(text) ? Number(text.replaceAll(",", "")) : undefined;
/** Days since the end of 1899, which is how a workbook counts them. */
function dayOf(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year < 100 ? year + (year < 30 ? 2000 : 1900) : year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && year >= 0 && date.getUTCFullYear() >= 1900 ? date.getTime() / 86_400_000 + 25_569 : undefined;
}
function day(text: string, monthFirst: boolean): number | undefined {
  const [, year, month, date] = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/u.exec(text) ?? [];
  if (year) return dayOf(Number(year), Number(month), Number(date));
  const [, one, two, last] = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/u.exec(text) ?? [];
  if (one) return monthFirst ? dayOf(Number(last), Number(one), Number(two)) : dayOf(Number(last), Number(two), Number(one));
  const [, before, name, after, end] = /^(\d{1,2})?[ -]?([a-z]{3,9})\.?[ -]?(\d{1,2})?,?[ -](\d{4})$/iu.exec(text) ?? [], at = name ? months.indexOf(name.slice(0, 3).toLowerCase()) : -1, only = before ?? after;
  return at >= 0 && only && !(before && after) ? dayOf(Number(end), at + 1, Number(only)) : undefined;
}
function time(text: string): number | undefined {
  const [, hours, minutes, seconds, half] = /^(\d{1,2}):(\d\d)(?::(\d\d))?(?: ?([ap])m)?$/iu.exec(text) ?? [];
  if (!hours || Number(minutes) > 59 || Number(seconds ?? 0) > 59 || Number(hours) > (half ? 12 : 24)) return;
  const hour = half ? Number(hours) % 12 + (half.toLowerCase() === "p" ? 12 : 0) : Number(hours);
  return (hour * 3600 + Number(minutes) * 60 + Number(seconds ?? 0)) / 86_400;
}
/** Functions and cells in capitals, as Excel writes them. */
const written = (formula: string) => formula.replace(/"(?:[^"]|"")*"|'(?:[^']|'')+'!|[\p{L}_][\p{L}\p{N}_.]*\s*(?=\()|\$?[a-z]{1,3}\$?\d+(?![\p{L}\p{N}_(!])|(?<![\p{L}\p{N}_])\$?[a-z]{1,3}:\$?[a-z]{1,3}(?![\p{L}\p{N}_(!])/giu, part => /^["']/u.test(part) ? part : part.toUpperCase());

/** `code` is how the cell writes numbers. `number` is another one that fits better, when the cell has none of its own. */
export function understood(text: string, { code = "General", monthFirst = false, from1904 = false } = {}): { value: Value; number?: string } {
  const trimmed = text.trim(), isPlain = code === "General", like = (number: string) => isPlain ? { number } : {}, put = (days: number) => from1904 ? days - 1462 : days;
  if (code === "@" && !trimmed.startsWith("=")) return { value: quoted(text) };
  if (!trimmed) return { value: null };
  if (/^=./u.test(trimmed)) return { value: `=${written(whole(trimmed.slice(1)))}` };
  if (trimmed.startsWith("'")) return { value: quoted(trimmed.slice(1)) };
  if (/^(?:true|false)$/iu.test(trimmed)) return { value: trimmed.toLowerCase() === "true" };
  const less = /^\((.+)\)$/u.exec(trimmed)?.[1], signed = less ? `-${less}` : trimmed, places = /\.\d/u.test(signed);

  const plain = numberIn(signed);
  if (plain !== undefined && Number.isFinite(plain)) return { value: code.includes("%") && Math.abs(plain) >= 1 ? Number((plain / 100).toPrecision(14)) : plain, ...signed.includes(",") && like(places ? "#,##0.00" : "#,##0") };
  if (signed.endsWith("%")) { const part = numberIn(signed.slice(0, -1).trim()); if (part !== undefined) return { value: Number((part / 100).toPrecision(14)), ...code.includes("%") ? {} : { number: places ? "0.00%" : "0%" } }; }
  const minus = /^[+-]/u.exec(signed)?.[0] ?? "", rest = signed.slice(minus.length).trim(), sign = money.find(([sign]) => sign.test(rest));
  if (sign) { const part = numberIn(`${minus}${rest.replace(sign[0], "").trim()}`); if (part !== undefined) return { value: part, ...like(sign[1](places)) }; }

  const onDay = day(trimmed, monthFirst);
  if (onDay !== undefined) return { value: put(onDay), ...like("yyyy-mm-dd") };
  const alone = time(trimmed);
  if (alone !== undefined) return { value: alone, ...like("hh:mm") };
  const [, date = "", clock = ""] = /^(.+?)[ T](\d{1,2}:.+)$/u.exec(trimmed) ?? [], on = day(date.replace(/,$/u, ""), monthFirst), at = time(clock);
  if (on !== undefined && at !== undefined) return { value: put(on) + at, ...like("yyyy-mm-dd hh:mm") };
  return { value: quoted(text) };
}
/** A text stays a text, also when it looks like something else. */
const quoted = (text: string): string => /^(?:=.|\d{4}-\d\d-\d\d)/u.test(text) ? `'${text}` : text;
