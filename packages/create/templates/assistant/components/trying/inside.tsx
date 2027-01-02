import { frameSpec } from "@little-ui/catalog";
import { defineComponent, defineReactCatalog, type ComponentPropsOf } from "@little-ui/react";
import { PageView, type SavedPage } from "@little-ui/react/chat";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { Step } from "../../agents/assistant/try.ts";
import { actionsIn, interfaces } from "@/lib/interfaces";
import { cn } from "@/lib/utils";
import { InPage } from "../page-files";
import { finishMoves, frame as nextFrame, pictureOf, waits } from "../looking/drawn";
import { frame, isScene } from "../scene";
import { takeExamples } from "./files";
import { keepOwnFocus } from "./focus";
import { playable, type Game } from "./game";
import { CannotDo, use } from "./hands";
import { difference, told } from "./told";

// This runs in the frame, so it can press and write without taking the cursor of the person, and menus and dialogs
// open in here and not over the app.

/** LittleDB waits 120 seconds for an answer, and opening the page takes some of them. */
const time = 90_000;

export type Tried = { text: string; pictures: { name: string; picture: HTMLCanvasElement }[] };
export type Trial = Pick<SavedPage, "source" | "data"> & { steps: Step[] };
declare global { interface Window { tryInside?: (trial: Trial) => Promise<Tried> } }

