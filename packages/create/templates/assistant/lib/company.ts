import {
  BookmarkIcon, CalendarIcon, EyeIcon, PackageIcon, ReceiptTextIcon, TrendingUpIcon, UsersIcon, createLucideIcon, type LucideIcon,
} from "lucide-react";

// What the pages say about the company and its own systems. The sample is a bike company that was made up.
// `npm run own` takes it out of the app and leaves this file nearly empty, for yours. The name is in `lib/brand.ts`.

/** This app still shows the sample company. Only then `npm start` begins the setup guide, which asks about bikes. */
export const sample: boolean = true;

/** Stands beside the name. */
export const CompanyIcon: LucideIcon = createLucideIcon("pebble", [["path", { d: "M12.3 4c4.7 0 8.2 2.8 8.2 7.6 0 5.1-3.9 8.8-8.8 8.8-4.9 0-8.1-3.4-8.1-8 0-5.1 3.8-8.4 8.7-8.4Z", fill: "currentColor", key: "stone" }]]);

type Starter = { icon: LucideIcon; text: string; /** Only an admin gets it. */ admin?: boolean };
/** What a person can ask first. */
export const starters: Starter[] = [
  { icon: TrendingUpIcon, text: "How did we sell this week?" },
  { icon: UsersIcon, text: "Get me ready for Monday's meeting." },
  { icon: EyeIcon, text: "Tell me when any bike drops below 5 in stock." },
  { icon: BookmarkIcon, text: "Remember that I like short answers." },
];

/** What a person can ask for, on a page that has nothing yet. */
export const examples = {
  watching: ["Tell me when any bike drops below 5 in stock.", "Remind me in 1 hour to call Velo Parts."],
  workflows: ["Make a workflow for our Monday briefing.", "Make a workflow that lists the orders that wait too long."],
  pages: ["Make me a page of our sales, week by week.", "Make me a page that shows what is low in stock."],
};

/** What a tool of the company does, in the conversation while it runs and afterwards, and as a step of a workflow. */
export const tools: Record<string, { doing: string; done: string; step: string; icon: LucideIcon }> = {
  find_orders: { doing: "Looking through the orders", done: "Looked through the orders", step: "Looks through the orders", icon: ReceiptTextIcon },
  stock_levels: { doing: "Checking the stock", done: "Checked the stock", step: "Checks the stock", icon: PackageIcon },
  staff_directory: { doing: "Looking people up", done: "Looked people up", step: "Looks people up", icon: UsersIcon },
  company_calendar: { doing: "Reading the calendar", done: "Read the calendar", step: "Reads the calendar", icon: CalendarIcon },
};

/** What the card says for a tool that asks first: what will change, and the exact words that will be written. */
export const asks: Record<string, (input: any) => { title: string; text: string }> = {
  add_order_note: ({ order, note }: { order: string; note: string }) => ({ title: `Add a note to order ${order}`, text: note }),
};
