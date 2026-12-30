import { defaultCatalog, withoutColors } from "@little-ui/catalog";

// What the assistant can build an interface from. The app reads this file too, so both know the same parts and data.

/** The components of little-ui. The assistant picks no colors, so every interface has the ones in `app/globals.css`. */
export const catalog = withoutColors(defaultCatalog);

/**
 * The data an interface can read by itself, each time somebody opens it. The app answers, in `lib/sources.ts`, and never the
 * assistant. To add your own, describe it here and answer it there.
 */
export const sources = {
  orders: {
    description: "Customer orders (sale) or orders placed with a supplier (purchase), as find_orders has them. Amounts are in euros. `today` is the last day of the data.",
    signature: '(query: { kind?: "sale" | "purchase"; from?: string; through?: string; model?: string; status?: string }) => { today: string; orders: { id: string; date: string; model: string; quantity: number; totalEur: number; status: string; customer?: string; city?: string; supplier?: string; due?: string }[] }',
    example: 'useQuery("orders", { from: "2026-12-14", through: "2026-12-20" })',
  },
  stock: {
    description: "What is in the warehouse now, how many fit, and the price in euros.",
    signature: "(query: {}) => { today: string; models: { model: string; inStock: number; full: number; priceEur: number }[] }",
    example: 'useQuery("stock", {})',
  },
  people: {
    description: "The people at Pebble Bikes, and until when somebody is away.",
    signature: '(query: { name?: string; team?: "Office" | "Field" | "Workshop" }) => { today: string; people: { name: string; team: string; job: string; email: string; away?: { until: string } }[] }',
  },
  calendar: {
    description: "The company's dates and those of the team of the person who looks.",
    signature: "(query: { from?: string; through?: string }) => { today: string; events: { date: string; title: string; who: string }[] }",
  },
};

/** The same, with what a page reads through a function of its own. See `functions.ts`. */
export const liveSources = {
  ...sources,
  run: {
    description: "The answer of a function you wrote with write_function. `at` is when it ran, in milliseconds. It runs at most once in 5 seconds for everybody together, and asked sooner it gives the last answer. A new `turn` asks again.",
    signature: '(query: { function: string; input?: object; turn?: number }) => { at: number; answer: any }',
    example: 'useQuery("run", { function: "fn_3f9a51c07be2", turn })',
  },
};
