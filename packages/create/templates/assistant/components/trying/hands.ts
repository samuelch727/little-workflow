import type { UserEvent } from "@testing-library/user-event";
import type { Step } from "../../agents/assistant/try.ts";
import { putExample } from "./files.ts";
import { isShown, nameOf, roleOf, valueOf, writable, wordsFor } from "./told.ts";

// Finds things in a page by their words, and uses them as a person does with a mouse and a keyboard.

/** Something that a person could not do either. */
export class CannotDo extends Error {}

const plain = (words: string) => words.replace(/\s+/gu, " ").trim().toLowerCase();
const list = (all: string[], most = 30, things = [...new Set(all)]) => things.length ? [...things.slice(0, most), ...things.length > most ? [`${things.length - most} more`] : []].join(", ") : "nothing";
const usable = () => [...document.body.querySelectorAll("a[href], button, input, select, textarea, [role], [tabindex]")].filter(element => roleOf(element) && isShown(element));
const among = <Thing,>(things: Thing[], namesOf: (thing: Thing) => string[], words: string) => {
  const names = things.map(thing => namesOf(thing).map(plain)), wanted = plain(words);
  const same = things.filter((_, at) => names[at]!.includes(wanted));
  return same.length ? same : things.filter((_, at) => names[at]!.some(name => name.includes(wanted)));
};
/** Without spaces and the marks between two parts, because nobody sees where one part of a page ends. */
const bare = (words: string) => plain(words).replace(/[\s|]+/gu, "");
const wordsIn = (element: Element) => bare([element.textContent, ...[...element.querySelectorAll("input, textarea, select")].map(field => valueOf(field) ?? "")].join(" "));

const textOf = (element?: Element | null) => (element?.textContent ?? "").replace(/\s+/gu, " ").trim();
const cellOf = (thing: Element) => thing.closest<HTMLTableCellElement>("td, th");
const headOf = (cell: HTMLTableCellElement | null) => cell?.closest("table")?.rows[0]?.cells[cell.cellIndex];
const headingOver = (thing: Element) => [...document.body.querySelectorAll("h1, h2, h3, h4, h5, h6, [role=heading], legend")].findLast(heading => heading.compareDocumentPosition(thing) & Node.DOCUMENT_POSITION_FOLLOWING);

/** The things that these words are closest to: in the same row or box, in the column under them, or below them as a heading. */
function closest(things: Element[], words: string) {
  const wanted = bare(words), has = (element?: Element | null) => element && wordsIn(element).includes(wanted);
  const counts = things.map(thing => {
    let around = thing.parentElement;
    while (around && !has(around)) around = around.parentElement;
    const head = headOf(cellOf(thing)), heading = headingOver(thing);
    return Math.min(
      around ? things.filter(other => around.contains(other)).length : Infinity,
      has(head) ? things.filter(other => headOf(cellOf(other)) === head).length : Infinity,
      has(heading) ? things.filter(other => headingOver(other) === heading).length : Infinity,
    );
  });
  const fewest = Math.min(...counts);
  return fewest === Infinity ? [] : things.filter((_, at) => counts[at] === fewest);
}

function one(things: Element[], words: string, place?: string) {
  let found = things;
  if (place !== undefined) {
    found = closest(things, place);
    // "Mon, Late" is a row and a column.
    if (!found.length) found = place.split(/\s*[,|>]\s*/u).filter(Boolean).reduce(closest, things);
  }
  if (found.length === 1) return found[0]!;
  if (!found.length) throw new CannotDo(`There is no "${words}" in "${place}". There is one in ${list(things.map(thing => placeOf(thing, things)), 12)}.`);
  throw new CannotDo(`There are ${found.length} "${words}"${place === undefined ? "" : ` in "${place}"`}: in ${list(found.map(thing => placeOf(thing, found)), 12)}. Say with \`in\` which one.`);
}

/** Words that only this one has beside it. */
function placeOf(thing: Element, things: Element[]) {
  const cell = cellOf(thing), row = cell?.closest("tr")?.cells[0];
  if (cell) return JSON.stringify([row !== cell && textOf(row), textOf(headOf(cell))].filter(Boolean).join(", "));
  let around = thing;
  while (around.parentElement && !things.some(other => other !== thing && around.parentElement!.contains(other))) around = around.parentElement;
  const texts = document.createTreeWalker(around, NodeFilter.SHOW_TEXT), words: string[] = [];
  while (texts.nextNode()) if (!thing.contains(texts.currentNode)) words.push(texts.currentNode.textContent!.trim());
  return JSON.stringify(words.filter(Boolean).join(" ").slice(0, 60) || textOf(headingOver(thing)));
}

function find(words: string, place: string | undefined, roles?: Set<string>, inGame: string[] = []) {
  const everywhere = usable().filter(element => !roles || roles.has(roleOf(element)!)), dialog = dialogNow();
  // With a dialog open, a person means what is in it.
  const things = dialog && among(everywhere.filter(element => dialog.contains(element)), element => [nameOf(element)], words).length ? everywhere.filter(element => dialog.contains(element)) : everywhere;
  const found = among(things, element => [nameOf(element), ...roles ? [element.getAttribute("placeholder") ?? ""] : []], words);
  if (found.length) return one(found, words, place);
  if (!roles) {
    // Something without a role, such as a row of a table that opens its details.
    const rest = [...document.body.querySelectorAll("*")].filter(element => isShown(element) && plain(element.textContent ?? "") === plain(words) && ![...element.children].some(child => plain(child.textContent ?? "") === plain(words)));
    if (rest.length) return one(rest, words, place);
  }
  throw new CannotDo(`There is no "${words}"${roles ? " to fill in" : ""}. There is ${list([...things.map(wordsFor), ...inGame])}.`);
}
const dialogNow = () => [...document.querySelectorAll("[role=dialog], [role=alertdialog], dialog")].filter(isShown).at(-1);

