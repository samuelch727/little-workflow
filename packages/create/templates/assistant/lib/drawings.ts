import { marked, type Tokens } from "marked";
import { blocksOf } from "./office/markdown.ts";

// Markdown draws a block of code whose first line names one of these. `mermaid` is a flowchart or another diagram, which
// GitHub and many other programs draw too. `little-ui` is a chart, or anything else that little-ui has, with its numbers in it.

export const drawn = ["mermaid", "little-ui"] as const;
export type Drawn = (typeof drawn)[number];
export const isDrawn = (language: unknown): language is Drawn => drawn.includes(language as Drawn);

/** What somebody begins with who adds one. */
export const flowchart = "flowchart TD\n  A[Order comes in] --> B{In stock?}\n  B -->|Yes| C[Send it]\n  B -->|No| D[Order more]\n  D --> C";
const rows = '\n  data={[\n    { month: "Jan", Shop: 12, Online: 7 },\n    { month: "Feb", Shop: 15, Online: 9 },\n    { month: "Mar", Shop: 14, Online: 13 },\n  ]}\n/>';
const parts = '\n  data={[\n    { name: "Shop", sold: 41 },\n    { name: "Online", sold: 29 },\n    { name: "Fairs", sold: 12 },\n  ]}\n/>';
export const charts = [
  ["Columns", `<BarChart label="Sales" category="month"${rows}`], ["Bars", `<BarChart label="Sales" category="month" horizontal${rows}`], ["Lines", `<LineChart label="Sales" category="month"${rows}`],
  ["Area", `<AreaChart label="Sales" category="month" stacked${rows}`], ["Pie", `<PieChart label="Sales" category="name" value="sold"${parts}`],
] as const;

/** What is wrong in a drawing. Only an `error` keeps it from being drawn. */
export type Mistake = { error: boolean; message: string };

/** Reads a drawing without drawing it, here and on the server. */
export async function mistakesIn(language: Drawn, source: string): Promise<Mistake[]> {
  if (!source.trim()) return [{ error: true, message: "There is nothing to draw yet." }];
  if (language === "mermaid") {
    const { parse } = await import("mermaid");
    return parse(source).then(() => [], (error: Error) => [{ error: true, message: error.message }]);
  }
  const [{ compile }, { defaultCatalog }] = await Promise.all([import("@little-ui/compiler"), import("@little-ui/catalog")]);
  // A document says the same to everybody and stays as it was written. So it reads no data, as a page does.
  if (/\buse(?:Query|Mutation)\s*\(/u.test(source)) return [{ error: true, message: "A document reads no data. Write the numbers into the drawing." }];
  return compile(source, defaultCatalog, { actions: false }).diagnostics.filter(({ severity }) => severity !== "info").map(({ severity, message }) => ({ error: severity === "error", message }));
}

/** The same for a whole text, for the assistant. The numbers are the ones that it reads and changes blocks by. */
export async function mistakesInText(text: string): Promise<string[]> {
  const found: Promise<string[]>[] = [];
  for (const [at, block] of blocksOf(text).entries()) marked.walkTokens(marked.lexer(block), token => {
    const { type, lang, text } = token as Tokens.Code;
    if (type === "code" && isDrawn(lang)) found.push(mistakesIn(lang, text).then(mistakes => mistakes.map(({ message }) => `Block ${at + 1}: ${message}`)));
  });
  return (await Promise.all(found)).flat().slice(0, 20);
}
