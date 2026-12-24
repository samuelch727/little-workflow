import { MockLanguageModelV3 } from "ai/test";

/**
 * A stand-in for a language model, so the app runs with no keys. It follows the small script in
 * `answer` and calls the same tools a model would. To use a real one, see `dev.ts`.
 */
export function standInModel() {
  return new MockLanguageModelV3({
    provider: "stand-in", modelId: "scripted",
    doGenerate: async ({ prompt }) => {
      const step = answer(prompt as Message[]);
      return { content: [content(step)], finishReason: finish(step), usage, warnings: [] };
    },
    doStream: async ({ prompt }) => {
      const step = answer(prompt as Message[]);
      const part = content(step);
      return { stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          if (part.type === "text") {
            controller.enqueue({ type: "text-start", id: "text" });
            for (const delta of part.text.split(/(?<=\s)/u)) controller.enqueue({ type: "text-delta", id: "text", delta });
            controller.enqueue({ type: "text-end", id: "text" });
          } else controller.enqueue(part);
          controller.enqueue({ type: "finish", finishReason: finish(step), usage });
          controller.close();
        },
      }) };
    },
  });
}

type Part = { type: string; text?: string; toolName?: string; output?: { type: string; value: unknown } };
type Message = { role: string; content: string | Part[] };
type Step = string | { tool: string; input: object };

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};
const content = (step: Step) => typeof step === "string" ? { type: "text" as const, text: step }
  : { type: "tool-call" as const, toolCallId: crypto.randomUUID(), toolName: step.tool, input: JSON.stringify(step.input) };
const finish = (step: Step) => typeof step === "string" ? { unified: "stop" as const, raw: "stop" } : { unified: "tool-calls" as const, raw: "tool-calls" };

const parts = (message?: Message): Part[] => typeof message?.content === "string" ? [{ type: "text", text: message.content }] : message?.content ?? [];
const text = (message?: Message) => parts(message).map(part => part.text ?? "").join(" ");

/** The next step of this turn: some words, or one tool call. */
function answer(prompt: Message[]): Step {
  const asked = prompt.findLastIndex(({ role }) => role === "user");
  const request = text(prompt[asked]);
  const results = prompt.slice(asked + 1).filter(({ role }) => role === "tool").flatMap(parts).filter(({ type }) => type === "tool-result");
  const system = prompt.filter(({ role }) => role === "system").map(message => text(message)).join("\n");
  const result = results.at(-1)?.output?.value as any;

  // A trigger started this turn. What the check found stands under its prompt.
  const fired = /^([\s\S]*)\n```json\n([\s\S]*)\n```$/u.exec(request);
  if (fired) return report(fired[1]!.trim(), JSON.parse(fired[2]!));

  for (const [pattern, reply] of script) {
    const match = pattern.exec(request);
    if (match) return reply({ match, step: results.length, result, system });
  }
  return "I'm a stand-in with a small script, not a language model. Try one of these:\n\n"
    + "- How did we sell this week?\n- Remember that I like short answers\n- What do you remember about me?\n- Remember for my team that we answer dealers within a day\n- Tell me when any bike drops below 5\n"
    + "- Remind me in 1 minute to call Velo Parts\n- Add a note to order PB-3107: please deliver on 27 December\n- Who is away?\n- What is on the calendar?";
}

type Turn = { match: RegExpExecArray; step: number; result: any; system: string };
const euros = (amount: number) => `€${amount.toLocaleString("en-GB")}`;

