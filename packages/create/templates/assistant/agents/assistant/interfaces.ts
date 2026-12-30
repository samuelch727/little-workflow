import { defaultCatalog, defineCatalog, frameSpec, mapSpec } from "@little-ui/catalog";
import { sources } from "./company.ts";

// What the assistant can build an interface from. The app reads this file too, so both know the same parts and data.

/**
 * All of little-ui. `Frame` is a web page that the assistant writes itself, for a game or a 3D scene, and `Map` a street map.
 * An interface has the colors in `app/globals.css` until the assistant picks others. To keep it to those, wrap this in `withoutColors`.
 */
export const catalog = defineCatalog([...Object.values(defaultCatalog.components), frameSpec, mapSpec]);

/** The company's data in `company.ts`, with what a page reads through a function of its own. See `functions.ts`. */
export const liveSources = {
  ...sources,
  run: {
    description: "The answer of a function you wrote with write_function. `at` is when it ran, in milliseconds. It runs at most once in 5 seconds for everybody together, and asked sooner it gives the last answer. A new `turn` asks again.",
    signature: '(query: { function: string; input?: object; turn?: number }) => { at: number; answer: any }',
    example: 'useQuery("run", { function: "fn_3f9a51c07be2", turn })',
  },
};
