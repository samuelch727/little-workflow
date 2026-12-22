import { MockLanguageModelV4 } from "ai/test";

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};
const departmentFilter = `department = Select("Department", $department, ["All", "Workshop", "Retail", "Sales", "Head office"])`;

function layoutFor(request: string) {
  const year = Number(/\b\d{4}\b/u.exec(request)?.[0] ?? new Date().getUTCFullYear());
  const monthly = /\b(month|monthly|trend)\b/iu.test(request);
  const group = monthly ? "month" : "department";
  const args = `{year: ${year}, groupBy: "${group}", department: $department}`;
  const chart = monthly ? "LineChart" : "BarChart";
  let title: string;
  let measure: string;
  let query: string;
  let summary: string;
  let detail: string;

  if (/\b(attrition|leavers|turnover)\b/iu.test(request)) {
    title = "Attrition";
    measure = "Voluntary departures and attrition rate";
    query = `Query("attrition", ${args})`;
    summary = 'Stat("Voluntary leavers", metrics.leavers), Stat("Attrition rate", metrics.ratePct, "percent")';
    detail = `${chart}("Voluntary departures", metrics.rows, "group", ["leavers"])`;
  } else if (/\b(annual leave|time off|leave)\b/iu.test(request)) {
    title = "Annual leave";
    measure = "Annual leave days taken";
    query = `Query("leave_taken", ${args})`;
    summary = 'Stat("Days taken", metrics.days, "days"), Stat("Days per person", metrics.perPerson, "days")';
    detail = `${chart}("Leave days taken", metrics.rows, "group", ["days"], "days")`;
  } else if (/\b(open roles|hiring|vacancies)\b/iu.test(request)) {
    title = "Open roles";
    measure = "Current vacancies";
    query = 'Query("open_roles", {department: $department})';
    summary = 'Stat("Open roles", metrics.total)';
    detail = 'Table("Vacancies", metrics.rows, [Column("role", "Role"), Column("location", "Location"), Column("daysOpen", "Days open")])';
  } else if (/\b(headcount|staffing|staff)\b/iu.test(request)) {
    title = "Headcount";
    measure = "People employed";
    query = `Query("headcount", ${args})`;
    summary = 'Stat("People employed", metrics.total)';
    detail = `${chart}("People employed", metrics.rows, "group", ["people"])`;
  } else {
    return undefined;
  }
  return `$department = "All"
metrics = ${query}
root = Dashboard("${title}", "${measure}", [department], [summary, detail])
${departmentFilter}
summary = Row([${summary}])
detail = Row([${detail}])`;
}

export function demoModel() {
  return new MockLanguageModelV4({
    provider: "pebble-bikes", modelId: "keyless",
    async doStream({ prompt }) {
      const last = prompt.at(-1);
      const userText = last?.role === "user" ? last.content
        .flatMap(part => part.type === "text" ? [part.text] : []).join(" ") : "";
      const ui = layoutFor(userText);
      const text = last?.role === "tool"
        ? "The dashboard is ready."
        : "The keyless demo can draw dashboards for headcount, attrition, annual leave, and open roles.";
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            if (ui) {
              controller.enqueue({
                type: "tool-call", toolCallId: crypto.randomUUID(), toolName: "render_dashboard",
                input: JSON.stringify({ ui }),
              });
            } else {
              controller.enqueue({ type: "text-start", id: "reply" });
              controller.enqueue({ type: "text-delta", id: "reply", delta: text });
              controller.enqueue({ type: "text-end", id: "reply" });
            }
            controller.enqueue({ type: "finish", finishReason: { unified: ui ? "tool-calls" : "stop", raw: undefined }, usage });
            controller.close();
          },
        }),
      };
    },
  });
}
