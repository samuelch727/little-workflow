import assert from "node:assert/strict";
import { createHmac, hkdfSync } from "node:crypto";
import test, { before } from "node:test";
import { createHarness, localHost, type HarnessMcpServerConfig } from "@little-stack/harness";
import { startAgentServer } from "@little-stack/harness/server";
import { bundleAgent } from "@little-stack/littledb/agents/bundle";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MockLanguageModelV3 } from "ai/test";
import { call, connect, cookieOf, member, site } from "./app.ts";

const { personOfAppToken, signAppToken } = await import("../lib/app-token.ts");
const { POST: mcp } = await import("../app/api/mcp/route.ts");
const { POST: params } = await import("../app/api/agent-params/route.ts");
const { agentFolder } = await import("../agents/assistant/local.ts");
const { assistantFolder } = await import("../lib/local.ts");

let admin = "";
let mina = { cookie: "", id: "" };
let joe = { cookie: "", id: "" };
before(async () => {
  admin = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  mina = await member(admin, "Mina");
  joe = await member(admin, "Joe");
  for (const [cookie, order, note] of [[mina.cookie, "PB-2001", "Call before delivery"], [joe.cookie, "PB-2002", "Gift wrap"]] as const) {
    assert.equal((await call("POST", "/api/allow", { cookie, body: { tool: "add_order_note", input: { order, note } } })).status, 200);
  }
});

/** LittleDB, or anyone else, calling `/api/mcp` with this key. Next.js answers 405 for a method the route doesn't have. */
const appFetch = (key?: string): typeof fetch => async (input, init) => {
  const request = new Request(input, init);
  if (request.method !== "POST") return new Response(null, { status: 405 });
  if (key) request.headers.set("authorization", `Bearer ${key}`);
  return mcp(request);
};

test("the app's MCP server shows each person only their own notes", async t => {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", site), { fetch: appFetch(signAppToken(mina.id)) }));
  t.after(() => client.close());
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name, annotations }) => [name, annotations?.readOnlyHint]), [["order_notes", true]]);

  const notes = async (input: Record<string, unknown>) => JSON.parse((await client.callTool({ name: "order_notes", arguments: input }) as { content: { text: string }[] }).content[0]!.text).notes;
  assert.deepEqual((await notes({})).map(({ order, note }: { order: string; note: string }) => [order, note]), [["PB-2001", "Call before delivery"]]);
  assert.deepEqual(await notes({ order: "PB-2002" }), [], "Joe's note is not hers");
});

test("a key that is missing, changed, old or for a blocked person opens nothing", async () => {
  const status = async (key?: string) => (await appFetch(key)(`${site}/api/mcp`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })).status;
  const key = signAppToken(joe.id);
  assert.equal(personOfAppToken(key), joe.id);
  assert.equal(await status(), 401);
  assert.equal(await status(key.replace(joe.id, mina.id)), 401, "another person's name");
  assert.equal(await status(signAppToken(joe.id, Date.now() - 3 * 3_600_000)), 401, "ended an hour ago");
  assert.equal(personOfAppToken(key, Date.now() + 2 * 3_600_000 - 1000), joe.id, "lasts two hours");

  assert.equal((await call("PATCH", `/api/people/${joe.id}`, { cookie: admin, body: { blocked: true } })).status, 200);
  assert.equal(await status(key), 401, "stops at once when he is blocked");
  assert.equal((await call("PATCH", `/api/people/${joe.id}`, { cookie: admin, body: { blocked: false } })).status, 200);
});

