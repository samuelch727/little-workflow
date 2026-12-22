import { MockLanguageModelV3 } from "ai/test";
import { resultSchema } from "../agents/data-assistant/tools/result";

type Reply = Awaited<ReturnType<MockLanguageModelV3["doGenerate"]>>;
type Prompt = Parameters<MockLanguageModelV3["doGenerate"]>[0]["prompt"];
const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

function say(text: string): Reply {
  return { content: [{ type: "text", text }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
}

function call(toolName: string, toolCallId: string, spec: object): Reply {
  return {
    content: [{ type: "tool-call", toolName, toolCallId, input: JSON.stringify(spec) }],
    finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
  };
}

function salesDates(question: string) {
  const quarter = /\bq([1-4])\s+(20\d{2})\b/i.exec(question);
  const year = quarter?.[2] ?? /\b(?:fy\s*)?(20\d{2})\b/i.exec(question)?.[1];
  if (!year) return {};
  const start = quarter ? (Number(quarter[1]) - 1) * 3 : 0;
  const iso = (date: Date) => date.toISOString().slice(0, 10);
  return {
    from: iso(new Date(Date.UTC(Number(year), start, 1))),
    through: iso(new Date(Date.UTC(Number(year), start + (quarter ? 3 : 12), 0))),
  };
}

function mockReply(prompt: Prompt): Reply {
  const lastUser = prompt.findLastIndex(message => message.role === "user");
  const user = prompt[lastUser];
  const question = user?.role === "user" ? user.content.flatMap(part => part.type === "text" ? [part.text.toLowerCase()] : []).join(" ") : "";
  const results = prompt.slice(lastUser + 1).flatMap(message => message.role === "tool" ? message.content : []);
  const callId = `sample-${lastUser}-query`;
  if (!results.length) {
    const team = question.includes("office") ? "office" : question.includes("field") ? "field" : undefined;
    const filters = { team };
    if (question.includes("headcount") || question.includes("how many people") || question.includes("count staff")) {
      return call("query_people", callId, { table: "staff", metric: "headcount", filters });
    }
    if (question.includes("directory")) return call("query_people", callId, { table: "staff", metric: "directory", filters });
    if (question.includes("leave")) return call("query_people", callId, { table: "leave", metric: "leave_days", filters });
    if (/payroll|annual pay/.test(question)) return call("query_people", callId, { table: "pay", metric: "annual_pay", filters });
    if (/sales|sell|sold|revenue|units/.test(question)) {
      const north = question.includes("north");
      const south = question.includes("south");
      const compare = north && south;
      return call("query_sales", callId, {
        table: "orders",
        metric: /revenue/.test(question) ? "revenueUsd" : "units",
        filters: {
          ...salesDates(question),
          product: question.includes("city bike") ? "city" : question.includes("trail bike") ? "trail" : undefined,
          region: compare ? undefined : north ? "north" : south ? "south" : undefined,
        },
        groupBy: compare ? "region" : question.includes("monthly") ? "month" : "total",
      });
    }
    return say("Try asking for headcount, sales revenue, or units sold in a specific period.");
  }

  const query = results.find(part => part.type === "tool-result" && part.toolCallId === callId);
  const output = query?.type === "tool-result" && query.output.type === "json" ? query.output.value : undefined;
  const parsed = resultSchema.safeParse(output);
  if (!parsed.success) {
    const hint = output && typeof output === "object" && "hint" in output && typeof output.hint === "string" ? output.hint : "";
    return say(`That request is not allowed. ${hint}`.trim());
  }

  const { resultId, rows, scope, units } = parsed.data;
  const directory = rows.some(row => "email" in row);
  if (!results.some(part => part.type === "tool-result" && part.toolName === "show_chart")) {
    return call("show_chart", `sample-${lastUser}-chart`, {
      resultId, kind: directory ? "table" : question.includes("monthly") ? "line" : "bar",
      x: directory ? "name" : "label", y: directory ? "email" : "value",
    });
  }
  if (directory) return say(`The chart lists the authorized directory for ${scope}.`);

  const values = rows.map(row => Number(row.value));
  const compared = question.includes("north") && question.includes("south");
  const figure = compared
    ? Number(rows.find(row => row.label === "north")?.value ?? 0) - Number(rows.find(row => row.label === "south")?.value ?? 0)
    : values.reduce((sum, value) => sum + value, 0);
  return say(`${compared ? "North minus South" : "The result"} is ${figure.toLocaleString("en-US")} ${units.value} for ${scope}.`);
}

export function offlineModel() {
  return new MockLanguageModelV3({
    provider: "synthetic", modelId: "pebble-fixture",
    doGenerate: async ({ prompt }) => mockReply(prompt),
    doStream: async ({ prompt }) => {
      const reply = mockReply(prompt);
      return { stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          for (const part of reply.content) {
            if (part.type === "text") {
              controller.enqueue({ type: "text-start", id: "text" });
              controller.enqueue({ type: "text-delta", id: "text", delta: part.text });
              controller.enqueue({ type: "text-end", id: "text" });
            } else if (part.type === "tool-call") {
              controller.enqueue(part);
            }
          }
          controller.enqueue({ type: "finish", finishReason: reply.finishReason, usage });
          controller.close();
        },
      }) };
    },
  });
}
