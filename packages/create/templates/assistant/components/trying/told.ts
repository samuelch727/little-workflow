import { computeAccessibleName, getRole } from "dom-accessibility-api";

// A page in words, as a screen reader knows it: one line for each thing in it.

/** What somebody can press or write in. */
const usable = new Set(["button", "link", "textbox", "searchbox", "spinbutton", "combobox", "listbox", "option", "checkbox", "radio", "switch", "slider", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "gridcell", "treeitem"]);
export const writable = new Set(["textbox", "searchbox", "spinbutton", "combobox", "slider"]);

export const roleOf = (element: Element) => {
  const role = getRole(element);
  // A cell of a calendar holds its button.
  return role && usable.has(role) && !(role === "gridcell" && !element.matches("[tabindex]")) ? role : undefined;
};
const tidy = (text: string) => text.replace(/\s+/gu, " ").trim();
export const nameOf = (element: Element) => tidy(computeAccessibleName(element));
export const isShown = (element: Element) => element.checkVisibility({ visibilityProperty: true });
const clipped = (text: string, most = 160) => text.length > most ? `${text.slice(0, most)}…` : text;

export const valueOf = (element: Element) => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value : element instanceof HTMLSelectElement ? element.selectedOptions[0]?.text ?? "" : undefined;

/** Such as `textbox "Name": "Mia"` or `button "Euros" (pressed)`. */
export function wordsFor(element: Element) {
  const role = roleOf(element)!, name = nameOf(element), is = (attribute: string) => element.getAttribute(`aria-${attribute}`) === "true";
  const value = role === "slider" ? element.getAttribute("aria-valuetext") ?? valueOf(element) : writable.has(role) ? valueOf(element) ?? tidy(element.textContent) : undefined;
  const states = [
    (is("disabled") || element.matches(":disabled")) && "disabled", is("pressed") && "pressed", is("selected") && "selected", is("invalid") && "wrong",
    (is("checked") || element instanceof HTMLInputElement && element.checked) && "on", is("expanded") && "open",
  ].filter(Boolean);
  return `${role} ${JSON.stringify(clipped(name))}${states.length ? ` (${states.join(", ")})` : ""}${value === undefined ? "" : `: ${JSON.stringify(clipped(value, 400))}`}`;
}

/** A few words or controls side by side, or a number with its name over it, are read as one line. */
function isOneThing(node: Element) {
  const count = node.childElementCount, { display, flexDirection } = getComputedStyle(node), isBeside = display.endsWith("flex") && flexDirection.startsWith("row");
  if (count < 2 || count > 6 || node.textContent!.length > 120 || node.querySelector("h1, h2, h3, h4, tr, iframe, canvas, [role=row], [role=heading], [role=dialog]")) return false;
  return isBeside || count <= 4 && [...node.children].every(child => child.childElementCount < 3 && child.textContent) && ![...node.querySelectorAll("*")].some(roleOf);
}

/** The lines of a page. A game says its own words, because nobody can look into it from here. */
export function told(root: Element, game: (frame: Element) => string[] | undefined): string[] {
  const lines: string[] = [];
  let line = "", named = "";
  const end = () => { const text = tidy(line).replace(/(?: ?\|)+$/u, ""); if (text) lines.push(text); line = ""; };
  // A field already says its label.
  const labels = new Set<Element>();
  for (const field of root.querySelectorAll("input, textarea, select, button, [role]")) {
    if (!roleOf(field)) continue;
    for (const label of (field as HTMLInputElement).labels ?? []) if (!label.contains(field)) labels.add(label);
    for (const id of field.getAttribute("aria-labelledby")?.split(/\s+/u) ?? []) { const label = document.getElementById(id); if (label && !roleOf(label) && !label.contains(field) && !field.contains(label)) labels.add(label); }
  }
  const walk = (node: Node, inRow: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      // What stands beside a control is mostly its name again.
      const text = tidy(node.textContent!), again = Boolean(text) && text === named;
      if (text) named = "";
      if (!again) line += node.textContent;
      return;
    }
    if (!(node instanceof Element) || /^(?:script|style|template|noscript)$/u.test(node.localName) || labels.has(node) || !isShown(node) || node.getAttribute("aria-hidden") === "true") return;
    const inside = game(node);
    if (inside) { end(); lines.push("game:", ...inside.map(each => `  ${clipped(each)}`)); return; }
    const role = getRole(node);
    if (roleOf(node)) { named = nameOf(node); if (inRow) line += ` ${wordsFor(node)} `; else { end(); lines.push(wordsFor(node)); } return; }
    if (role === "img" || role === "application" || node.localName === "svg" || node.localName === "canvas") { const name = nameOf(node); if (name) line += ` picture ${JSON.stringify(clipped(name))} `; return; }
    if (role === "row" || !inRow && isOneThing(node)) { end(); for (const cell of node.children) { walk(cell, true); line += " | "; } end(); return; }
    const isBlock = !inRow && !/^(?:inline|contents|ruby)/u.test(getComputedStyle(node).display);
    if (isBlock) end();
    if (role === "dialog" || role === "alertdialog") lines.push(`dialog ${JSON.stringify(nameOf(node))}:`);
    if (role === "heading" && !node.querySelector("button")) line += "# ";
    for (const each of node.childNodes) walk(each, inRow);
    if (isBlock) end(); else line += " ";
  };
  walk(root, false);
  end();
  return lines;
}

/** What is there now and wasn't, and the other way round. Undefined when it is the same. */
export function difference(before: string[], after: string[], most = 40): string[] | undefined {
  const without = (lines: string[], others: string[]) => {
    const left = new Map<string, number>();
    for (const line of others) left.set(line, (left.get(line) ?? 0) + 1);
    return lines.filter(line => { const count = left.get(line) ?? 0; if (count) left.set(line, count - 1); return !count; });
  };
  const gone = without(before, after).map(line => `- ${line}`), come = without(after, before).map(line => `+ ${line}`);
  const all = [...gone, ...come];
  if (!all.length) return before.every((line, at) => line === after[at]) ? undefined : ["The same things are there in another order."];
  return all.length > most ? [...all.slice(0, most), `… and ${all.length - most} more lines`] : all;
}