test("LittleDB gets a person's key for a turn that no page started, and only LittleDB can ask", async t => {
  const secret = "a secret for tests only";
  const key = hkdfSync("sha384", secret, "", "littledb/user-token/params-refresh/v1", 48);
  const ask = (user: string) => {
    const body = JSON.stringify({ id: "refresh-1", user, connection: "lc_test", chatId: "main", reason: "turn-start" });
    const at = String(Math.floor(Date.now() / 1000));
    const signature = `sha384=${createHmac("sha384", Buffer.from(key)).update(`${at}.${body}`).digest("hex")}`;
    return params(new Request(`${site}/api/agent-params`, { method: "POST", body, headers: { "x-littledb-timestamp": at, "x-littledb-signature": signature } }));
  };
  assert.equal((await ask(mina.id)).status, 401, "not connected");
  connect(t, { LITTLEDB_USER_SECRET: secret });
  const answer = await (await ask(mina.id)).json() as { token?: string };
  assert.match(answer.token ?? "", /\S{100}/u);
  assert.deepEqual(await (await ask("somebody-else")).json(), { signedOut: true });
});

test("the deployed assistant lists the app's server only when it has the app's address", async t => {
  const servers = async () => (await bundleAgent(agentFolder)).manifest.mcp?.map(({ id, url, auth }) => ({ id, url, auth }));
  assert.equal(await servers(), undefined);
  process.env.APP_URL = "https://assistant.example";
  t.after(() => { delete process.env.APP_URL; });
  assert.deepEqual(await servers(), [{
    id: "app", url: "https://assistant.example/api/mcp", auth: { mode: "param", header: "authorization", name: "appToken", scheme: "bearer" },
  }]);
  process.env.APP_URL = "https://agents.example/listen/lst_a";
  assert.equal((await servers())?.[0]?.url, "https://agents.example/listen/lst_a/api/mcp", "the address of a computer has a path of its own");
});

test("the assistant reads the app's server with the person's key, and goes on without it when it has none", async t => {
  process.env.APP_URL = site;
  // A copy of agent.ts of its own, made while APP_URL is set.
  const copy = new URL("../agents/assistant/agent.ts?with-app", import.meta.url).href;
  const { default: deployed } = await import(copy) as typeof import("../agents/assistant/agent.ts");
  delete process.env.APP_URL;
  const app = deployed.config.mcp!.servers.find(({ id }) => id === "app")!;
  const servers: HarnessMcpServerConfig[] = [{ ...app, transport: { ...app.transport, fetch: appFetch() } as HarnessMcpServerConfig["transport"] }];

  // A model that reads the notes when it can, and says what it got.
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt, tools = [] }) => {
      const last = prompt.at(-1)!;
      const done = { usage: { inputTokens: {}, outputTokens: {} } as never, warnings: [] };
      if (last.role === "tool") {
        const output = (last.content.at(-1) as { output: { value: unknown } }).output.value;
        return { ...done, finishReason: { unified: "stop", raw: undefined }, content: [{ type: "text", text: JSON.stringify(output) }] };
      }
      if (!tools.some(({ name }) => name === "app_order_notes")) {
        return { ...done, finishReason: { unified: "stop", raw: undefined }, content: [{ type: "text", text: "No notes here." }] };
      }
      return { ...done, finishReason: { unified: "tool-calls", raw: undefined }, content: [{ type: "tool-call", toolCallId: "call-1", toolName: "app_order_notes", input: "{}" }] };
    },
  });
  const harness = createHarness({ host: localHost({ dataDir: assistantFolder }), model, mcp: { ...deployed.config.mcp!, servers } });
  const server = await startAgentServer({ agentDir: agentFolder, agentName: "assistant", dataDir: assistantFolder, port: 0, log: () => {}, loadHarness: async () => harness as never });
  t.after(() => server.close());
  const say = async (session: string, extraBody?: object) => {
    const response = await fetch(`${server.url}/sessions/${session}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: "What notes did I put on orders?", extraBody }),
    });
    assert.equal(response.status, 200);
    return (await response.json() as { text: string }).text;
  };

  assert.match(await say("mina.main", { params: { appToken: signAppToken(mina.id) } }), /Call before delivery/u);
  assert.match(await say("mina.main", { params: { appToken: signAppToken(joe.id) } }), /Gift wrap/u, "the key says whose notes, nothing else");
  // A turn that a trigger starts has no params when LittleDB doesn't know `/api/agent-params`.
  assert.equal(await say("mina.watch"), "No notes here.");
});
