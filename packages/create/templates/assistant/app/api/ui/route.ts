import { uiDataRoute } from "@little-ui/ai-sdk";
import { catalog } from "../../../agents/assistant/interfaces.ts";
import { signedIn } from "../../../lib/guard.ts";
import { pages } from "../../../lib/pages.ts";
import type { Person } from "../../../lib/people.ts";
import { answers } from "../../../lib/sources.ts";

/** What the interfaces ask for in the browser: their data, and to be kept as a page. It always answers for the person who looks. */
export const POST = signedIn((request, person) => uiDataRoute<Person>({ viewer: () => person, sources: answers, pages, catalog })(request));
