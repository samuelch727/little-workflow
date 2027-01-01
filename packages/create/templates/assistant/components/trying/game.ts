import type { Step } from "../../agents/assistant/try.ts";
import { begunWith, shoots } from "../looking/frame";
import { CannotDo } from "./hands";

// A game runs in a locked frame, and nothing can reach into that from outside. So its page begins with a script that
// presses and holds keys there, and says which words are on it. Nobody hears its sounds. A press lands on what lies on top at that place, as it
// does for a person. All of it becomes one line, so it has no comments of its own.

const plays = String.raw`
const tidy = text => (text || "").replace(/\s+/g, " ").trim(), pause = time => new Promise(resolve => setTimeout(resolve, time));
const sound = window.BaseAudioContext && BaseAudioContext.prototype, silent = new WeakMap();
if (sound) Object.defineProperty(sound, "destination", { get() { if (!silent.has(this)) silent.set(this, this.createGain()); return silent.get(this); } });
const isShown = element => element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
const controls = "button, a[href], input, select, textarea, [role=button], [role=checkbox], [role=radio], [role=switch], [role=tab], [role=slider], [role=option], [role=gridcell]";
const nameOf = element => tidy(element.getAttribute("aria-label") || element.labels && element.labels[0] && element.labels[0].textContent || element.textContent || element.placeholder || element.value || element.title || element.id);
const wordsFor = element => {
  const kind = { a: "link", select: "list", textarea: "field", input: /^(?:checkbox|radio|button)$/.test(element.type) ? element.type : element.type === "range" ? "slider" : "field" }, role = element.getAttribute("role") || kind[element.localName] || element.localName;
  const states = [element.matches(":disabled, [aria-disabled=true]") && "disabled", (element.checked || element.matches("[aria-checked=true], [aria-pressed=true], [aria-selected=true]")) && "on"].filter(Boolean).join(", ");
  const name = nameOf(element), shows = role === "field" || role === "slider" || role === "list" ? element.value : tidy(element.textContent);
  return role + " " + JSON.stringify(name) + (states ? " (" + states + ")" : "") + (shows !== undefined && shows !== name ? ": " + JSON.stringify(shows) : "");
};
const lines = () => {
  const found = []; let line = "";
  const end = () => { if (tidy(line)) found.push(tidy(line)); line = ""; };
  const walk = node => {
    if (node.nodeType === 3) { line += node.data; return; }
    if (node.nodeType !== 1 || /^(?:script|style|template|noscript|canvas|svg)$/.test(node.localName) || !isShown(node)) return;
    if (node.matches(controls)) { end(); found.push(wordsFor(node)); return; }
    const isBlock = !/^(?:inline|contents)/.test(getComputedStyle(node).display);
    if (isBlock) end();
    node.childNodes.forEach(walk);
    if (isBlock) end(); else line += " ";
  };
  walk(document.body); end();
  return found;
};
const find = (words, among) => {
  const wanted = tidy(words).toLowerCase(), all = Array.from(document.body.querySelectorAll(among)).filter(isShown), says = element => [nameOf(element), tidy(element.textContent)].map(text => text.toLowerCase());
  const near = all.filter(element => says(element).some(text => text.includes(wanted)));
  return all.find(element => says(element).includes(wanted)) || (near.length === 1 ? near[0] : undefined);
};
const press = async (element, x, y) => {
  const at = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, view: window, button: 0 };
  const pointer = { ...at, pointerId: 1, isPrimary: true, pointerType: "mouse" };
  element.dispatchEvent(new PointerEvent("pointerdown", { ...pointer, buttons: 1 })); element.dispatchEvent(new MouseEvent("mousedown", { ...at, buttons: 1 }));
  await pause(60);
  element.dispatchEvent(new PointerEvent("pointerup", pointer)); element.dispatchEvent(new MouseEvent("mouseup", at)); element.dispatchEvent(new MouseEvent("click", at));
};
const does = {
  words: () => ({ words: lines() }),
  picture: async () => ({ picture: await shoot() }),
  press: async ({ press: words }) => {
    const place = /^\s*(\d+(?:\.\d+)?)%\s*,\s*(\d+(?:\.\d+)?)%\s*$/.exec(words);
    const element = place ? undefined : find(words, controls) || find(words, "[onclick], body *:not(:has(*))");
    if (!place && !element) return { done: false };
    const box = element && element.getBoundingClientRect(), x = place ? innerWidth * place[1] / 100 : box.left + box.width / 2, y = place ? innerHeight * place[2] / 100 : box.top + box.height / 2;
    const top = document.elementFromPoint(x, y);
    if (element && top && !element.contains(top) && !top.contains(element)) return { done: true, wrong: "Something lies over " + wordsFor(element) + ", so nobody can press it: " + (tidy(top.textContent).slice(0, 80) || top.localName) };
    await press(top || element || document.body, x, y);
    return { done: true };
  },
  fill: ({ fill: words, with: value = "" }) => {
    const field = find(words, "input, textarea, select");
    if (!field) return { done: false };
    field.focus();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value").set.call(field, field.localName === "select" ? (Array.from(field.options).find(({ text }) => tidy(text) === tidy(value)) || { value }).value : value);
    for (const type of ["input", "change"]) field.dispatchEvent(new Event(type, { bubbles: true }));
    return { done: true };
  },
  key: async ({ key, seconds }) => {
    const name = /^space$/i.test(key) ? " " : key, code = name === " " ? "Space" : /^[a-z]$/i.test(name) ? "Key" + name.toUpperCase() : /^\d$/.test(name) ? "Digit" + name : name;
    const fire = (type, repeat) => (document.activeElement || document.body).dispatchEvent(new KeyboardEvent(type, { key: name, code, repeat, bubbles: true, cancelable: true, composed: true }));
    const until = performance.now() + (seconds || 0.08) * 1000;
    fire("keydown", false);
    while (performance.now() < until) { await pause(Math.min(50, until - performance.now())); if (performance.now() < until) fire("keydown", true); }
    fire("keyup", false);
    return { done: true };
  },
};
const tell = found => parent.parent.postMessage({ played: "THE_NAME", ...found }, "*");
addEventListener("message", ({ data }) => { if (data && data.play === "THE_NAME") Promise.resolve(does[data.does](data)).then(found => tell({ id: data.id, ...found }), error => tell({ id: data.id, problem: String(error) })); });
addEventListener("load", () => setTimeout(() => tell({ ready: true }), 700));
`;

