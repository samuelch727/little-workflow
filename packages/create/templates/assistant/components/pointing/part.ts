// What the person points at in an interface that little-ui drew. The assistant finds it in its own code by what it says
// on the screen, so nothing here knows how the components are made.

/** One thing for the person, also when something around it holds nothing else. */
const things = "a, button, input, textarea, h1, h2, h3, h4, h5, h6, p, li, td, th, tr, table, img, iframe, figure, [role=heading], [role=group][aria-label]";

/** What is at this place, and then everything around it, up to all of the interface. What holds the same as the one before is left out. */
export function partsAt(root: Element, x: number, y: number) {
  const hit = document.elementsFromPoint(x, y).find(each => each !== root && root.contains(each));
  // The lines of a drawing are no parts, and a chart goes together with its legend.
  const drawing = hit?.closest("svg");
  const parts: Element[] = [];
  for (let at: Element | null | undefined = drawing?.closest("figure") ?? drawing ?? hit; at && at !== root; at = at.parentElement) {
    const before = parts.at(-1);
    if (!before || !same(before, at)) parts.push(at);
    else if (at.matches(things) && !before.matches(things)) parts[parts.length - 1] = at;
  }
  if (parts.length > 1 && same(parts.at(-1)!, root)) parts.pop();
  return hit ? [...parts, root] : [];
}

const holds = (part: Element) => `${part.querySelectorAll("svg, img, input, iframe, canvas").length} ${part.textContent}`;
function same(a: Element, b: Element) {
  const [one, other] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
  return holds(a) === holds(b) || (["left", "top", "right", "bottom"] as const).every(side => Math.abs(one[side] - other[side]) < 6);
}

const kinds = Object.entries({
  figure: "chart", iframe: "game or scene", canvas: "map or drawing", img: "picture", svg: "drawing", table: "table", tr: "table row", "td, th": "table cell",
  "h1, h2, h3, h4, h5, h6, [role=heading]": "heading", "button, a, [role=button]": "button", "input, textarea, [role=slider], [role=combobox]": "field", li: "list entry", p: "text",
});

const short = (text: string, most: number) => {
  const words = text.replace(/\s+/gu, " ").trim();
  return words.length > most ? `${words.slice(0, most - 1)}…` : words;
};
const textOf = (part: Element | null | undefined) => (part as HTMLElement | null | undefined)?.innerText ?? part?.textContent ?? "";
const labelOf = (part: Element) => [
  part.getAttribute("aria-label"), part.getAttribute("aria-labelledby")?.split(" ").map(id => textOf(document.getElementById(id))).join(" "),
  (part as HTMLInputElement).labels?.[0]?.textContent, part.getAttribute("alt"), part.getAttribute("title"),
].find(name => name?.trim());

/** A part in words: a few for the person, and for the assistant what it takes to find it. */
export function describe(parts: Element[], level: number, { x, y }: { x: number; y: number }) {
  const part = parts[level]!, root = parts.at(-1)!;
  const seen = root.clientWidth < 520 ? ` They see it ${root.clientWidth} pixels wide, as on a phone.` : "";
  if (part === root) return { label: "All of it", about: `all of it.${seen}` };
  const kind = kinds.find(([selector]) => part.matches(selector))?.[1] ?? "part", own = labelOf(part), name = own ?? textOf(part);
  const said = [`the ${kind}${name && ` "${short(name, 200)}"`}`];
  const cell = part.closest<HTMLTableCellElement>("td, th"), row = cell?.parentElement as HTMLTableRowElement | undefined, table = cell?.closest("table");
  if (cell && row && table) said.push(` in the column "${short(textOf(table.rows[0]?.cells[cell.cellIndex]), 60)}" and the row "${short(textOf(row.cells[0]), 60)}"`);
  if (part.matches("figure")) said.push(besideLabels(part, x, y));
  if (part.matches("iframe, canvas, img, svg")) {
    const { left, top, width, height } = part.getBoundingClientRect();
    said.push(`, ${Math.round((x - left) / width * 100)}% from its left and ${Math.round((y - top) / height * 100)}% from its top`);
  }
  const alike = [...part.parentElement!.children].filter(each => each.tagName === part.tagName && each.className === part.className);
  if (alike.length > 1 && !cell) said.push(`, number ${alike.indexOf(part) + 1} of ${alike.length} of its kind there`);
  // A number alone says little. What stands around it does.
  const around = name.length < 60 && !cell ? parts.slice(level + 1, -1).find(each => textOf(each).trim().length > name.trim().length) : undefined;
  // For the person, a large part is its heading, and not all that it says.
  const label = own ?? (part.matches("table") ? "Table" : textOf(name.length > 48 ? part.querySelector("h1, h2, h3, h4, h5, h6, [role=heading]") : null) || name);
  return { label: short(label, 48) || kind[0]!.toUpperCase() + kind.slice(1), about: `${said.join("")}.${around ? ` Around it: "${short(textOf(around), 200)}".` : ""}${seen}` };
}

/** Where in a chart it is, by the words at its axes. */
function besideLabels(chart: Element, x: number, y: number) {
  const labels = [...chart.querySelectorAll("svg text")].map(each => ({ text: each.textContent ?? "", box: each.getBoundingClientRect() })).filter(({ text, box }) => text && box.width);
  if (!labels.length) return "";
  const lowest = Math.max(...labels.map(({ box }) => box.bottom)), first = Math.min(...labels.map(({ box }) => box.left));
  const nearest = (among: typeof labels, far: (box: DOMRect) => number) => among.sort((a, b) => far(a.box) - far(b.box))[0]?.text;
  const below = nearest(labels.filter(({ box }) => box.bottom > lowest - 8), box => Math.abs(box.left + box.width / 2 - x));
  const beside = nearest(labels.filter(({ box }) => box.left < first + 40 && box.bottom <= lowest - 8), box => Math.abs(box.top + box.height / 2 - y));
  return [below, beside].some(Boolean) ? `, near ${[below, beside].filter(Boolean).map(text => `"${text}"`).join(" and ")} at its axes` : "";
}
