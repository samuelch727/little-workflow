import type { Picture } from "../office/package.ts";
import { cellAt, lastColumn, lastRow, lettersOf, moved, nameOf, rangeAt, shifted, shiftFormula, type Shift } from "../office/references.ts";
import { fromBase64, toBase64 } from "./bundles.ts";
import { changeSheet, renamedIn, Workbook, type SheetChange, type Value } from "../office/sheet.ts";

// A workbook is the file that it began with, and what people did to it since then, in order. When two people change it at
// the same time, one goes after the other, and its cells move along with the rows and columns that the first one put in.

/** One thing that somebody did. `file` puts another workbook in the place of everything before it. */
export type SheetOp = SheetEdit | { id: string; file: string };
export type SheetEdit = { id: string; change: SheetChange; picture?: { data: string; mediaType: string } };
export type SheetState = { file: Uint8Array; ops: readonly SheetOp[] };
/** `[from, to]` stands for what stayed, by its places before. */
export type SheetDifference = ([number, number] | SheetOp)[];

export const readSheetFile = (file: Uint8Array): SheetState => ({ file, ops: [] });

/** The files that came out before, so that only what is new has to be made. */
const made = new WeakMap<Uint8Array, { ops: readonly SheetOp[]; bytes: Uint8Array }[]>();
/** What comes back from the app is the same, but not the same object. */
export const isSame = (one: SheetOp | undefined, other: SheetOp | undefined) => one === other || one !== undefined && one.id === other?.id && JSON.stringify(one) === JSON.stringify(other);
export const begins = (ops: readonly SheetOp[], first: readonly SheetOp[]) => first.length <= ops.length && first.every((op, at) => isSame(op, ops[at]));

/** The workbook as it is now. Its formulas are not worked out again. */
export function writeSheetFile({ file, ops }: SheetState): Uint8Array {
  const known = made.get(file) ?? [], last = known.filter(each => begins(ops, each.ops)).sort((a, b) => b.ops.length - a.ops.length)[0];
  if (last?.ops.length === ops.length) return last.bytes;
  let bytes = last?.bytes ?? file, rest = ops.slice(last?.ops.length ?? 0);
  const whole = rest.findLastIndex(op => "file" in op);
  if (whole >= 0) { bytes = fromBase64((rest[whole] as { file: string }).file); rest = rest.slice(whole + 1); }
  bytes = doneTo(bytes, rest);
  keep({ file, ops }, bytes);
  return bytes;
}
function keep({ file, ops }: SheetState, bytes: Uint8Array) { made.set(file, [{ ops, bytes }, ...(made.get(file) ?? []).slice(0, 2)]); }
function doneTo(bytes: Uint8Array, ops: readonly SheetOp[]) {
  const all = ops.filter(op => "change" in op);
  if (!all.length) return bytes;
  try { return changeSheet(bytes, all.map(({ change }) => change), picturesOf(all)); } catch {
    // What does not go any more is left out, for example a second sheet with the same name.
    for (const op of all) try { bytes = changeSheet(bytes, [op.change], picturesOf([op])); } catch { /* It is as if nobody had done it. */ }
    return bytes;
  }
}
function picturesOf(ops: SheetEdit[]) {
  const pictures = ops.flatMap(({ change, picture }) => "picture" in change && picture ? [picture] : []);
  let at = 0;
  return (): Picture => { const picture = pictures[at++]!; return { data: fromBase64(picture.data), mediaType: picture.mediaType }; };
}

/** Does what the assistant or the app wants, or says why it can't be done. */
export function changedSheet(state: SheetState, changes: SheetChange[], version: string, findPicture?: (name: string) => Picture): SheetState {
  const bytes = writeSheetFile(state), names = [...new Workbook(bytes).names], ops: SheetOp[] = [];
  const next = changeSheet(bytes, changes, findPicture);
  changes.forEach((change, at) => {
    const sheet = names.find(each => each.toLowerCase() === change.sheet?.trim().toLowerCase()) ?? names[0]!, id = `${version}.${at}`;
    if ("addSheet" in change) names.push(change.addSheet);
    else if ("rename" in change) names[names.indexOf(sheet)] = change.rename;
    else if ("remove" in change) names.splice(names.indexOf(sheet), 1);
    const picture = "picture" in change ? findPicture!(change.picture) : undefined;
    ops.push({ id, change: "addSheet" in change ? change : { ...change, sheet }, ...picture && { picture: { data: toBase64(picture.data), mediaType: picture.mediaType } } });
  });
  const changed = { file: state.file, ops: [...state.ops, ...ops] };
  keep(changed, next);
  return changed;
}