export async function tryInside({ source, data, steps }: Trial): Promise<Tried> {
  const end = performance.now() + time;
  keepOwnFocus();
  const notes = new Set<string>(), games = new Map<string, Game>(), scene = isScene(source);
  let asks = 0, lastAsk = 0;
  /** What the page saves goes into a copy of its database, which only this try has. */
  const trial = crypto.randomUUID();
  const waitFor = async <Value,>(answer: Promise<Value>) => {
    asks++;
    try { return await answer; } finally { asks--; lastAsk = performance.now(); }
  };
  holdBack(note => notes.add(note));
  takeExamples(note => notes.add(note));
  const sources = Object.fromEntries(Object.entries(interfaces.sources).map(([name, ask]) => [name, (...[query, ...more]: Parameters<typeof ask>) =>
    waitFor(Promise.resolve(ask(name === "run" ? { ...query as object, trial } : query, ...more)))])) as typeof interfaces.sources;
  const actions = { save: (order: unknown) => waitFor(actionsIn(undefined, trial).save(order)).catch((error: Error) => { notes.add(`It could not save: ${error.message}`); throw error; }) };

  const Player = frame.component;
  /** A game that hears what the assistant does, with a picture of itself over it while one is taken of the page. */
  function Played({ html, ...props }: ComponentPropsOf<typeof frameSpec>) {
    const [name] = useState(() => crypto.randomUUID()), [picture, setPicture] = useState<string>();
    const game = games.get(name) ?? playable(name, setPicture);
    if (html) games.set(name, game);
    return <div data-game={name} className="relative w-full"><Player {...props} html={html && game.html(html)} />{picture && <img alt="" src={picture} className="absolute inset-x-0 top-0 w-full" />}</div>;
  }
  const catalog = defineReactCatalog([...Object.values(interfaces.catalog.components).filter(each => each !== frame), defineComponent(frameSpec, Played)]);
  const box = document.createElement("div");
  document.body.append(box);
  createRoot(box).render(<InPage value="try"><PageView sources={sources} actions={actions} catalog={catalog} page={{ id: "try", version: 1, source, ...data !== undefined && { data } }}
    onMessage={text => notes.add(`It wrote to you: ${JSON.stringify(text)}`)} onDiagnostic={({ message }) => notes.add(`Mistake: ${message}`)} className={cn("interface", scene ? "scene" : "p-4")} /></InPage>);

  /** Waits until the page did what it does after a step. One that moves all the time gets a moment. */
  const calm = async () => {
    const begun = performance.now();
    let changed = begun;
    const observer = new MutationObserver(() => { changed = performance.now(); });
    observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    for (;;) {
      await nextFrame();
      const now = performance.now();
      if (now - begun > 20_000) { notes.add("A part of it was still loading after 20 seconds."); break; }
      // A slow computer needs a moment before anything of the page is there.
      if (!lastAsk && !box.innerText.trim() && !box.querySelector("iframe, canvas, svg, img, button, input") && now - begun < 5000) continue;
      finishMoves(document.body);
      if (asks || waits(document.body) || [...games.values()].some(({ loads }) => loads) || now - lastAsk < 200 || now - changed < 200 && now - begun < 1500) continue;
      break;
    }
    observer.disconnect();
  };
  const user = userEvent.setup({ document }), pictures: Tried["pictures"] = [];
  const gameIn = (element: Element) => games.get((element as HTMLElement).dataset?.["game"] ?? "");
  const lines = async () => { await Promise.all([...games.values()].map(game => game.ask())); return told(document.body, element => gameIn(element)?.words); };
  const shoot = async (name: string) => {
    await document.fonts.ready;
    await Promise.all([...games.values()].map(game => game.show()));
    await nextFrame();
    const color = getComputedStyle(document.body).backgroundColor, { clientWidth: width, clientHeight: height } = document.documentElement;
    pictures.push({ name, picture: await pictureOf(document.body, { color, part: { x: scrollX, y: scrollY, width, height } }) });
    for (const game of games.values()) game.hide();
  };
  const takeNotes = () => { const all = [...notes]; notes.clear(); return all; };

  await calm();
  const said: string[] = takeNotes();
  let before = await lines(), isPictured = false;
  for (const [at, step] of steps.entries()) {
    const name = `${at + 1}. ${inWords(step)}`;
    if (performance.now() + ((step.wait ?? 0) + (step.seconds ?? 0)) * 1000 > end) { said.push(`No time was left from step ${at + 1} on. All steps together have ${time / 1000} seconds.`); break; }
    let wrong: string | undefined;
    try {
      if (step.wait) await new Promise(resolve => setTimeout(resolve, step.wait! * 1000));
      const [game] = games.values();
      if (game && await game.play(step)) { /* The game took it. */ } else await use(user, step, [...games.values()].flatMap(({ words }) => words.filter(word => /^[a-z]+ "/u.test(word))));
    } catch (error) {
      if (!(error instanceof CannotDo)) throw error;
      wrong = error.message;
    }
    await calm();
    const now = await lines(), changes = difference(before, now);
    before = now;
    isPictured = Boolean(step.look && !wrong);
    if (isPictured) await shoot(name);
    const noted = takeNotes(), happened = [...wrong ? [`NOT DONE: ${wrong}`] : changes ?? [], ...noted];
    if (!happened.length && !step.look) happened.push(games.size ? "No words changed. What moved is only in a picture." : "Nothing changed in the page.");
    said.push([name, ...happened].join("\n   "));
    if (wrong && at + 1 < steps.length) { said.push("The steps after it were left out, because they could mean something else now."); break; }
  }
  if (!isPictured) await shoot(steps.length ? "At the end" : "The page");
  const most = 200, rest = before.length - most;
  return { text: [...said, `\n${steps.length ? "All of the page at the end" : "What is on the page"}:`, ...before.slice(0, most), ...rest > 0 ? [`… and ${rest} more lines`] : []].join("\n").trim(), pictures };
}

const inWords = ({ press, fill, with: value = "", choose, from, key, seconds, wait, look, in: place }: Step) => [
  press !== undefined && `press "${press}"`, fill !== undefined && `fill "${fill}" with "${value}"`, choose !== undefined && `choose "${choose}"${from === undefined ? "" : ` from "${from}"`}`,
  key !== undefined && `key ${key}`, place !== undefined && `in "${place}"`, seconds !== undefined && `for ${seconds} s`, wait !== undefined && `wait ${wait} s`, look && "look",
].filter(Boolean).join(" ") || "nothing";

/** What would reach out of the page is only noted: links, the clipboard, print, full screen, and questions of the browser itself. */
function holdBack(note: (words: string) => void) {
  addEventListener("click", event => {
    const link = event.composedPath().find(each => each instanceof HTMLAnchorElement) as HTMLAnchorElement | undefined;
    if (!link?.href) return;
    event.preventDefault();
    note(link.download ? `It would download ${JSON.stringify(link.download)}.` : `It would open ${link.href}`);
  });
  addEventListener("submit", event => event.preventDefault(), true);
  window.open = address => { note(`It would open ${String(address)}`); return null; };
  window.print = () => note("It would print the page.");
  window.alert = text => note(`It said: ${String(text)}`);
  window.confirm = text => { note(`It asked, and got a yes: ${String(text)}`); return true; };
  window.prompt = text => { note(`It asked, and got nothing: ${String(text)}`); return null; };
  Element.prototype.requestFullscreen = async () => note("It would fill the screen.");
  for (const name of ["writeText", "write"] as const) Object.defineProperty(navigator.clipboard ?? {}, name, { configurable: true, value: async (what: unknown) => note(`It would copy ${typeof what === "string" ? JSON.stringify(what.slice(0, 200)) : "something"}.`) });
  HTMLMediaElement.prototype.play = async () => {};
}
