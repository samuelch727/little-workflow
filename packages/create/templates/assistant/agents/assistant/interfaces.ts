import { defaultCatalog, defineCatalog, frameSpec, mapSpec } from "@little-ui/catalog";
import { sources } from "./company.ts";
import { fileInputSpec, filesSpec } from "./page-files.ts";
import { whoType } from "./who.ts";

// What the assistant can build an interface from. The app reads this file too, so both know the same parts, data and actions.

/**
 * All of little-ui. `Frame` is a web page that the assistant writes itself, for a game or a 3D scene, and `Map` a street map. `FileInput` and
 * `Files` are for photos and files that people put into a page.
 * An interface has the colors in `app/globals.css` until the assistant picks others. To keep it to those, wrap this in `withoutColors`.
 */
export const catalog = defineCatalog([...Object.values(defaultCatalog.components), frameSpec, mapSpec, fileInputSpec, filesSpec]);

/** The company's data in `company.ts`, with who looks, and what a page reads through a function of its own. See `functions.ts`. */
export const liveSources = {
  ...sources,
  me: {
    description: "The person who looks at it, from their sign-in. Greet them, begin with their team, or leave out what is not for them. "
      + "That hides nothing for good: what some people may not see, a function has to leave out. The for-each-person skill says how.",
    signature: `(query: {}) => ${whoType}`,
    example: 'useQuery("me", {})',
  },
  run: {
    description: "The answer of a function you wrote with write_function. `at` is when it ran, in milliseconds. It runs at most once in 5 seconds for everybody together, or for each person with `perPerson`. Asked sooner, it gives the last answer. A new `turn` asks again.",
    signature: '(query: { function: string; input?: object; turn?: number }) => { at: number; answer: any }',
    example: 'useQuery("run", { function: "fn_3f9a51c07be2", turn })',
  },
};

/** What an interface can do, in a chat and in a page. The app does it as the person who pressed something. */
export const liveActions = {
  save: {
    description: "Gives what the person entered to the `save` of a function you wrote with write_function, and returns what that says. "
      + "When it refuses, this fails with its words in `error.message`, so show them. Afterwards a new `turn` reads what is there now. The pages-that-save skill says how.",
    signature: "(order: { function: string; input: object }) => Promise<any>",
    inPages: true,
  },
};

/** The ones that a saved page may use too. An action without `inPages` is only for what the assistant draws in a chat. */
export const pageActions = Object.entries(liveActions).filter(([, action]) => "inPages" in action && action.inPages).map(([name]) => name);
