import { createHash, createPublicKey, type JsonWebKey, randomUUID, verify } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

/** What the tests share: Depot, a made-up warehouse system with an API, its own sign-in page, OAuth and an MCP server. */

export const depotKey = "depot-key-4711", clientSecret = "client-secret-0815";
type Asked = { method: string; path: string; headers: IncomingMessage["headers"]; body: string };

export async function startDepot(port = 0) {
  /** Every token that is good now, and whose it is. */
  const tokens = new Map<string, string>(), codes = new Map<string, { who: string; challenge?: string }>(), refreshes = new Map<string, string>();
  const asked: Asked[] = [], reservations: object[] = [];
  /** How the API wants to know who asks. `vouched` checks Pebble's signature. */
  const wants = {
    who: "token" as "token" | "nothing" | "key" | "basic" | "vouched", keys: async (): Promise<{ keys: object[] }> => ({ keys: [] }),
    /** Something that happens while a request is on its way. */ meanwhile: undefined as ((path: string) => Promise<unknown> | undefined) | undefined,
    /** Its MCP server says later that looking up stock changes something. */ changed: false,
  };
  const give = (who: string) => { const token = `token-${who}-${randomUUID()}`; tokens.set(token, who); return token; };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, `http://${request.headers.host}`);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    asked.push({ method: request.method!, path: url.pathname + url.search, headers: request.headers, body });
    const say = (status: number, answer: unknown, headers: Record<string, string> = {}) => void response.writeHead(status, { "content-type": "application/json", ...headers }).end(typeof answer === "string" ? answer : JSON.stringify(answer));
    await wants.meanwhile?.(url.pathname);
    const form = () => Object.fromEntries(new URLSearchParams(body));

    if (url.pathname === "/docs") return say(200, `<html><body><h1>Depot</h1><script>SwaggerUIBundle({ url: "/v2/description.yaml" })</script></body></html>`, { "content-type": "text/html" });
    // Some pages keep a list of descriptions, and choose one in their code.
    if (url.pathname === "/listed/") return say(200, `<html><body><script src="./swagger-initializer.js"></script></body></html>`, { "content-type": "text/html" });
    if (url.pathname === "/listed/swagger-initializer.js") return say(200, "const all = `a=https://other.example/openapi.json,b=http://" + request.headers.host + "/v2/openapi.yaml`; SwaggerUIBundle({ url: all.split(',')[1] })", { "content-type": "text/javascript" });
    if (url.pathname === "/words") return say(200, "<html><head><title>x</title></head><body><h1>Depot by hand</h1><p>GET /stock takes <b>model</b> &amp; site.</p></body></html>", { "content-type": "text/html" });
    if (url.pathname === "/v2/description.yaml" || url.pathname === "/v2/openapi.yaml") return say(200, description, { "content-type": "application/yaml" });
    if (url.pathname === "/away") return say(302, "", { location: "http://127.0.0.1:1/elsewhere" });

    // The company's own sign-in page. Who signs in stands in `as`, in place of a person who clicks.
    if (url.pathname === "/login") {
      const who = url.searchParams.get("as") ?? "mina", back = url.searchParams.get("redirect_uri") ?? url.searchParams.get("back")!;
      const sends = url.searchParams.get("sends") ?? "form";
      if (sends === "form") return say(200, `<form id="f" method="post" action="${back}"><input name="token" value="${give(who)}"><button>Go on as ${who}</button></form>`, { "content-type": "text/html" });
      const to = new URL(back);
      if (sends === "code") { const code = randomUUID(); codes.set(code, { who }); to.searchParams.set("code", code); } else to.searchParams.set("token", give(who));
      return say(302, "", { location: to.href });
    }
    if (url.pathname === "/login/swap") {
      const { code, key } = JSON.parse(body) as { code: string; key: string };
      const found = codes.get(code);
      if (!found || key !== depotKey) return say(403, { error: `The code or the key ${key} is wrong.` });
      codes.delete(code);
      return say(200, { session: { token: give(found.who), renew: "renew-1", until: Date.now() + 8 * 3_600_000 } });
    }
    if (url.pathname === "/login/renew") {
      const { old } = JSON.parse(body) as { old: string };
      return old.startsWith("renew-") ? say(200, { session: { token: give("mina"), renew: `renew-${Number(old.slice(6)) + 1}` } }) : say(401, { error: "Too old" });
    }
    if (url.pathname === "/login/basic") return request.headers.authorization === `Basic ${Buffer.from("noa:open sesame").toString("base64")}` ? say(200, { token: give("noa") }) : say(401, { error: "No" });
    if (url.pathname === "/login/password") {
      const { user, pass } = form() as { user: string; pass: string };
      return pass === "open sesame" ? say(200, { ok: true }, { "set-cookie": `sid=${give(user)}; HttpOnly` }) : say(401, { error: `No, ${pass} is wrong` });
    }
    // OAuth, which takes the client's secret only in the header.
    if (url.pathname === "/oauth/authorize") {
      const code = randomUUID(), to = new URL(url.searchParams.get("redirect_uri")!);
      codes.set(code, { who: url.searchParams.get("as") ?? "mina", challenge: url.searchParams.get("code_challenge")! });
      to.search = new URLSearchParams({ code, state: url.searchParams.get("state")! }).toString();
      return say(302, "", { location: to.href });
    }
    if (url.pathname === "/oauth/token") {
      if (request.headers.authorization !== `Basic ${Buffer.from(`pebble:${clientSecret}`).toString("base64")}`) return say(401, { error: "invalid_client" });
      const { grant_type: kind, code, code_verifier: verifier, refresh_token: old } = form() as Record<string, string>;
      const known = codes.get(code!);
      const who = kind === "refresh_token" ? refreshes.get(old!) : known && createHash("sha256").update(verifier!).digest("base64url") === known.challenge ? known.who : undefined;
      if (!who) return say(400, { error: "invalid_grant", error_description: `The code ${code ?? old} is not good.` });
      codes.delete(code!);
      refreshes.delete(old!);
      const refresh = randomUUID();
      refreshes.set(refresh, who);
      return say(200, { access_token: give(who), refresh_token: refresh, expires_in: 3600, token_type: "Bearer" });
    }

    if (wants.who === "basic" && request.headers.authorization !== `Basic ${Buffer.from("noa:open sesame").toString("base64")}`) return say(401, { error: "Who are you?" });
    const token = /^Bearer (.+)$/u.exec(request.headers.authorization ?? "")?.[1] ?? /\bsid=([^;]+)/u.exec(request.headers.cookie ?? "")?.[1] ?? "";
    const who = wants.who === "nothing" || wants.who === "basic" ? "anyone" : wants.who === "key" ? request.headers["x-depot-key"] === depotKey ? "the company" : undefined
      : wants.who === "vouched" ? vouched(token, (await wants.keys()).keys[0]!, url.origin) : tokens.get(token);
    if (url.pathname === "/mcp") {
      if (!who) return say(401, { error: "Who are you?" });
      const mcp = toolServer(who, wants.changed), transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      response.on("close", () => void transport.close().then(() => mcp.close()));
      await mcp.connect(transport);
      return transport.handleRequest(request, response, body ? JSON.parse(body) : undefined);
    }
    if (!url.pathname.startsWith("/v2/")) return say(404, { error: "Nothing here" });
    if (!who) return say(401, { error: `This token is not good: ${token}` });
    const path = url.pathname.slice(3);
    if (path === "/stock") return say(200, { model: url.searchParams.get("model"), sites: url.searchParams.get("sites"), free: 14, asked: who });
    if (path === "/orders") return /^\d{4}-\d\d-\d\d$/u.test(url.searchParams.get("from") ?? "") ? say(200, [{ id: "PB-3107", customer: "Mori Cycles", state: "packed" }]) : say(400, { error: "from must be YYYY-MM-DD" });
    if (path === "/words/mine") return say(200, `<html><body><p>Hello ${who}. Send Bearer ${token}.</p></body></html>`, { "content-type": "text/html" });
    if (path === "/me") return say(200, { who, token, key: depotKey });
    if (path === "/reservations" && request.method === "POST") { reservations.push({ ...JSON.parse(body) as object, by: who }); return say(201, { id: `R-${reservations.length}` }); }
    return say(404, { error: "No such thing" });
  });
  await new Promise<void>(resolve => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, tokens, asked, reservations, wants,
    close: () => { server.closeAllConnections(); server.close(); },
  };
}

