// The icon that a page gets on a Home Screen: a drawing on one of the five colors of the assistants. Its address says all
// of it, so `app/page-icon/[icon]/route.ts` needs no sign-in for it and tells nothing of the page.

/** Lines in a square of 24. They are from Lucide. */
export const drawings = {
  grid: "M4 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM15 3h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1ZM15 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1ZM4 14h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Z",
  chart: "M3 3v16a2 2 0 0 0 2 2h16M18 17V9M13 17V5M8 17v-3",
  list: "M13 5h8M13 12h8M13 19h8M3 17l2 2 4-4M3 7l2 2 4-4",
  calendar: "M8 2v3M16 2v3M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 9h18",
  clock: "M2 12a10 10 0 1 0 20 0a10 10 0 1 0-20 0ZM12 6v6l4 2",
  people: "M14 22v-1a3 3 0 0 0-3-3H5a3 3 0 0 0-3 3v1M22 16v-1a3 3 0 0 0-3-3h-4M13 5a3 3 0 1 0 6 0a3 3 0 1 0-6 0ZM5 11a3 3 0 1 0 6 0a3 3 0 1 0-6 0Z",
  box: "M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73zM12 22V12M3.29 7L12 12l8.71-5M7.5 4.27l9 5.15",
  truck: "M14 18V6a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v11a1 1 0 0 0 1 1h2M15 18H9M19 18h2a1 1 0 0 0 1-1v-3.65a1 1 0 0 0-.22-.624l-3.48-4.35A1 1 0 0 0 17.52 8H14M15 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0ZM5 18a2 2 0 1 0 4 0a2 2 0 1 0-4 0Z",
  money: "M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4",
  server: "M4 2h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM4 14h16a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2ZM6 6h.01M6 18h.01",
  map: "M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0M9 10a3 3 0 1 0 6 0a3 3 0 1 0-6 0Z",
  game: "M6 11h4M8 9v4M15 12h.01M18 10h.01M17.32 5H6.68a4 4 0 0 0-3.978 3.59C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.702-7.41A4 4 0 0 0 17.32 5",
};
type Drawing = keyof typeof drawings;

/** `--stone-0` and so on in `app/globals.css`, where a white line can be seen on them. */
export const iconColors = ["#6c47d8", "#0b7f74", "#94562c", "#b93a72", "#4f6478"];

/** A drawing and the number of a color, such as `chart-0`. */
export type PageIcon = `${Drawing}-${number}`;

export const iconPath = (icon: PageIcon) => `/page-icon/${icon}`;

/** Its two parts, or undefined when there is no such icon. */
export function partsOf(icon: string) {
  const [drawing = "", color = ""] = icon.split("-");
  const background = /^\d$/u.test(color) ? iconColors[Number(color)] : undefined;
  return Object.hasOwn(drawings, drawing) && background && icon === `${drawing}-${color}` ? { drawing: drawing as Drawing, color: Number(color), background, path: drawings[drawing as Drawing] } : undefined;
}

/** The name and the icon of a page that an address shows (`homePath` and `installPath` in `places.ts`). */
export function shownIn({ name, icon }: { [param: string]: string | string[] | undefined }) {
  const title = typeof name === "string" ? name.trim().slice(0, 200) : "";
  return title && typeof icon === "string" && partsOf(icon) ? { title, icon: icon as PageIcon } : undefined;
}

/** What a page has until its owner picks another: by what it draws, in a color of its own. */
export function firstIcon(id: string, source: string): PageIcon {
  const drawing = /^\s*<Frame\s/u.test(source) ? "game" : /<Map\s/u.test(source) ? "map" : /<\w+Chart\s/u.test(source) ? "chart" : /<Table\s/u.test(source) ? "list" : "grid";
  return `${drawing}-${Number.parseInt(id.slice(0, 6), 16) % iconColors.length || 0}`;
}
