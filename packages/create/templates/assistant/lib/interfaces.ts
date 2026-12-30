import { defaultReactCatalog } from "@little-ui/components";
import { mapComponent } from "@little-ui/components/map";
import { defineReactCatalog } from "@little-ui/react";
import { uiData } from "@little-ui/react/chat";
import { frame, stills } from "@/components/scene";
import { liveSources } from "../agents/assistant/interfaces.ts";

const components = Object.values(defaultReactCatalog.components);
const { sources } = uiData("/api/ui", { sources: Object.keys(liveSources) });

/** How the browser draws an interface, and where the interface gets its data: from this app, as the person who looks at it. */
export const interfaces = { catalog: defineReactCatalog([...components, frame, mapComponent({})]), sources };

/** The same for a small picture of a page, where no game runs and no map loads. */
export const pictures = { catalog: defineReactCatalog([...components, ...stills]), sources };
