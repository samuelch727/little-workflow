// The names of cells, such as B7, and what happens to them when rows and columns move.

export type Cell = { row: number; column: number };
export type Range = { from: Cell; to: Cell };

export const lastRow = 1_048_576, lastColumn = 16_384;

export function lettersOf(column: number) {
  let letters = "";
  for (let at = column; at > 0; at = Math.floor((at - 1) / 26)) letters = String.fromCharCode(65 + (at - 1) % 26) + letters;
  return letters;
}
export const numberOf = (letters: string) => [...letters.toUpperCase()].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
export const nameOf = ({ row, column }: Cell) => `${lettersOf(column)}${row}`;

export function cellAt(name: string): Cell | undefined {
  const [, letters, row] = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/iu.exec(name.trim()) ?? [];
  return letters && Number(row) > 0 ? { row: Number(row), column: numberOf(letters) } : undefined;
}
/** `B2`, `A1:C5`, `A:C` or `2:4`. */
export function rangeAt(name: string): Range | undefined {
  const [first = "", second = first] = name.trim().split(":");
  const from = cellAt(first), to = cellAt(second);
  if (from && to) return { from: { row: Math.min(from.row, to.row), column: Math.min(from.column, to.column) }, to: { row: Math.max(from.row, to.row), column: Math.max(from.column, to.column) } };
  if (/^\$?[A-Z]{1,3}$/iu.test(first) && /^\$?[A-Z]{1,3}$/iu.test(second)) {
    const ends = [first, second].map(each => numberOf(each.replace("$", ""))).sort((a, b) => a - b);
    return { from: { row: 1, column: ends[0]! }, to: { row: lastRow, column: ends[1]! } };
  }
  if (/^\$?\d+$/u.test(first) && /^\$?\d+$/u.test(second)) {
    const ends = [first, second].map(each => Number(each.replace("$", ""))).sort((a, b) => a - b);
    return { from: { row: ends[0]!, column: 1 }, to: { row: ends[1]!, column: lastColumn } };
  }
}
export const nameOfRange = ({ from, to }: Range) => from.row === to.row && from.column === to.column ? nameOf(from) : `${nameOf(from)}:${nameOf(to)}`;
export const isInside = ({ row, column }: Cell, { from, to }: Range) => row >= from.row && row <= to.row && column >= from.column && column <= to.column;

const reference = /"(?:[^"]|"")*"|(?<![\p{L}\p{N}_.$\]])(?:('(?:[^']|'')+'|[\p{L}_][\p{L}\p{N}_.]*)!)?(\$?[A-Z]{1,3}\$?\d{1,7}(?::\$?[A-Z]{1,3}\$?\d{1,7})?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?\d{1,7}:\$?\d{1,7})(?![\p{L}\p{N}_(.!])/gu;

/** Changes every cell that a formula names. `sheet` is the sheet in front of it, without its quotes. */
export const mapReferences = (formula: string, change: (name: string, sheet: string | undefined) => string) =>
  formula.replace(reference, (whole: string, sheet: string | undefined, name: string | undefined) => name === undefined ? whole : `${sheet === undefined ? "" : `${sheet}!`}${change(name, sheet?.replace(/^'|'$/gu, "").replaceAll("''", "'"))}`);

/** Rows or columns that are put in before `at`, or taken away from `at` on when `count` is negative. */
export type Shift = { axis: "row" | "column"; at: number; count: number };

/** Where a row or column is after that. Undefined when it is gone. */
export const moved = (place: number, { at, count }: Shift) => place < at ? place : count > 0 ? place + count : place < at - count ? undefined : place + count;

/** A name of cells after rows or columns moved. The dollars stay. Undefined when nothing of it is left. */
export function shifted(name: string, shift: Shift): string | undefined {
  const parts = name.split(":").map(part => /^(\$?)([A-Z]{0,3})(\$?)(\d{0,7})$/u.exec(part)!);
  const place = (part: RegExpExecArray) => shift.axis === "row" ? part[4] ? Number(part[4]) : undefined : part[2] ? numberOf(part[2]) : undefined;
  const put = ([, first, letters, second, row]: RegExpExecArray, to: number) => shift.axis === "row" ? `${first}${letters}${second}${to}` : `${first}${lettersOf(to)}${second}${row}`;
  const [from, to] = parts.map(place);
  if (from === undefined) return name;
  if (to === undefined) { const next = moved(from, shift); return next === undefined ? undefined : put(parts[0]!, next); }
  const last = shift.axis === "row" ? lastRow : lastColumn;
  const start = moved(from, shift) ?? shift.at, end = to === last ? to : moved(to, shift) ?? shift.at - 1;
  return end < start ? undefined : `${put(parts[0]!, start)}:${put(parts[1]!, Math.min(end, last))}`;
}
export const shiftFormula = (formula: string, shift: Shift, isHere: (sheet: string | undefined) => boolean) => mapReferences(formula, (name, sheet) => isHere(sheet) ? shifted(name, shift) ?? "#REF!" : name);

/** A formula as it is when it is copied somewhere else. What has a dollar stays. */
export const copied = (formula: string, rows: number, columns: number) => mapReferences(formula, name => {
  const parts = name.split(":").map(part => {
    const [, first, letters, second, row] = /^(\$?)([A-Z]{0,3})(\$?)(\d{0,7})$/u.exec(part)!;
    const column = letters && !first ? numberOf(letters) + columns : letters && numberOf(letters), line = row && !(second || !letters && first) ? Number(row) + rows : row;
    if (typeof column === "number" && column < 1 || typeof line === "number" && line < 1) return;
    return `${first}${column ? lettersOf(column) : ""}${second}${line}`;
  });
  return parts.includes(undefined) ? "#REF!" : parts.join(":");
});
