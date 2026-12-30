import { defaultReactCatalog, withoutColors } from "@little-ui/components";
import { uiData } from "@little-ui/react/chat";
import { liveSources } from "../agents/assistant/interfaces.ts";

/** How the browser draws an interface, and where the interface gets its data: from this app, as the person who looks at it. */
export const interfaces = {
  catalog: withoutColors(defaultReactCatalog),
  sources: uiData("/api/ui", { sources: Object.keys(liveSources) }).sources,
};