const linesOf = (at: number | string) => typeof at === "number" ? at : /^\d+$/u.test(at) ? Number(at) : rangeAt(at)?.from.column ?? 1;
function shiftOf(change: SheetChange): Shift | undefined {
  if ("insertRows" in change) return { axis: "row", at: linesOf(change.insertRows.at), count: change.insertRows.count ?? 1 };
  if ("deleteRows" in change) return { axis: "row", at: linesOf(change.deleteRows.at), count: -(change.deleteRows.count ?? 1) };
  if ("insertColumns" in change) return { axis: "column", at: linesOf(change.insertColumns.at), count: change.insertColumns.count ?? 1 };
  if ("deleteColumns" in change) return { axis: "column", at: linesOf(change.deleteColumns.at), count: -(change.deleteColumns.count ?? 1) };
}
const isShift = (change: SheetChange) => shiftOf(change) !== undefined;
/** Whether what comes after it has to look elsewhere for its cells. */
const moves = (change: SheetChange) => isShift(change) || "dropDrawing" in change || "rename" in change || "remove" in change || "addSheet" in change;

/** What takes a change back, as far as the places of the others go. */
function opposite(change: SheetChange): SheetChange | undefined {
  const { sheet } = change;
  if ("insertRows" in change) return { sheet, deleteRows: change.insertRows };
  if ("deleteRows" in change) return { sheet, insertRows: change.deleteRows };
  if ("insertColumns" in change) return { sheet, deleteColumns: change.insertColumns };
  if ("deleteColumns" in change) return { sheet, insertColumns: change.deleteColumns };
  if ("rename" in change) return { sheet: change.rename, rename: sheet! };
  if ("addSheet" in change) return { sheet: change.addSheet, remove: true };
}

const like = (one: string | undefined, other: string | undefined) => one?.toLowerCase() === other?.toLowerCase();

