import { BookmarkIcon, Building2Icon, GlobeIcon, LayoutGridIcon, UsersIcon, type LucideIcon } from "lucide-react";

// What the pages say about your company and its own systems. The company's name is in `lib/brand.ts`.

/** The sample company is gone, and the setup guide with it. */
export const sample: boolean = false;

/** Stands beside the company's name. */
export const CompanyIcon: LucideIcon = Building2Icon;

type Starter = { icon: LucideIcon; text: string; /** Only an admin gets it. */ admin?: boolean };
/** What a person can ask first. */
export const starters: Starter[] = [
  { icon: Building2Icon, text: "Let me tell you what our company does. Remember it for everyone.", admin: true },
  { icon: GlobeIcon, text: "Find three project tools for a small team, and compare them." },
  { icon: LayoutGridIcon, text: "Make me a page to plan a budget." },
  { icon: BookmarkIcon, text: "Remember that I like short answers." },
];

/** What a person can ask for, on a page that has nothing yet. */
export const examples = {
  watching: ["Every Monday at 9, tell me what is new in our field.", "Remind me in 1 hour to call the bank."],
  workflows: ["Make a workflow for our Monday briefing.", "Make a workflow that turns my notes into an email to a customer."],
  pages: ["Make me a page to plan a budget.", "Make me a page with our goals for this quarter."],
};

/** What a tool of the company does, in the conversation while it runs and afterwards, and as a step of a workflow. */
export const tools: Record<string, { doing: string; done: string; step: string; icon: LucideIcon }> = {
  company_people: { doing: "Looking people up", done: "Looked people up", step: "Looks people up", icon: UsersIcon },
};

/** What the card says for a tool that asks first: what will change, and the exact words that will be written. */
export const asks: Record<string, (input: any) => { title: string; text: string }> = {};
