import { randomUUID } from "node:crypto";
import { UIDataError, type PageDraft, type PageStore } from "@little-ui/ai-sdk";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Schedule } from "../agents/assistant/functions.ts";
import { functionsIn, readsCompany } from "../agents/assistant/live.ts";
import { takeWhatWaits } from "./arrivals.ts";
import { forgetInputs, inputsOf } from "./data-inputs.ts";
import { db } from "./db.ts";
import { findFunction, runsIn, type Runs } from "./functions.ts";
import { countUploads } from "./page-files.ts";
import { mayOpen, sharedWith, shareWith, type Shared, type SharedForm, type Viewer } from "./page-access.ts";
import { firstIcon, type PageIcon } from "./page-icons.ts";
import { Refused } from "./refused.ts";
import { page, pageFunction, pageStore, pageVersion, pageWake, user } from "./schema.ts";

/** An interface somebody kept, for one person who may open it. `source` is what the assistant wrote. */
export type Page = Required<Pick<PageDraft, "id" | "title" | "source">> & Pick<PageDraft, "data"> & {
  version: number;
  url: string;
  createdAt: string;
  updatedAt: string;
  shared: Shared;
  /** Who made it. Only this person can change it. */
  owner: { id: string; name: string; team: string; me: boolean };
  /** All of them, the newest first. Only the person who made the page can go back to one. */
  versions: { version: number; at: string }[];
  /** The functions it runs. */
  runs: Runs[];
  /** Its owner stopped the schedules of its functions. */
  paused: boolean;
  /** It wakes this person's assistant. */
  wakes: boolean;
  /** Somebody else made it, it saves things, and it reads the company's data as this person. Its owner could then save what only this person may see, so the app asks before the first time. The browser notes their yes under this name. */
  asks?: string;
  /** How many photos and files people put into it, for its owner, when it takes any. */
  uploads?: number;
  /** What it has on a Home Screen. */
  icon: PageIcon;
};

/** The page in its newest version, or in an earlier one for its owner. Undefined when this person may not open it. */
export function findPage(viewer: Viewer, id: string, version?: number): Page | undefined {
  const found = db().select({ everyone: page.everyone, paused: page.paused, icon: page.icon, owner: user }).from(page).innerJoin(user, eq(user.id, page.owner))
    .where(and(eq(page.id, id), mayOpen(viewer))).get();
  if (!found) return;
  const { everyone, paused, icon, owner: { id: owner, name, team } } = found;
  const me = owner === viewer.id;
  const saved = db().select().from(pageVersion).where(eq(pageVersion.page, id)).orderBy(asc(pageVersion.version)).all();
  const shown = version && me ? saved.find(each => each.version === version) : saved.at(-1);
  if (!shown) return;
  const { title, source, data, at } = shown;
  const runs = runsIn(source, owner, viewer), uploads = me ? countUploads(id) : 0;
  return {
    id, title, source, ...data !== null && { data: data as PageDraft["data"] }, version: shown.version, url: `/pages/${id}`,
    createdAt: saved[0]!.at.toISOString(), updatedAt: at.toISOString(), shared: sharedWith(viewer, page, { id, owner, everyone }), owner: { id: owner, name, team, me },
    versions: me ? saved.map(({ version, at }) => ({ version, at: at.toISOString() })).reverse() : [],
    runs, paused, wakes: wakesFor(viewer.id, id), icon: icon ?? firstIcon(id, source),
    ...me && (uploads || /<FileInput\b/u.test(source)) && { uploads },
    ...!me && runs.some(({ saves }) => saves) && (readsCompany(source) || runs.some(({ company }) => company)) && { asks: `saves:${viewer.id}:${id}` },
  };
}

const wakesFor = (person: string, id: string) => db().select({ on: pageWake.on }).from(pageWake).where(and(eq(pageWake.person, person), eq(pageWake.page, id))).get()?.on ?? false;