/** A person can't press what lies under something else, or what is switched off. */
function reach(element: Element) {
  if (element.matches(":disabled, [aria-disabled=true]")) throw new CannotDo(`${wordsFor(element)} can't be used now.`);
  element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const { left, top, width, height } = element.getBoundingClientRect(), over = document.elementFromPoint(left + width / 2, top + height / 2);
  if (!width || !height || !over || over.contains(element) || element.contains(over) || (element as HTMLInputElement).labels && [...(element as HTMLInputElement).labels!].some(label => label.contains(over))) return element;
  const thing = roleOf(element) ? wordsFor(element) : "it", above = over.closest("[role=dialog], [role=alertdialog], dialog") ?? dialogNow();
  if (above && !above.contains(element)) throw new CannotDo(`The dialog ${JSON.stringify(nameOf(above))} lies over ${thing}. Close it first.`);
  throw new CannotDo(`Something lies over ${thing}, so nobody can press it: ${JSON.stringify(textOf(over).slice(0, 80) || `a ${over.localName} without words`)}.`);
}

/** In its middle, because a drawing can go by where somebody pressed. */
async function press(user: UserEvent, element: Element) {
  const { left, top, width, height } = reach(element).getBoundingClientRect(), there = { target: element, coords: { clientX: left + width / 2, clientY: top + height / 2 } };
  await user.pointer([there, { ...there, keys: "[MouseLeft]" }]);
}

/** The field that somebody wrote in last. A key after it, such as Enter, still goes to it. */
let filled: HTMLElement | undefined;

async function fill(user: UserEvent, element: Element, value: string) {
  reach(element);
  if (roleOf(element) === "slider" && element instanceof HTMLInputElement) {
    element.focus();
    // React hears of it only when the browser's own way to set it was used.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    for (const type of ["input", "change"]) element.dispatchEvent(new Event(type, { bubbles: true }));
    return;
  }
  const day = /^(\d{4})-(\d\d)-(\d\d)$/u.exec(value), field = element as HTMLInputElement;
  // A field for a day takes it as people write it here.
  const isDay = day && field.type !== "date" && field.closest("[data-date], [role=group]")?.querySelector("button[aria-haspopup=dialog], button[aria-label*=calendar i]");
  const text = isDay ? new Date(+day[1]!, +day[2]! - 1, +day[3]!).toLocaleDateString(document.documentElement.lang || undefined) : value;
  await user.click(field);
  await user.clear(field);
  if (text) await user.type(field, text.replace(/[{[]/gu, "$&$&"), { skipClick: true });
  // One for a day or a number takes it when somebody leaves it. One with a list keeps the list open.
  if (!field.matches("[role=combobox], [aria-autocomplete]")) field.blur();
  filled = field;
}

async function choose(user: UserEvent, option: string, from: string | undefined, place: string | undefined) {
  const options = new Set(["option", "radio", "button", "menuitem", "menuitemradio", "tab"]);
  if (from === undefined) return press(user, find(option, place, options));
  const lists = among(usable().filter(element => roleOf(element) === "combobox" || roleOf(element) === "listbox"), element => [nameOf(element)], from);
  if (lists.length) {
    const box = one(lists, from, place);
    if (box instanceof HTMLSelectElement) return void await user.selectOptions(reach(box), among([...box.options], each => [each.text], option)[0] ?? option);
    if (box.getAttribute("aria-expanded") !== "true") await press(user, box);
    await new Promise(resolve => setTimeout(resolve, 100));
    return press(user, find(option, undefined, new Set(["option"])));
  }
  const group = among([...document.body.querySelectorAll("[role=radiogroup], [role=group], [role=tablist], fieldset")].filter(isShown), element => [nameOf(element)], from);
  if (!group.length) throw new CannotDo(`There is no list "${from}". There is ${list(usable().map(wordsFor))}.`);
  const around = one(group, from, place), files = around.querySelector<HTMLInputElement>("input[type=file]:enabled");
  if (files) return void await putExample(files, option);
  const inside = among(usable().filter(element => around.contains(element)), element => [nameOf(element)], option);
  if (!inside.length) throw new CannotDo(`"${from}" has no "${option}".`);
  return press(user, one(inside, option));
}

/** Does one step in the page. `inGame` is what could be used in a game on it. */
export async function use(user: UserEvent, step: Step, inGame: string[]) {
  if (step.press !== undefined) return press(user, find(step.press, step.in, undefined, inGame));
  if (step.fill !== undefined) return fill(user, find(step.fill, step.in, writable, inGame), step.with ?? "");
  if (step.choose !== undefined) return choose(user, step.choose, step.from, step.in);
  if (step.key !== undefined) {
    if (document.activeElement === document.body && filled?.isConnected) filled.focus();
    await user.keyboard(`{${step.key}>}`);
    if (step.seconds) await new Promise(resolve => setTimeout(resolve, step.seconds! * 1000));
    await user.keyboard(`{/${step.key}}`);
  }
}
