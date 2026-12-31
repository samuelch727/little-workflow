import { beforeEach, expect, test, vi } from "vitest";
import { type Flags } from "./auth.js";
import { isReviewsCommand, runReviews } from "./reviews.js";

beforeEach(() => { vi.stubEnv("npm_command", undefined); });

function fixture(...replies: unknown[]) {
  const request = vi.fn<(flags: Flags, method: string, path: string, body?: unknown) => Promise<unknown>>()
    .mockRejectedValue(new Error("Unexpected request"));
  for (const reply of replies) request.mockResolvedValueOnce(reply);
  const write = vi.fn<(line: string) => void>(), hint = vi.fn<(line: string) => void>();
  return { request, write, hint, run: (...args: string[]) => runReviews(args, request, write, hint),
    text: () => write.mock.calls.flat().join("\n") };
}

test("the older review commands keep their own place", () => {
  expect(["start", "list", "show", "stop", "coverage", "traces", undefined].map(action => isReviewsCommand("reviews", action)))
    .toEqual([true, true, true, true, false, false, false]);
});

test.each([
  { args: ["desk"], body: { subject: "harness:desk" } },
  { args: ["workflow:orders", "--shared"], body: { subject: "workflow:orders", shared: true } },
  { args: ["desk", "--group", "customer=acme", "--group", "team=a=b", "--focus", " Refunds this week ", "--max-cost", "1.5"],
    body: { subject: "harness:desk", groups: { customer: "acme", team: "a=b" }, focus: "Refunds this week", maxCostUsd: 1.5 } },
])("starts a review with $args", async ({ args, body }) => {
  const f = fixture({ id: "rvw_one" });
  await f.run("start", ...args, "--project", "shop");
  expect(f.request).toHaveBeenCalledExactlyOnceWith({ project: "shop" }, "POST", "/reviews", expect.objectContaining(body));
  expect(JSON.parse(JSON.stringify(f.request.mock.calls[0]![3]))).toEqual(body);
  expect(f.text()).toBe("Started rvw_one.");
  expect(f.hint).toHaveBeenCalledExactlyOnceWith("See what it finds with littledb reviews show rvw_one --project shop.");
});

test.each([
  ["start"], ["start", "desk", "extra"], ["start", "desk", "--group", "customer=acme", "--shared"], ["start", "desk", "--focus", " "],
  ["start", "desk", "--max-cost", "much"], ["start", "desk", "--shared", "--shared"], ["start", "desk", "--limit", "2"],
  ["list", "--group", "customer=acme"], ["show"], ["show", "rvw_one", "--shared"], ["stop"],
])("refuses reviews %s %s %s %s %s without a request", async (...args) => {
  const f = fixture();
  await expect(f.run(...args.filter(arg => arg !== undefined))).rejects.toThrow(`Usage: littledb reviews ${args[0]}`);
  expect(f.request).not.toHaveBeenCalled();
});

test("asks for each group once with its value, and for a real name and ID", async () => {
  const f = fixture();
  for (const group of ["customer", "=acme", "customer= "]) await expect(f.run("start", "desk", "--group", group)).rejects.toThrow("--group customer=acme");
  await expect(f.run("start", "desk", "--group", "customer=acme", "--group", "customer=zenith")).rejects.toThrow("once for each name");
  await expect(f.run("start", "../desk")).rejects.toThrow("Name an agent");
  await expect(f.run("show", "../keys")).rejects.toThrow("Invalid review ID");
  expect(f.request).not.toHaveBeenCalled();
});

const row = { id: "rvw_one", status: "completed", proposals: 0, issues: null, error: null, subject_slug: "desk", started_at: "2026-12-30T04:00:00.000Z" };
test("lists whose runs each review read and what came of it", async () => {
  const f = fixture({ reviews: [
    { ...row, reads: { customer: "acme", team: "sales" }, wrote: 2, issues: 1 },
    { ...row, id: "rvw_two", reads: {}, proposals: 1, status: "running" },
    { ...row, id: "rvw_three" },
  ] });
  await f.run("list", "desk");
  expect(f.request).toHaveBeenCalledExactlyOnceWith({}, "GET", "/reviews?limit=20&subject=harness%3Adesk");
  expect(f.text().split("\n")).toEqual([
    "rvw_one · desk · customer acme, team sales · completed · 2026-12-30 · 1 issue · 2 rules and skills written",
    "rvw_two · desk · shared agent · running · 2026-12-30 · 1 proposal",
    "rvw_three · desk · completed · 2026-12-30",
  ]);
});

