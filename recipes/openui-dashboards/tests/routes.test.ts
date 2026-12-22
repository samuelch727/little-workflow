import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { generateHarness } from "@little-stack/harness";
import { createDashboardAgent } from "../agents/hr-dashboards/agent.ts";
import { POST as agentToken } from "../app/api/agent-token/route.ts";
import { POST as agentTools } from "../app/api/agent-tools/route.ts";
import { POST as chat } from "../app/api/chat/route.ts";
import { GET as list, POST as save } from "../app/api/dashboards/route.ts";
import { POST as share } from "../app/api/dashboards/[id]/share/route.ts";
import { POST as hr } from "../app/api/hr/[tool]/route.ts";
import { POST as signIn } from "../app/api/viewer/route.ts";
import { hrScope } from "../hr/remote.ts";
import { browserSession } from "../server/browser.ts";
import { dashboardStore } from "../server/dashboards.ts";
import { signHrToken } from "../server/hr-token.ts";
import { localRequest as request, program, scriptedAgentModel } from "./fixtures.ts";

const headcount = { year: "2026", groupBy: "department", department: "All" };
const hrContext = (tool: string) => ({ params: Promise.resolve({ tool }) });

async function viewer(id: string, previous?: string) {
  const response = await signIn(request("/api/viewer", { id }, previous));
  assert.equal(response.status, 204);
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  assert.ok(cookies.every(cookie => cookie.includes("HttpOnly; SameSite=Strict")));
  return cookies.map(cookie => cookie.split(";")[0]).join("; ");
}

test("browser routes preserve the shared layout and run its queries as the opener", async () => {
  const cwd = process.cwd();
  const directory = mkdtempSync(join(tmpdir(), "pebble-dashboards-"));
  process.chdir(directory);
  try {
    const mei = await viewer("mei");
    const omar = await viewer("omar");

    const created = await save(request("/api/dashboards", { ui: program }, mei));
    assert.equal(created.status, 200);
    const dashboard = await created.json();
    assert.equal(dashboard.title, "Headcount");
    const shareContext = { params: Promise.resolve({ id: dashboard.id }) };

    assert.deepEqual(await list(request("/api/dashboards", undefined, omar)).json(), []);
    assert.equal((await save(request("/api/dashboards", { id: dashboard.id, ui: program }, omar))).status, 404);
    assert.equal((await share(request("/api/dashboards/share", { shared: true }, omar), shareContext)).status, 404);
    assert.equal((await share(request("/api/dashboards/share", { shared: true }, mei), shareContext)).status, 200);
    const [shared] = await list(request("/api/dashboards", undefined, omar)).json();
    assert.equal(shared.ui, program);
    assert.equal(shared.owner.name, "Mei Lin");

    const company = await hr(request("/api/hr/headcount", headcount, mei), hrContext("headcount")).then(r => r.json());
    const workshop = await hr(request("/api/hr/headcount", headcount, omar), hrContext("headcount")).then(r => r.json());
    assert.equal(company.covers, "All departments");
    assert.equal(company.total, company.rows.reduce((sum: number, row: { people: number }) => sum + row.people, 0));
    assert.equal(workshop.covers, "Workshop only");
    const changedDisplay = omar.replace("hr-viewer=omar", "hr-viewer=mei");
    assert.deepEqual(await hr(request("/api/hr/headcount", headcount, changedDisplay), hrContext("headcount")).then(r => r.json()), workshop);
    assert.deepEqual(workshop.rows, company.rows.filter((row: { group: string }) => row.group === "Workshop"));
    assert.equal((await hr(request("/api/hr/headcount", { ...headcount, department: "Retail" }, omar), hrContext("headcount"))).status, 403);
    assert.equal((await hr(request("/api/hr/headcount", { ...headcount, user: "mei" }, omar), hrContext("headcount"))).status, 400);
    assert.equal((await save(request("/api/dashboards", { ui: program, results: company }, mei))).status, 400);
    assert.equal((await save(request("/api/dashboards", { ui: program.replace("headcount", "invented") }, mei))).status, 400);

    const db = new DatabaseSync(join(directory, ".data", "dashboards.sqlite"), { readOnly: true });
    try {
      const [row] = db.prepare("SELECT * FROM dashboard").all();
      assert.deepEqual(Object.keys(row).sort(), ["id", "owner_id", "shared", "ui", "updated_at"]);
      assert.equal(row.ui, program);
    } finally {
      db.close();
    }
  } finally {
    dashboardStore().close();
    process.chdir(cwd);
    rmSync(directory, { recursive: true, force: true });
  }
});

function remoteRequest(input: unknown, credential?: string, sessionId = "chat", scope = hrScope) {
  return new Request("http://localhost/api/agent-tools", {
    method: "POST", headers: {
      "content-type": "application/json", ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    },
    body: JSON.stringify({ v: 1, tool: "headcount", toolCallId: "call", scope, sessionId, input }),
  });
}

