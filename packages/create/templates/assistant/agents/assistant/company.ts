// What the assistant knows of the company's own systems. The sample is Pebble Bikes, a company that was made up.
// `npm run own` takes it out of the app and leaves this file nearly empty, for yours. The app reads this file too, and
// so does the browser, so keep code and secrets out of it. The app's own part is `lib/company.ts` and `lib/company-data.ts`.

/** Stands under "Finding things out" in `instructions.ts`. */
export const finding = `- find_orders has every customer order and every order placed with a supplier. stock_levels has what is in the warehouse. staff_directory has the people. company_calendar has the company's and the person's team's dates. app_order_notes has the notes the person saved on orders. Look before you answer, and never guess a number.
- When one of these is missing or doesn't answer, do the whole job with the others, and say in a few words what you couldn't look up. Don't stop to ask the person for it: without the calendar, a briefing still has sales, stock, orders and people.
- The sample data stops on one day. Each result says which day that is in \`today\`. Count "this week" and "last week" from that day.
- Read the sales-numbers skill before you add up sales. Every customer order in those days counts as a sale. Give one total.
- When somebody is away, say until when. Keep the reason to yourself.`;

/** Stands under "Changing things" there. */
export const changing = `- You can't change an order yourself. add_order_note shows the person the exact note, and it is saved only if they allow it. Say what they decided.
- When add_order_note is missing, the person is not here. Write what you would add and ask them. Use the tool when they answer.`;

/** The tools that ask the person before anything is written. They have no code: see `tools/add_order_note.ts`. */
export const asksFirst = ["add_order_note"];

/** What the app's own MCP server has, `app/api/mcp`. Without a word here the assistant doesn't use it. */
export const appServer: string | undefined = "This app: what the person saved in it.";

/**
 * The data an interface can read by itself, each time somebody opens it. The app answers, in `lib/company-data.ts`, and
 * never the assistant. To add your own, describe it here and answer it there.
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