const review = { id: "rvw_one", status: "completed", proposals: 0, error: null, notes: null, startedAt: "2026-12-30T04:00:00.000Z" };
test("shows what one customer's review wrote, and the command for a team inside it", async () => {
  const f = fixture({ proposals: [], review: { ...review, reads: { customer: "acme" },
    additions: [{ kind: "rule", name: "refunds", title: "Refunds", who: { customer: "acme" }, state: "live" }],
    scopedIssues: [{ title: "Wrong price", summary: "It quotes\u001b[31m last year's.", traceIds: ["tr_1", "tr_2"] },
      { title: "No oiling plan", summary: "They offer it in every mail.", onlyHere: true, traceIds: [] }],
    narrower: [{ customer: "acme", team: "West's desk" }], answers: [{ question: "Is a tool missing?", answer: "yes" }], asked: [] } });
  await f.run("show", "rvw_one");
  expect(f.text().split("\n")).toEqual([
    "rvw_one · customer acme · completed · 2026-12-30",
    "Wrote", "  rule Refunds for customer acme, live",
    "Goes wrong here", "  Wrong price: It quotes\\u001b[31m last year's. (tr_1, tr_2)",
    "  No oiling plan: They offer it in every mail. Only here.",
    "Only for some of them", "  customer acme, team West's desk",
    "    littledb reviews start <agent> --group customer=acme --group 'team=West'\\''s desk'",
    "Answered for the shared agent", "  Is a tool missing? yes",
  ]);
});

test("shows only counts for the shared agent, and says when nothing came of a review", async () => {
  const f = fixture({ proposals: [{ id: "prp_one", title: "Ask for the order number" }], review: { ...review, reads: {}, proposals: 1,
    counts: { problems: [{ kind: "wrong_facts", target: "agent/prompt.md", groups: 4 }],
      questions: [{ id: "q", text: "Is a tool missing?", answers: [{ answer: "yes", groups: 5 }, { answer: "no", groups: null }] }] },
    asked: [{ text: "Is it slow?", answers: ["yes", "no"], open: true }] } }, { proposals: [], review },
    { proposals: [], review: { ...review, status: "failed", notes: "First.\n\nSecond.", error: "No budget." } });
  await f.run("show", "rvw_one");
  expect(f.text().split("\n")).toEqual([
    "rvw_one · shared agent · completed · 2026-12-30",
    "Proposed for everyone", "  prp_one Ask for the order number",
    "The same in several groups", "  wrong facts, agent/prompt.md: 4",
    "What the groups answered", "  Is a tool missing? yes 5, no under 3",
    "Asked every group", "  Is it slow? Waits for answers.",
  ]);
  f.write.mockClear();
  await f.run("show", "rvw_one");
  expect(f.text()).toBe("rvw_one · completed · 2026-12-30\nNothing to change.");
  f.write.mockClear();
  await f.run("show", "rvw_one");
  expect(f.text()).toBe("rvw_one · failed · 2026-12-30\nFirst.\nSecond.\nIt stopped: No budget.");
});

test("stops a review and prints the server's answer with --json", async () => {
  const f = fixture({ ok: true }, { ok: true });
  await f.run("stop", "rvw_one");
  expect(f.request).toHaveBeenCalledExactlyOnceWith({}, "POST", "/reviews/rvw_one/stop");
  expect(f.text()).toBe("rvw_one stops.");
  f.write.mockClear();
  await f.run("stop", "rvw_one", "--json");
  expect(JSON.parse(f.text())).toEqual({ ok: true });
});