test("demo identity is local and browser, chat and HR credentials stay bound to the signed-in session", async t => {
  assert.equal((await signIn(request("/api/viewer", { id: "mei" }, undefined, { host: "example.invalid" }))).status, 403);
  assert.equal((await signIn(request("/api/viewer", { id: "mei" }, undefined, { origin: "http://other.invalid" }))).status, 403);
  const omar = await viewer("omar");
  const session = browserSession(request("/api/hr/headcount", headcount, omar))!;
  const credential = await signHrToken(session, "chat");
  assert.equal((await agentTools(remoteRequest(headcount))).status, 401);
  assert.equal((await agentTools(remoteRequest(headcount, omar))).status, 401);
  assert.equal((await agentTools(remoteRequest(headcount, "invalid"))).status, 401);
  const result = await (await agentTools(remoteRequest(headcount, credential))).json();
  assert.equal(result.output.covers, "Workshop only");
  const refused = await (await agentTools(remoteRequest({ ...headcount, department: "Retail" }, credential))).json();
  assert.equal(refused.error.code, "forbidden");
  const wrongChat = await (await agentTools(remoteRequest(headcount, credential, "different-chat"))).json();
  assert.equal(wrongChat.error.code, "forbidden");
  const wrongScope = await (await agentTools(remoteRequest(headcount, credential, "chat", "different-scope"))).json();
  assert.equal(wrongScope.error.code, "forbidden");

  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.tick(10 * 60_000);
  assert.equal((await agentTools(remoteRequest(headcount, credential))).status, 200);
  t.mock.timers.tick(session.expiresAt - Date.now() + 1000);
  assert.equal((await agentTools(remoteRequest(headcount, credential))).status, 401);
  t.mock.timers.reset();

  const beforeSwitch = await signHrToken(session, "chat");
  await viewer("mei", omar);
  assert.equal((await agentTools(remoteRequest(headcount, beforeSwitch))).status, 401);
  assert.equal((await hr(request("/api/hr/headcount", headcount, omar), hrContext("headcount"))).status, 401);
});

test("connected mode issues a sealed user token; mocked managed params keep Omar's scope", async t => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("External requests are disabled."); });
  const originalSecret = process.env.LITTLEDB_USER_SECRET;
  const originalUrl = process.env.NEXT_PUBLIC_AGENT_URL;
  process.env.NEXT_PUBLIC_AGENT_URL = "http://localhost:9999/c/pebble-reference";
  process.env.LITTLEDB_USER_SECRET = randomBytes(32).toString("base64url");
  try {
    assert.equal((await agentToken(request("/api/agent-token", {}))).status, 401);
    const omar = await viewer("omar");
    const response = await agentToken(request("/api/agent-token", { actor: "mei", params: { hrToken: "browser" } }, omar));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const { token } = await response.json();
    const [format, payload] = token.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const session = browserSession(request("/api/agent-token", {}, omar))!;
    assert.equal(format, "lut4");
    assert.equal(claims.aud, "pebble-reference");
    assert.equal(claims.sub, session.id);
    assert.equal(typeof claims.sealed, "string");
    assert.equal(Object.hasOwn(claims, "params"), false);
    assert.equal(claims.exp - claims.iat, 120);

    const model = scriptedAgentModel([
      ["headcount", headcount],
      ["headcount", { ...headcount, department: "Retail" }],
    ]);
    const harness = createDashboardAgent({ fetch: agentTools }, model);
    // The managed runtime verifies the outer token and supplies its sealed params.
    // This local reference supplies the same shape without a live provider.
    const result = await generateHarness({
      harness, session: "managed-reference", prompt: "Check company and Retail headcount.",
      extraBody: { userId: `u:${session.id}`, params: { hrToken: await signHrToken(session) } },
    });
    const calls = JSON.stringify(model.doGenerateCalls.at(-1)?.prompt.filter(message => message.role === "tool"));
    assert.match(calls, /Workshop only/u);
    assert.match(calls, /You can only see Workshop data/u);
    assert.ok("text" in result);
    assert.equal(result.text, "Done.");
  } finally {
    if (originalSecret === undefined) delete process.env.LITTLEDB_USER_SECRET;
    else process.env.LITTLEDB_USER_SECRET = originalSecret;
    if (originalUrl === undefined) delete process.env.NEXT_PUBLIC_AGENT_URL;
    else process.env.NEXT_PUBLIC_AGENT_URL = originalUrl;
  }
});

test("the local chat streams a checked dashboard without a model key or network", async t => {
  t.mock.method(globalThis, "fetch", () => { throw new Error("External requests are disabled."); });
  delete process.env.DEEPSEEK_API_KEY;
  assert.equal((await chat(request("/api/chat", {}))).status, 401);
  const omar = await viewer("omar");
  const prompts = [
    ["Draw a headcount dashboard", "headcount"],
    ["Attrition by department this year", "attrition"],
    ["Are people taking their annual leave?", "leave_taken"],
    ["Show open roles", "open_roles"],
  ];
  for (const [text, tool] of prompts) {
    const response = await chat(request("/api/chat", {
      id: `chat-${tool}`,
      messages: [{ id: "message-1", role: "user", parts: [{ type: "text", text }] }],
    }, omar));
    assert.equal(response.status, 200);
    const parts = (await response.text()).split("\n")
      .filter(line => line.startsWith("data: {")).map(line => JSON.parse(line.slice(6)));
    const checked = parts.find(part => part.type === "tool-output-available");
    assert.equal(checked?.output?.ok, true, JSON.stringify(parts.map(part => part.type)));
    assert.ok(checked.output.ui.includes(`Query("${tool}"`));
  }
});