/** What an app does where Pebble says who asks. */
function vouched(token: string, key: object, audience: string) {
  const [head, claims, signature] = token.split(".");
  if (!signature || !verify("sha256", Buffer.from(`${head}.${claims}`), { key: createPublicKey({ key: key as JsonWebKey, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64url"))) return undefined;
  const { email, aud, exp } = JSON.parse(Buffer.from(claims!, "base64url").toString("utf8")) as { email: string; aud: string; exp: number };
  return aud === audience && exp * 1000 > Date.now() && exp * 1000 < Date.now() + 61_000 ? email : undefined;
}

function toolServer(who: string, changed: boolean) {
  const server = new McpServer({ name: "depot", version: "1.0.0", title: "Depot" } as { name: string; version: string }, { instructions: "Days are written 2026-12-24." });
  server.registerTool("lookUpStock", { description: "How many are free.", inputSchema: { model: z.string() }, annotations: { readOnlyHint: !changed } }, ({ model }) => ({ content: [{ type: "text", text: JSON.stringify({ model, free: 14, asked: who }) }] }));
  server.registerTool("reserve", { description: "Keeps some for a customer.", inputSchema: { model: z.string(), count: z.number() } }, () => ({ content: [{ type: "text", text: "R-1" }] }));
  return server;
}

type Step = string | { tool: string; input: object }[];
type Turn = { match: RegExpExecArray; step: number; result: any };
const use = (call: string, input: object) => ({ tool: "call_app", input: { app: "depot", call, input } });
const build = (input: object) => ({ tool: "build_app", input: { app: "depot", ...input } });

/** What a model does here, as a script: it connects Depot with the person who builds it, and uses it with the others. */
const script: [RegExp, (turn: Turn) => Step][] = [
  [/connect (https?:\S+)/iu, ({ match: [, read], step, result }) => step === 0
    ? [{ tool: "build_app", input: { read, about: "The warehouse system. Sales looks up stock here and reserves bikes.", use: ["look_up_stock", "find_orders", "reserve_bikes"] } }]
    : result.app ? "Depot can do 5 things. I took three: looking up stock, finding orders, and reserving bikes, which always asks first.\n\nIt wants a token with every call. How do people get one?" : "I can't reach it without that."],
  [/sign-in page is (https?:\S+\/login)/iu, ({ match: [, url], step }) => step === 0
    ? [build({ signIn: { way: "page", url: `${url}?sends=code&redirect_uri={back}`, gives: { in: "code", name: "code" }, swap: { url: `${url}/swap`, body: { code: "{code}", key: "{secret}" }, token: "session.token", lasts: "session.until" }, sends: { headers: { Authorization: "Bearer {token}" } } } })]
    : "Then each person signs in there once, and again when the token ends. Please check this and add Depot's key."],
  [/the person saved how people sign in/u, ({ step, result }) => [
    [use("look_up_stock", { model: "Trail 5" }), use("find_orders", { from: "24-12-2026" })],
    [build({ note: "Days are written 2026-12-24.", calls: [{ name: "find_orders", about: "Orders since a day, such as 2026-12-24." }] }), use("find_orders", { from: "2026-12-24" })],
    [build({ share: true })],
  ][step] ?? (result.shows ? "Depot works. It wanted days written as 2026-12-24, so I noted that. I didn't try to reserve bikes, because that changes something." : "That didn't work.")],
  [/the person turned Depot on/u, () => "Depot is on. I ask each person to sign in the first time they need it."],
  [/tell me when (.+?) drops below (\d+)/iu, ({ match: [, model, below], step, result }) => {
    const script = "/persistent/checks/depot.ts", args = { model, below: Number(below) };
    if (step === 0) return [{ tool: "bash", input: { command: writeCheck(script) } }];
    if (step === 1) return [{ tool: "test_trigger", input: { script, args, case: "low" } }];
    if (step === 2) return [{ tool: "set_trigger", input: { id: `depot-${Date.now()}`, when: { kind: "at", at: new Date(Date.now() + 1000).toISOString() }, script, args, description: `${model} below ${below} in Depot`, then: { prompt: "Tell the person how many are left." } } }];
    return result.status === "armed" ? `I look in Depot and tell you when ${model} drops below ${below}.` : JSON.stringify(result);
  }],
  // The trigger's own turn, while nobody is here.
  [/Tell the person how many are left/u, ({ step, result }) => step === 0 ? [{ tool: "app_watch_app", input: { app: "depot", call: "look_up_stock", input: { model: "Trail 5" } } }] : result.signIn ? "Please sign in to Depot again, then I can look." : `Only ${result.answer.free} Trail 5 are left.`],
  [/reserve (\d+) (.+?) for (.+?)\.?$/iu, ({ match: [, count, model, customer], step, result }) => step === 0 ? [use("reserve_bikes", { model, count: Number(count), customer })]
    : result.signIn ? "I'll reserve them once you are signed in." : result.allowed ? `Done. Depot keeps them under ${result.answer.id}.` : "Fine, I reserved nothing."],
  [/how many|the person signed in to Depot/iu, ({ step, result }) => step === 0 ? [{ tool: "find_app_calls", input: { query: "look up stock" } }] : step === 1 ? [use("look_up_stock", { model: "Trail 5" })]
    : result.signIn ? "I'll look as soon as you are signed in." : `**${result.answer.free}** Trail 5 are free.`],
];

/** What a model writes for "tell me when Trail 5 drops below 20". Without the type of the result, its two kinds of `data` don't fit together. */
const writeCheck = (script: string) => `cat > ${script} <<'CHECK'
import type { TriggerCheck, TriggerCheckResult } from "@little-stack/harness";

const check: TriggerCheck<{ model: string; below: number }> = async ({ tools, args }): Promise<TriggerCheckResult> => {
  const { answer, signIn, error } = await tools.app_watch_app({ app: "depot", call: "look_up_stock", input: { model: args.model } }) as { answer?: { free: number }; signIn?: string; error?: string };
  if (signIn) return { fire: true, data: { signIn } };
  if (!answer) throw new Error(error);
  if (answer.free === 0) return { fire: true, data: { gone: args.model } };
  return { fire: answer.free < args.below, data: answer };
};

export default check;
CHECK
cat > ${script.replace(/ts$/u, "cases.json")} <<'CASES'
${JSON.stringify([["low", 4, true], ["enough", 30, false]].map(([name, free, fire]) => ({ name, args: { model: "Trail 5", below: 20 }, tools: [{ tool: "app_watch_app", input: { app: "depot", call: "look_up_stock", input: { model: "Trail 5" } }, output: { answer: { free } } }], expect: { fire } })))}
CASES`;

/** Follows the script, in the place of a model. */
export const depotModel = () => new MockLanguageModelV3({
  provider: "stand-in", modelId: "depot",
  doGenerate: async ({ prompt }) => {
    const { content, finishReason } = stepFor(prompt as never);
    return { content, finishReason, usage, warnings: [] };
  },
  doStream: async ({ prompt }) => {
    const { content, finishReason } = stepFor(prompt as never);
    return { stream: new ReadableStream({ start(controller) {
      controller.enqueue({ type: "stream-start", warnings: [] });
      for (const part of content) {
        if (part.type === "tool-call") { controller.enqueue(part); continue; }
        controller.enqueue({ type: "text-start", id: "text" });
        controller.enqueue({ type: "text-delta", id: "text", delta: part.text });
        controller.enqueue({ type: "text-end", id: "text" });
      }
      controller.enqueue({ type: "finish", finishReason, usage });
      controller.close();
    } }) };
  },
});
const usage = { inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0, reasoning: 0 } };

function stepFor(prompt: { role: string; content: string | { type: string; text?: string; output?: { value: unknown } }[] }[]) {
  const asked = prompt.findLastIndex(({ role }) => role === "user"), { content: said } = prompt[asked]!;
  const text = typeof said === "string" ? said : said.map(({ text = "" }) => text).join(" ");
  const answers = prompt.slice(asked + 1).filter(({ role }) => role === "tool");
  const result = (answers.at(-1)?.content as { output?: { value: unknown } }[] | undefined)?.at(-1)?.output?.value;
  const found = script.flatMap(([pattern, reply]) => { const match = pattern.exec(text); return match ? [reply({ match, step: answers.length, result })] : []; })[0] ?? "I only know Depot.";
  return typeof found === "string" ? { content: [{ type: "text" as const, text: found }], finishReason: { unified: "stop" as const, raw: "stop" } }
    : { content: found.map(({ tool, input }) => ({ type: "tool-call" as const, toolCallId: randomUUID(), toolName: tool, input: JSON.stringify(input) })), finishReason: { unified: "tool-calls" as const, raw: "tool-calls" } };
}

const description = `openapi: 3.0.3
info: { title: Depot, version: "2" }
servers: [{ url: /v2 }]
components:
  securitySchemes: { person: { type: http, scheme: bearer } }
  schemas:
    Reservation:
      type: object
      required: [model, count]
      properties:
        id: { type: string, readOnly: true }
        model: { type: string, description: Such as Trail 5 }
        count: { type: integer }
        customer: { type: string }
paths:
  /stock:
    get:
      operationId: lookUpStock
      summary: Look up stock.
      parameters:
        - { in: query, name: model, schema: { type: string } }
        - { in: query, name: sites, explode: false, schema: { type: array, items: { type: string } } }
  /orders:
    get: { operationId: findOrders, summary: Find orders, parameters: [{ in: query, name: from, required: true, schema: { type: string } }] }
  /me:
    get: { summary: Who am I }
  /reservations:
    post: { summary: Reserve bikes, requestBody: { required: true, content: { application/json: { schema: { $ref: "#/components/schemas/Reservation" } } } } }
  /reservations/{id}:
    delete: { summary: Cancel a reservation, parameters: [{ in: path, name: id, required: true, schema: { type: string } }] }
`;
