import { Refused } from "../refused.ts";
import { sheetChanges } from "../office/checks.ts";
import type { LiveName } from "./kinds.ts";

// What a page sends goes into a file and into the pages of others. These say no to anything that is not a change.

const refuse = (): never => { throw new Refused(400, "This is not a change of a document."); };
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isPlace = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const isPlaces = (value: unknown) => Array.isArray(value) && value.length === 2 && value.every(isPlace);
/** What an element or an attribute can be called. */
const isName = (value: unknown) => typeof value === "string" && /^[\p{L}_][\p{L}\p{N}_.-]*$/u.test(value);
const isPrefix = (value: unknown) => value === undefined || value === "" || value === null || isName(value);
const isXmlText = (value: unknown) => typeof value === "string" && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(value);
const isId = (value: unknown) => typeof value === "string" && value.length > 0 && value.length < 400;

function checkAttributes(attributes: unknown) {
  if (!Array.isArray(attributes)) return refuse();
  for (const each of attributes) if (!isObject(each) || !isName(each.localName ?? each.local) || !isXmlText(each.value) || !isPrefix(each.prefix) || !isXmlText(each.namespaceUri ?? each.ns ?? "")) refuse();
}
function checkNode(node: unknown, depth = 0) {
  if (!isObject(node) || !isId(node.id) || depth > 200) return refuse();
  if (node.children === undefined) { if (!isXmlText(node.value)) refuse(); return; }
  if (!Array.isArray(node.children) || !isName(node.localName ?? node.local) || !isPrefix(node.prefix) || !isXmlText(node.namespaceUri ?? node.ns)) return refuse();
  checkAttributes(node.attributes ?? node.attrs);
  for (const each of node.children) checkNode(each, depth + 1);
}
function checkDifference(change: unknown, depth = 0) {
  if (!isObject(change) || !isId(change.id) || depth > 200) return refuse();
  if (change.attributes !== undefined) checkAttributes(change.attributes);
  if (change.value !== undefined && !isXmlText(change.value)) refuse();
  if (change.children === undefined) return;
  if (!Array.isArray(change.children)) return refuse();
  for (const each of change.children) { if (Array.isArray(each)) { if (!isPlaces(each)) refuse(); } else if (isObject(each) && "new" in each) checkNode(each.new, depth + 1); else checkDifference(each, depth + 1); }
}
/** The names of parts begin with a slash and don't go anywhere else. */
const isPart = (name: string) => /^\/(?:[^/\\]+\/)*[^/\\]+$/u.test(name) && !/(?:^|\/)\.\.?(?:\/|$)/u.test(name) && name.length < 300;

const isBase64 = (value: unknown) => typeof value === "string" && /^[\w+/]*={0,2}$/u.test(value);
function checkSheetOp(op: unknown) {
  if (!isObject(op) || !isId(op.id) || "file" in op || !isObject(op.change)) return refuse();
  try { sheetChanges([op.change]); } catch { refuse(); }
  if (typeof op.change.sheet !== "string" && !("addSheet" in op.change)) refuse();
  if ("picture" in op.change ? !isObject(op.picture) || !isBase64(op.picture.data) || typeof op.picture.mediaType !== "string" : op.picture !== undefined) refuse();
}

/** The marks that the tools of the viewer make. The boxes of a form and links are not among them. */
const markTypes = new Set([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15]);
const isPlain = (value: unknown, depth = 0): boolean => value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value) || depth < 8 && typeof value === "object" && Object.values(value).every(each => isPlain(each, depth + 1));
function checkMark(id: string, mark: unknown) {
  if (mark === null) return;
  if (!isObject(mark) || !isObject(mark.annotation) || mark.annotation.id !== id || !markTypes.has(mark.annotation.type as number) || !isPlace(mark.annotation.pageIndex) || !isPlain(mark.annotation)) return refuse();
  if (mark.picture !== undefined && (!isObject(mark.picture) || !isBase64(mark.picture.data) || !/^(?:image\/(?:png|jpeg)|application\/pdf)$/u.test(String(mark.picture.mediaType)))) refuse();
}

export function checkChange(kind: LiveName, change: unknown) {
  if (kind === "markdown") {
    if (!Array.isArray(change) || !change.every(each => typeof each === "string" || isPlaces(each))) refuse();
    return;
  }
  if (kind === "pdf") {
    if (!isObject(change) || "file" in change) return refuse();
    const { marks = {}, fields = {}, without = {} } = change;
    if (!isObject(marks) || !isObject(fields) || !isObject(without) || !Object.values(fields).every(isXmlText) || !Object.values(without).every(names => Array.isArray(names) && names.every(name => typeof name === "string"))) return refuse();
    for (const [id, mark] of Object.entries(marks)) if (isId(id)) checkMark(id, mark); else refuse();
    return;
  }
  if (kind === "sheet") {
    if (!Array.isArray(change)) return refuse();
    for (const each of change) if (!isPlaces(each)) checkSheetOp(each);
    return;
  }
  if (!isObject(change) || !isObject(change.trees) || !isObject(change.files)) return refuse();
  for (const [name, each] of Object.entries(change.trees)) {
    if (!isPart(name)) refuse();
    if (each === null) continue;
    if (isObject(each) && "new" in each && !("id" in each)) checkNode(each.new); else checkDifference(each);
  }
  for (const [name, each] of Object.entries(change.files)) if (!isPart(name) || each !== null && !isBase64(each)) refuse();
}