/** The same change after somebody else made `by` first. Nothing when its cells or its sheet are gone. */
export function through(change: SheetChange, by: SheetChange): SheetChange | undefined {
  if (!moves(by) || "addSheet" in by) return change;
  const next = thePlaces(change, by);
  return next && JSON.stringify(next) === JSON.stringify(change) ? change : next;
}
function thePlaces(change: SheetChange, by: SheetChange): SheetChange | undefined {
  const isIt = !("addSheet" in change) && like(change.sheet, by.sheet);
  if ("dropDrawing" in by) {
    const name = "moveDrawing" in change ? "moveDrawing" : "dropDrawing", number = (change as { moveDrawing?: number; dropDrawing?: number })[name];
    return !isIt || number === undefined || number < by.dropDrawing ? change : number === by.dropDrawing ? undefined : { ...change, [name]: number - 1 } as SheetChange;
  }
  // What is copied can stand in another sheet.
  if ("copy" in change && change.from !== undefined && like(change.from, by.sheet)) {
    if ("remove" in by) return undefined;
    const shift = shiftOf(by), copy = shift ? shifted(change.copy, shift) : change.copy;
    if (!copy) return undefined;
    const next = { ...change, copy, ..."rename" in by && { from: by.rename } };
    const to = isIt && shift ? shifted(change.to, shift) : change.to;
    return to ? { ...next, to, ...isIt && "rename" in by && { sheet: by.rename } } : undefined;
  }
  if ("remove" in by) return isIt ? undefined : change;
  if ("rename" in by) return withFormulas(isIt ? { ...change, sheet: by.rename } : change, formula => renamedIn(formula, by.sheet!, by.rename));
  const shift = shiftOf(by)!, told = withFormulas(change, formula => shiftFormula(formula, shift, of => of === undefined ? isIt : like(of, by.sheet)));
  return isIt ? withPlaces(told, shift) : told;
}
function withFormulas(change: SheetChange, next: (formula: string) => string): SheetChange {
  const value = (each: Value) => typeof each === "string" && /^=./u.test(each) ? `=${next(each.slice(1))}` : each;
  if ("set" in change) return { ...change, set: Object.fromEntries(Object.entries(change.set).map(([name, each]) => [name, value(each)])) };
  if ("rows" in change) return { ...change, rows: change.rows.map(row => row.map(value)) };
  return change;
}
function withPlaces(change: SheetChange, shift: Shift): SheetChange | undefined {
  const cells = (name: string) => shifted(name.trim(), shift), keys = <Each>(record: Record<string, Each>) => Object.fromEntries(Object.entries(record).flatMap(([name, each]) => { const next = cells(name); return next ? [[next, each]] : []; }));
  /** A place for something new. It stays near when its own is gone. */
  const near = (name: string) => cells(name) ?? nameOf({ ...cellAt(name)!, [shift.axis]: shift.at });
  const some = <Each>(record: Record<string, Each>) => Object.keys(record).length > 0;
  if ("set" in change) { const set = keys(change.set); return some(set) ? { ...change, set } : undefined; }
  if ("rows" in change) {
    const { row, column } = cellAt(change.at ?? "A1")!, wide = Math.max(0, ...change.rows.map(each => each.length));
    const from = shift.axis === "row" ? row : column, to = from + (shift.axis === "row" ? change.rows.length : wide) - 1;
    if (to < shift.at) return change;
    if (from >= shift.at + Math.max(0, -shift.count)) return { ...change, at: cells(nameOf({ row, column }))! };
    // It goes right through. Then each cell has its own place.
    return withPlaces({ sheet: change.sheet, set: Object.fromEntries(change.rows.flatMap((values, down) => values.map((value, right) => [nameOf({ row: row + down, column: column + right }), value]))) }, shift);
  }
  const one = <Name extends string>(name: Name, value: string | null) => { const next = value === null ? null : cells(value); return next === undefined ? undefined : { ...change, [name]: next } as SheetChange; };
  if ("clear" in change) return one("clear", change.clear);
  if ("format" in change) { const format = change.format.split(",").flatMap(each => cells(each) ?? []).join(","); return format ? { ...change, format } : undefined; }
  if ("widths" in change) { const widths = keys(change.widths); return some(widths) ? { ...change, widths } : undefined; }
  if ("heights" in change) { const heights = keys(change.heights); return some(heights) ? { ...change, heights } : undefined; }
  if ("hide" in change) return one("hide", change.hide);
  if ("show" in change) return one("show", change.show);
  if ("merge" in change) return one("merge", change.merge);
  if ("unmerge" in change) return one("unmerge", change.unmerge);
  if ("freeze" in change) return change.freeze === null ? change : { ...change, freeze: near(change.freeze) };
  if ("filter" in change) return one("filter", change.filter);
  if ("sort" in change) { const sort = cells(change.sort), by = cells(change.by); return sort && by ? { ...change, sort, by } : undefined; }
  if ("chart" in change) { const data = cells(change.data); return data ? { ...change, data, ...change.at && { at: near(change.at) } } : undefined; }
  if ("picture" in change || "moveDrawing" in change) return { ...change, at: near(change.at) };
  if ("copy" in change) { const copy = change.from === undefined ? cells(change.copy) : change.copy, to = cells(change.to); return copy && to ? { ...change, copy, to } : undefined; }
  const own = shiftOf(change);
  if (!own || own.axis !== shift.axis) return change;
  if (own.count > 0) return withLines(change, moved(own.at, shift) ?? shift.at, own.count);
  const last = own.at - own.count - 1, left = own.axis === "row" ? shifted(`${own.at}:${last}`, shift) : shifted(`${lettersOf(own.at)}:${lettersOf(last)}`, shift);
  const range = left ? rangeAt(left)! : undefined;
  return range && withLines(change, range.from[own.axis], range.to[own.axis] - range.from[own.axis] + 1);
}
function withLines({ sheet, ...change }: SheetChange, at: number, count: number): SheetChange { return { sheet, [Object.keys(change)[0]!]: { at, count } } as SheetChange; }

/** `change` after all of `by`, and `by` after `change`. */
function crossed(change: SheetChange, by: SheetChange[]): [SheetChange | undefined, SheetChange[]] {
  let now: SheetChange | undefined = change;
  const next: SheetChange[] = [];
  for (const each of by) {
    const moved = now && moves(now) ? through(each, now) : each;
    if (moved) next.push(moved);
    now = now && through(now, each);
  }
  return [now, next];
}
const withChange = (op: SheetEdit, change: SheetChange): SheetOp => change === op.change ? op : { ...op, change };

/** The list without some of it. `back` is what this did to the places at the end of it. */
function without(ops: readonly SheetOp[], gone: ReadonlySet<string>): { ops: readonly SheetOp[]; back: SheetChange[] } {
  if (!gone.size) return { ops, back: [] };
  const kept: SheetOp[] = [];
  let back: SheetChange[] = [];
  for (const op of ops) {
    if (gone.has(op.id)) { const undone = "change" in op && opposite(op.change); if (undone) back = [undone, ...back]; continue; }
    if (!back.length || "file" in op) { kept.push(op); continue; }
    const [now, next] = crossed(op.change, back);
    back = next;
    if (now) kept.push(withChange(op, now));
  }
  return { ops: kept, back };
}
const idsOf = (ops: readonly SheetOp[]) => new Set(ops.map(({ id }) => id));
const missing = (ops: readonly SheetOp[], ids: ReadonlySet<string>) => new Set(ops.flatMap(({ id }) => ids.has(id) ? [] : [id]));