type Found = { played?: unknown; id?: number; ready?: boolean; done?: boolean; wrong?: unknown; problem?: unknown; words?: unknown; picture?: unknown };
export type Game = ReturnType<typeof playable>;

/** One game. `onPicture` gets a picture to lay over it, and nothing when it can go. */
export function playable(name: string, onPicture: (picture?: string) => void) {
  const answers = new Map<number, (found: Found) => void>();
  let page: MessageEventSource | null = null, count = 0;
  // With less motion on this computer there is no frame before a press on Start, and "Restart" makes a new one.
  const frameNow = () => document.querySelector(`[data-game="${name}"] iframe`) as HTMLIFrameElement | null;
  const isThere = () => page && frameNow()?.contentWindow === (page as Window).parent;
  const game = {
    get loads() { return Boolean(frameNow()) && !isThere(); },
    words: [] as string[],
    html: (html: string) => begunWith((shoots + plays).replaceAll("THE_NAME", name), html),
    ask: async () => { const { words } = await order("words").catch((): Found => ({ words: ["It does not answer any more."] })); game.words = Array.isArray(words) ? words.slice(0, 200).map(String) : []; },
    show: async () => { const { picture } = await order("picture").catch((): Found => ({})); if (typeof picture === "string" && picture.startsWith("data:image/png;base64,")) onPicture(picture); await new Promise(resolve => setTimeout(resolve, 100)); },
    hide: () => onPicture(),
    /** False when this step is not for the game. */
    play: async (step: Step) => {
      const does = (["press", "fill", "key"] as const).find(each => step[each] !== undefined), { done, wrong, problem } = does ? await order(does, step) : {};
      if (wrong ?? problem) throw new CannotDo(String(wrong ?? problem));
      return done === true;
    },
  };
  const order = (does: string, more: Step = {}) => !isThere() ? Promise.resolve<Found>({}) : new Promise<Found>((resolve, reject) => {
    const id = ++count;
    answers.set(id, resolve);
    // One that runs in circles never answers.
    setTimeout(() => { if (answers.delete(id)) reject(new CannotDo("The game does not answer any more.")); }, 10_000 + (more.seconds ?? 0) * 1000);
    page!.postMessage({ play: name, id, does, ...more }, { targetOrigin: "*" });
  });
  addEventListener("message", ({ data, source }: MessageEvent<Found | null>) => {
    if (data?.played !== name) return;
    if (data.ready) page = source;
    if (typeof data.id === "number") { answers.get(data.id)?.(data); answers.delete(data.id); }
  });
  return game;
}