const script: [RegExp, (turn: Turn) => Step][] = [
  [/remind me in (\d+) (second|minute|hour)s? to (.+?)[.?!]*$/iu, ({ match: [, count, unit, what], step, result }) => {
    const seconds = Number(count) * { second: 1, minute: 60, hour: 3600 }[unit!.toLowerCase() as "second" | "minute" | "hour"];
    if (step === 0) return { tool: "set_trigger", input: {
      id: `reminder-${Date.now()}`, when: { kind: "at", at: new Date(Date.now() + seconds * 1000).toISOString() },
      description: `Reminder: ${what}`, then: { prompt: `Remind the person to ${what}.` },
    } };
    return result.status === "armed" ? `I'll remind you to ${what} in ${count} ${unit}${count === "1" ? "" : "s"}.` : refused(result);
  }],
  [/tell me when .*(?:below|under) (\d+)/iu, ({ match: [, below], step, result }) => {
    const args = { below: Number(below) };
    if (step === 0) return { tool: "bash", input: { command: writeCheck } };
    if (step === 1) return { tool: "test_trigger", input: { script: checkFile, args, case: "low" } };
    if (step === 2) return { tool: "test_trigger", input: { script: checkFile, args, case: "enough" } };
    if (step === 3) return { tool: "set_trigger", input: {
      id: "stock", when: { kind: "every", every: "1h" }, script: checkFile, args,
      description: `Any bike below ${below} in stock`, then: { prompt: "Tell the person which bikes are low." },
    } };
    return result.status === "armed" ? `I'll check the stock every hour and write to you here when a bike drops below ${below}.` : refused(result);
  }],
  [/^(?:please )?remember (for (?:my|the) team )?(?:that )?(.+?)[.!]*$/iu, ({ match: [, team, said], step }) => {
    const fact = said!.charAt(0).toUpperCase() + said!.slice(1);
    if (step > 0) return team ? `Your team can read it now: ${fact}.` : `I'll remember that: ${fact}.`;
    const name = fact.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "").slice(0, 40) || "note";
    const file = `---\ndescription: ${JSON.stringify(fact)}\n---\n\n${fact}\n`;
    return { tool: "bash", input: { command: `cat > /persistent/memory/${team ? "team" : "personal"}/${name}.md <<'MEMORY'\n${file}MEMORY` } };
  }],
  [/what do you (?:remember|know) about (me|my team)/iu, ({ match: [, who], system }) => {
    const section = system.split(`## /persistent/memory/${who!.toLowerCase() === "me" ? "personal" : "team"}`)[1]?.split("\n## ")[0] ?? "";
    const facts = [...section.matchAll(/^- [^:\n]+\.md: (.+)$/gmu)].map(([, fact]) => `- ${fact}`);
    return facts.length ? `I remember:\n\n${facts.join("\n")}` : "Nothing yet. Tell me something to remember.";
  }],
  [/add a note to (?:order )?(PB-\d+):? *(.+)$/isu, ({ match: [, order, note], step, result }) => {
    if (step === 0) return { tool: "add_order_note", input: { order: order!.toUpperCase(), note } };
    return result?.saved ? `The note is on ${order!.toUpperCase()}.` : "I left the order as it was.";
  }],
  [/\b(?:sell|sold|sales)\b.*\b(this|last) week\b/iu, ({ match: [, which], step, result }) => {
    const [from, through] = which!.toLowerCase() === "this" ? ["2026-12-21", "2026-12-24"] : ["2026-12-14", "2026-12-20"];
    if (step === 0) return { tool: "find_orders", input: { kind: "sale", from, through } };
    const sold = (result.orders as { model: string; quantity: number; totalEur: number; status: string }[]).filter(({ status }) => status !== "refunded");
    const models = Map.groupBy(sold, ({ model }) => model);
    const rows = [...models].map(([model, orders]) => ({ model, bikes: orders.reduce((sum, order) => sum + order.quantity, 0) })).sort((a, b) => b.bikes - a.bikes);
    const total = sold.reduce((sum, { totalEur }) => sum + totalEur, 0);
    return `From ${from} through ${through} you sold ${rows.reduce((sum, { bikes }) => sum + bikes, 0)} bikes for ${euros(total)}, without refunds.\n\n`
      + `| Bike | Sold |\n| --- | ---: |\n${rows.map(({ model, bikes }) => `| ${model} | ${bikes} |`).join("\n")}`;
  }],
  [/\bstock\b/iu, ({ step, result }) => step === 0 ? { tool: "stock_levels", input: {} }
    : (result.models as { model: string; inStock: number }[]).map(({ model, inStock }) => `- ${model}: ${inStock}`).join("\n")],
  [/\baway\b/iu, ({ step, result }) => step === 0 ? { tool: "staff_directory", input: {} }
    : (result.people as { name: string; away?: { until: string } }[]).filter(({ away }) => away).map(({ name, away }) => `- ${name}, until ${away!.until}`).join("\n")],
  [/\bcalendar\b/iu, ({ step, result }) => {
    if (step === 0) return { tool: "company_calendar", input: {} };
    return result?.events ? (result.events as { date: string; title: string }[]).map(({ date, title }) => `- ${date}: ${title}`).join("\n") : "I can't reach the calendar right now.";
  }],
];

const refused = ({ message }: { message?: string }) => `I couldn't set that up. ${message ?? ""}`.trim();

function report(prompt: string, { data }: { data?: { low?: { model: string; inStock: number }[] } }): Step {
  if (data?.low) return `Stock is low.\n\n${data.low.map(({ model, inStock }) => `- ${model}: ${inStock} left`).join("\n")}`;
  return /^Remind the person to (.+)\.$/su.exec(prompt)?.[1]?.replace(/^/u, "You asked me to remind you to ").concat(".") ?? prompt;
}

const checkFile = "/persistent/checks/stock.ts";
const stockCase = (name: string, inStock: number, fire: boolean) => ({
  name, args: { below: 5 }, tools: [{ tool: "stock_levels", input: {}, output: { models: [{ model: "City 2", inStock }] } }], expect: { fire },
});
/** What a model would write for "tell me when any bike drops below 5". */
const writeCheck = `cat > ${checkFile} <<'CHECK'
import type { TriggerCheck } from "@little-stack/harness";

const check: TriggerCheck<{ below: number }> = async ({ tools, args }) => {
  const { models } = await tools.stock_levels({}) as { models: { model: string; inStock: number }[] };
  const low = models.filter(({ inStock }) => inStock < args.below);
  return { fire: low.length > 0, data: { low } };
};

export default check;
CHECK
cat > ${checkFile.replace(".ts", ".cases.json")} <<'CASES'
${JSON.stringify([stockCase("low", 4, true), stockCase("enough", 5, false)], null, 2)}
CASES`;
