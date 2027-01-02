import { defaultReactCatalog } from "@little-ui/components";
import { mapComponent } from "@little-ui/components/map";
import { defineReactCatalog } from "@little-ui/react";
import { uiData, type PageViewProps } from "@little-ui/react/chat";
import { fileInput, files } from "@/components/page-files";
import { frame, stills } from "@/components/scene";
import { uploaded } from "@/lib/page-uploads";
import { liveActions, liveSources } from "../agents/assistant/interfaces.ts";

const components = [...Object.values(defaultReactCatalog.components), fileInput, files];
const { sources, actions } = uiData("/api/ui", { sources: Object.keys(liveSources), actions: Object.keys(liveActions) });

/** What an interface can do. The app hears from here which page it is in, and whether the assistant only tries it, and never from what the assistant wrote. Files that are still on their way arrive first. */
export const actionsIn = (page?: string, trial?: string) => ({ save: async (order: unknown) => { await uploaded(order); return actions.save!({ ...order as object, page: page ?? null, trial: trial ?? null }); } }) satisfies PageViewProps["actions"];

/** How the browser draws an interface, and where the interface gets its data: from this app, as the person who looks at it. */
export const interfaces = { catalog: defineReactCatalog([...components, frame, mapComponent({})]), sources, actions: actionsIn() };

/** The same for a small picture of a page, where no game runs, no map loads and nobody presses anything. */
export const pictures = { catalog: defineReactCatalog([...components, ...stills]), sources, actions: actionsIn() };