/** Every page this person may open. The one that changed last is the first. */
export function listPages(viewer: Viewer) {
  const pages = db().select({ id: page.id }).from(page).where(mayOpen(viewer)).all();
  return pages.map(({ id }) => findPage(viewer, id)!).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Where little-ui puts what is saved, by the button in a conversation and by the assistant. It has checked the source before. */
export const pages: PageStore<Viewer> = {
  get: (id, viewer) => findPage(viewer, id),
  list: listPages,
  save({ id: known, title, source, data }, viewer) {
    const before = known === undefined ? undefined : findPage(viewer, known);
    if (known !== undefined && !before) return;
    if (before && !before.owner.me) {
      throw new UIDataError(`Only ${before.owner.name} can change this page. Save it without a page id, as a page of this person's own.`, 403);
    }
    // Else a page could run a function that this person was never shown.
    const unknown = functionsIn(source).find(id => !findFunction(viewer, id));
    if (unknown) throw new UIDataError(`There is no function ${unknown}. Write it first, with write_function.`, 400);
    const id = known ?? randomUUID();
    if (!before) db().insert(page).values({ id, owner: viewer.id }).run();
    db().insert(pageVersion).values({ page: id, version: (before?.version ?? 0) + 1, title, source, data: data ?? null, at: new Date() }).run();
    db().update(pageStore).set({ paged: true }).where(inArray(pageStore.id, db().select({ id: pageFunction.store }).from(pageFunction).where(inArray(pageFunction.id, functionsIn(source))))).run();
    // What came before this page could read it. That can take a while, and the page shows it as it comes.
    for (const input of inputsOf(functionsIn(source))) void takeWhatWaits(input).catch(error => console.error("What came in could not be given to its page.", error));
    return findPage(viewer, id);
  },
};

function ownPage(viewer: Viewer, id: string, version?: number) {
  const found = findPage(viewer, id, version);
  if (!found) throw new Refused(404, "This page is not here any more.");
  if (!found.owner.me) throw new Refused(403, `Only ${found.owner.name} can change this page.`);
  return found;
}

/** Lets these people open it, and nobody else. */
export function sharePage(viewer: Viewer, id: string, shared: SharedForm) {
  ownPage(viewer, id);
  shareWith(page, { id, owner: viewer.id }, shared);
}

/** Devices that have the page already keep the icon from before, or ask their person about the new one. */
export function pickIcon(viewer: Viewer, id: string, icon: PageIcon) {
  ownPage(viewer, id);
  db().update(page).set({ icon }).where(eq(page.id, id)).run();
}

/** Makes an earlier version the newest one. Nothing is lost: the ones after it stay. */
export async function bringBack(viewer: Viewer, id: string, version: number) {
  const { title, source, data } = ownPage(viewer, id, version);
  await pages.save({ id, title, source, data }, viewer);
}

/** Stops the schedules of its functions, or lets them go on. */
export function pausePage(viewer: Viewer, id: string, paused: boolean) {
  ownPage(viewer, id);
  db().update(page).set({ paused }).where(eq(page.id, id)).run();
}

/** The pages of this person with a function that runs by itself, for Watching. */
export type Planned = { page: string; title: string; schedules: Schedule[]; paused: boolean; error?: string };

export function plannedPages(viewer: Viewer): Planned[] {
  const own = db().select({ id: page.id }).from(page).where(eq(page.owner, viewer.id)).all().map(({ id }) => findPage(viewer, id)!);
  return own.flatMap(({ id, title, runs, paused }) => {
    const schedules = runs.flatMap(({ schedule }) => schedule ?? []);
    const error = runs.find(({ planned }) => planned?.error)?.planned!.error;
    return schedules.length ? { page: id, title, schedules, paused, ...error !== undefined && { error } } : [];
  });
}

/**
 * What people entered in it stays, and stands under Databases from then on. The photos and files that they put into it
 * go some days later. What sent something to it has no address any more.
 */
export function deletePage(viewer: Viewer, id: string) {
  const inputs = inputsOf(functionsIn(ownPage(viewer, id).source));
  db().delete(page).where(eq(page.id, id)).run();
  forgetInputs(inputs);
}
