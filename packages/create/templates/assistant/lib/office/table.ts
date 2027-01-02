import type { Sheet } from "../store.ts";
import { lettersOf } from "./references.ts";
import { dayOf, Workbook } from "./sheet.ts";
import { Unreadable } from "./unreadable.ts";

/** A sheet as a table: the first row with something in it has the names, and each row after it is one thing. A date is written as 2026-12-31. */
export function tableOf(bytes: Uint8Array, name?: string): Sheet {
  const book = new Workbook(bytes), sheet = name === undefined ? book.sheet() : book.sheet(name), lines = new Map<number, Map<number, string | number | boolean>>();
  for (const { row, column, element } of sheet.cells()) {
    const value = sheet.value(element), kept = typeof value === "string" ? value.trim() : typeof value === "number" && book.styles.isDate(Number(element.getAttribute("s") ?? 0)) ? dayOf(book.is1904 ? value + 1462 : value) : value;
    if (kept === null || kept === "") continue;
    if (!lines.has(row)) lines.set(row, new Map());
    lines.get(row)!.set(column, kept);
  }
  const [head, ...rest] = [...lines.entries()].sort(([a], [b]) => a - b).map(([, line]) => line);
  if (!head || !rest.length) throw new Unreadable(`The sheet "${sheet.name}" has no table: a row with the names of the columns, and rows under it.`);
  const places = [...new Set([head, ...rest].flatMap(line => [...line.keys()]))].sort((a, b) => a - b), taken = new Set<string>();
  const columns = places.map(place => {
    const own = String(head.get(place) ?? `Column ${lettersOf(place)}`).replace(/\s+/gu, " ");
    let free = own;
    for (let count = 2; taken.has(free.toLowerCase()); count++) free = `${own} ${count}`;
    taken.add(free.toLowerCase());
    return free;
  });
  return { columns, rows: rest.map(line => places.map(place => line.get(place) ?? null)) };
}