/** `mine` goes after `theirs`, so where both did something to a cell it is mine that counts. */
export function mergeSheets(base: SheetState, mine: SheetState, theirs: SheetState): SheetState {
  if (mine === base || mine === theirs) return theirs;
  if (theirs === base) return mine;
  const known = idsOf(base.ops), mineIds = idsOf(mine.ops), theirIds = idsOf(theirs.ops);
  const goneByMine = missing(base.ops, mineIds), goneByTheirs = missing(base.ops, theirIds);
  const kept = without(theirs.ops, goneByMine).ops, theirNew = kept.filter(({ id }) => !known.has(id)), mineNew = mine.ops.filter(({ id }) => !known.has(id) && !theirIds.has(id));
  const changesOf = (ops: readonly SheetOp[]) => ops.flatMap(op => "change" in op && moves(op.change) ? [op.change] : []);

  // Another file takes the place of what was there when it was made. What the others did since then goes on top of it.
  const whole = mineNew.findLastIndex(op => "file" in op), first = mineNew.slice(0, whole + 1), result: SheetOp[] = whole < 0 ? [...kept] : [...kept.filter(({ id }) => known.has(id)), ...first, ...theirNew];
  let by = [...whole < 0 ? without(without(base.ops, goneByMine).ops, goneByTheirs).back : [], ...changesOf(theirNew)];
  for (const op of mineNew.slice(whole + 1)) {
    if ("file" in op) continue;
    let [now, next] = crossed(op.change, by);
    const wanted = now && "addSheet" in now ? now.addSheet : now && "rename" in now ? now.rename : undefined;
    const taken = new Set(by.flatMap(each => "addSheet" in each ? [each.addSheet.toLowerCase()] : "rename" in each ? [each.rename.toLowerCase()] : []));
    if (now && wanted !== undefined && taken.has(wanted.toLowerCase())) {
      let number = 2, name = wanted;
      while (taken.has(name.toLowerCase())) name = `${wanted.slice(0, 26)} (${number++})`;
      now = "addSheet" in now ? { addSheet: name } : { ...now, rename: name } as SheetChange;
      // From here on, that name in what is mine means my own sheet.
      next = [{ sheet: wanted, rename: name }, ...next];
    }
    by = next;
    if (now) result.push(withChange(op, now));
  }
  return result.length === theirs.ops.length && begins(result, theirs.ops) ? theirs : { file: theirs.file, ops: result };
}

/** Another file for the same document, for example an earlier version that somebody brought back. */
export function alignSheet(base: SheetState, next: SheetState, version: string): SheetState {
  return next.file === base.file ? next : { file: base.file, ops: [...base.ops, { id: `${version}.f`, file: toBase64(next.ops.length ? writeSheetFile(next) : next.file) }] };
}

/** After the app started again: `now` is what it had saved, and this is what this tab did since then. */
export function againOnSheet(saved: SheetState, current: SheetState, now: SheetState): SheetState {
  const known = idsOf(saved.ops), rest = current.ops.filter(({ id }) => !known.has(id));
  return rest.length ? { file: now.file, ops: [...now.ops, ...rest] } : now;
}

export function sheetDifference(before: SheetState, after: SheetState): SheetDifference | undefined {
  const places = new Map(before.ops.map((op, at) => [op.id, at])), difference: SheetDifference = [];
  let same = before.ops.length === after.ops.length;
  after.ops.forEach((op, now) => {
    const at = places.get(op.id), stays = at !== undefined && isSame(before.ops[at], op), last = difference.at(-1);
    if (!stays) { difference.push(op); same = false; return; }
    if (at !== now) same = false;
    if (Array.isArray(last) && last[1] === at) last[1]++; else difference.push([at, at + 1]);
  });
  return same ? undefined : difference;
}
export const changedOps = (before: SheetState, difference: SheetDifference): SheetState => ({ file: before.file, ops: difference.flatMap(each => Array.isArray(each) ? before.ops.slice(each[0], each[1]) : [each]) });

/** Whether it touches only what stands in cells and how they look. */
export const isOfCells = (change: SheetChange) => "set" in change || "rows" in change || "clear" in change || "format" in change;
/** The parts of a sheet that such a change touches. */
export function placesOf(change: SheetChange) {
  if ("set" in change) return Object.keys(change.set).flatMap(name => rangeAt(name) ?? []);
  if ("rows" in change) { const from = cellAt(change.at ?? "A1")!; return [{ from, to: { row: Math.min(lastRow, from.row + change.rows.length - 1), column: Math.min(lastColumn, from.column + Math.max(0, ...change.rows.map(row => row.length)) - 1) } }]; }
  return ("clear" in change ? [change.clear] : "format" in change ? change.format.split(",") : []).flatMap(name => rangeAt(name) ?? []);
}
