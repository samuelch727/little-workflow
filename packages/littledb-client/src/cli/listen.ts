import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { z } from "zod";
import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError, safeMessage, savedGatewayKeyConnection, type ServiceConfig } from "./auth.js";
import { configuredFetch } from "./service-api.js";

export const listenUsage = [
  "listen --agent <name> --path <route> [--path <route> ...] [--branch <b>] [--forward <http://localhost:3000>] [--print-address] [--project <slug>]",
  "listen --agent <name> --end [--branch <b>] [--project <slug>]",
  "listen list [--project <slug>]",
];
const usage = `Usage:\n${listenUsage.map(line => `  littledb ${line}`).join("\n")}

LittleDB's calls to your app (MCP, the agent's own fetch, params refresh, turn callbacks) come to
this computer while it listens, with no tunnel. Deploy the agent with the address that
--print-address gives, such as APP_URL. Only the routes you name with --path can be called.`;

const ID = /^lst_[a-z2-7]{26}$/;
const listener = z.object({
  id: z.string().regex(ID), address: z.string().url(), agent: z.string(), branch: z.string(),
  paths: z.array(z.string()), online: z.boolean(), yours: z.boolean(), attachedAt: z.string(),
});
const attached = z.object({ listener });
const listed = z.object({ listeners: z.array(listener) });
type Listener = z.infer<typeof listener>;

/** The WebSocket the CLI holds. Node's own, or a stand-in in tests. */
export type ListenSocket = {
  binaryType: string;
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: { data?: unknown; code?: number; reason?: string }) => void): void;
};
export type ListenDependencies = {
  socket?: (url: string, headers: Record<string, string>) => ListenSocket;
  fetchApp?: typeof fetch;
  /** Waits between reconnects. */
  wait?: (ms: number) => Promise<void>;
  signal?: AbortSignal;
};

const CALL_ID_BYTES = 36;
const CHUNK_BYTES = 256 * 1024;
const PING_MS = 30_000;
const DROPPED_REQUEST = new Set(["host", "connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "accept-encoding"]);
const DROPPED_RESPONSE = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "content-length", "content-encoding"]);

export async function runListen(argv: string[], out: (line: string) => void, dependencies: ListenDependencies = {}): Promise<void> {
  if (argv.includes("--help")) return out(usage);
  if (argv[0] === "list") return listAddresses(argv.slice(1), out);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: false, tokens: true, options: {
      agent: { type: "string" }, branch: { type: "string" }, forward: { type: "string" }, path: { type: "string", multiple: true },
      project: { type: "string" }, "print-address": { type: "boolean" }, end: { type: "boolean" },
    } });
  } catch { throw new CliError(usage); }
  const { values } = parsed;
  const agent = values.agent;
  if (!agent || !NAME_PATTERN.test(agent)) throw new CliError(`Name the agent with --agent.\n${usage}`);
  const branch = values.branch ?? gitBranch() ?? "main";
  if (!NAME_PATTERN.test(branch)) throw new CliError("--branch must name a branch.");
  const connection = await savedGatewayKeyConnection(values.project);

  if (values.end) {
    const mine = (await addresses(connection)).find(entry => entry.yours && entry.agent === agent && entry.branch === branch);
    if (!mine) return out(`You have no listen address for ${agent} (branch ${branch}).`);
    const response = await configuredFetch(connection, "DELETE", `/listen/${mine.id}`, undefined, {}, "error");
    if (!response.ok) throw new CliError(await problem(response, "Could not end the listen address"));
    return out(`Ended ${mine.address}.`);
  }

  const paths = values.path ?? [];
  if (paths.length === 0) throw new CliError("Name the app's routes that LittleDB may call, such as --path /api/mcp. Nothing else of the app can be reached.");
  for (const path of paths) {
    const reason = pathProblem(path);
    if (reason) throw new CliError(`--path ${safeMessage(JSON.stringify(path))}: ${reason}`);
  }
  const forward = values["print-address"] ? undefined : loopbackOrigin(values.forward ?? "http://localhost:3000");
  const response = await configuredFetch(connection, "POST", "/listen", JSON.stringify({ agent, branch, paths }),
    { "content-type": "application/json" }, "error");
  if (!response.ok) throw new CliError(await problem(response, "Could not make the listen address"));
  const result = attached.safeParse(await response.json().catch(() => null));
  if (!result.success) throw new CliError("LittleDB returned an invalid listen address.");
  const address = result.data.listener;
  if (forward === undefined) return out(address.address);

  out(`LittleDB can now call your app on this computer at\n  ${address.address}\nfor ${agent} (branch ${branch}), only on ${address.paths.join(", ")}.`);
  out(`Calls go to ${forward}. Deploy with that address as the app's URL. Stop with Ctrl+C.`);
  await hold(connection, address, forward, out, dependencies);
}

async function listAddresses(argv: string[], out: (line: string) => void): Promise<void> {
  let values;
  try { ({ values } = parseArgs({ args: argv, allowPositionals: false, options: { project: { type: "string" } } })); }
  catch { throw new CliError(usage); }
  const found = await addresses(await savedGatewayKeyConnection(values.project));
  if (found.length === 0) return out("No listen addresses.");
  for (const entry of found) {
    out([entry.agent, entry.branch, entry.online ? "listening" : "off", entry.yours ? "yours" : "someone else's", entry.paths.join(","), entry.address].join("\t"));
  }
}

async function addresses(connection: ServiceConfig): Promise<Listener[]> {
  const response = await configuredFetch(connection, "GET", "/listen", undefined, {}, "error");
  if (!response.ok) throw new CliError(await problem(response, "Could not list listen addresses"));
  const result = listed.safeParse(await response.json().catch(() => null));
  if (!result.success) throw new CliError("LittleDB returned an invalid list of listen addresses.");
  return result.data.listeners;
}

/** Holds the connection, and connects again with growing waits until it is stopped, taken over or ended. */
async function hold(connection: ServiceConfig, address: Listener, forward: string, out: (line: string) => void, dependencies: ListenDependencies): Promise<void> {
  const open = dependencies.socket ?? ((url, headers) => new WebSocket(url, { headers } as never) as unknown as ListenSocket);
  const wait = dependencies.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const url = `${connection.url.replace(/^http/, "ws")}/v1/listen/${address.id}/connect`;
  const headers = { authorization: `Bearer ${connection.key}`, ...(connection.project ? { "x-littledb-project": connection.project } : {}) };
  let delay = 1_000;
  let said = false;
  for (;;) {
    if (dependencies.signal?.aborted) return;
    let opened = false;
    const ended = await session(open(url, headers), connection.key, address.paths, forward, out, dependencies, () => {
      opened = true;
      delay = 1_000;
      if (said) out("Listening again.");
      said = false;
    });
    if (ended === "stopped") return;
    if (ended === "taken") return out("Another littledb listen took over this address. This one stops.");
    if (ended === "ended") return out("The listen address was ended. Run littledb listen again for a new one.");
    if (ended === "signed-out") throw new CliError("This sign-in can no longer listen here. Run littledb login, then start again.");
    if (!opened) {
      // A WebSocket that LittleDB refused says nothing of why. The address's own request does.
      const response = await configuredFetch(connection, "POST", "/listen", JSON.stringify({ agent: address.agent, branch: address.branch, paths: address.paths }),
        { "content-type": "application/json" }, "error").catch(() => undefined);
      if (response && response.status >= 400 && response.status < 500) throw new CliError(await problem(response, "LittleDB refused to listen"));
      void response?.body?.cancel().catch(() => {});
    }
    if (!said) out("Lost the connection to LittleDB. Connecting again…");
    said = true;
    await wait(delay);
    delay = Math.min(delay * 2, 30_000);
  }
}

type Ended = "stopped" | "taken" | "ended" | "signed-out" | "dropped";
type Call = { controller: AbortController; method: string; path: string; headers: [string, string][]; chunks: Uint8Array[]; started: number };

/** One connection: answers LittleDB's frames until it closes. */
function session(socket: ListenSocket, key: string, paths: readonly string[], forward: string, out: (line: string) => void,
  dependencies: ListenDependencies, opened: () => void): Promise<Ended> {
  const fetchApp = dependencies.fetchApp ?? fetch;
  const calls = new Map<string, Call>();
  socket.binaryType = "arraybuffer";
  return new Promise<Ended>(done => {
    let ping: ReturnType<typeof setInterval> | undefined;
    let ended = false;
    let pong = () => {};
    const stop = () => socket.close(1000, "Stopped.");
    dependencies.signal?.addEventListener("abort", stop, { once: true });
    const finish = (how: Ended) => {
      if (ended) return;
      ended = true;
      if (ping) clearInterval(ping);
      dependencies.signal?.removeEventListener("abort", stop);
      for (const call of calls.values()) call.controller.abort();
      calls.clear();
      done(how);
    };
    const send = (frame: Record<string, unknown>) => { try { socket.send(JSON.stringify(frame)); } catch { /* closing */ } };
    const sendBytes = (id: string, bytes: Uint8Array) => {
      const prefix = new TextEncoder().encode(id);
      for (let start = 0; start < bytes.byteLength; start += CHUNK_BYTES) {
        const part = bytes.subarray(start, start + CHUNK_BYTES);
        const frame = new Uint8Array(CALL_ID_BYTES + part.byteLength);
        frame.set(prefix);
        frame.set(part, CALL_ID_BYTES);
        try { socket.send(frame); } catch { return; }
      }
    };
    const start = async (id: string, call: Call) => {
      const pathname = call.path.split("?")[0]!;
      const body = call.chunks.length === 0 ? undefined : Buffer.concat(call.chunks);
      let status = 0;
      try {
        const headers = new Headers();
        for (const [name, value] of call.headers) if (!DROPPED_REQUEST.has(name.toLowerCase())) headers.append(name, value);
        const response = await fetchApp(`${forward}${call.path}`, { method: call.method, headers, redirect: "manual", signal: call.controller.signal,
          ...(body === undefined || call.method === "GET" || call.method === "HEAD" ? {} : { body }) });
        status = response.status;
        send({ t: "res", id, status, headers: [...response.headers].filter(([name]) => !DROPPED_RESPONSE.has(name)) });
        if (response.body) for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
          if (!calls.has(id)) break;
          sendBytes(id, chunk);
        }
        send({ t: "end", id });
      } catch {
        if (calls.has(id)) send({ t: "err", id, code: "app_unreachable" });
        if (status === 0 && calls.has(id)) out(`${call.method} ${pathname}: your app did not answer at ${forward}.`);
      } finally {
        if (calls.delete(id) && status && !mcpProbe(call, body, status)) out(`${call.method} ${pathname} ${status} (${Date.now() - call.started} ms)`);
      }
    };
    socket.addEventListener("open", () => {
      opened();
      // A network that went away closes nothing: no pong since the last ping means connect again.
      let answered = true;
      pong = () => { answered = true; };
      ping = setInterval(() => {
        if (!answered) {
          try { socket.close(4002, "No pong from LittleDB."); } catch { /* closing */ }
          return finish("dropped");
        }
        answered = false;
        try { socket.send("ping"); } catch { /* closing */ }
      }, PING_MS);
    });
    socket.addEventListener("message", event => {
      const { data } = event;
      if (data instanceof ArrayBuffer) {
        const bytes = new Uint8Array(data);
        calls.get(new TextDecoder().decode(bytes.subarray(0, CALL_ID_BYTES)))?.chunks.push(bytes.slice(CALL_ID_BYTES));
        return;
      }
      if (data === "pong") return pong();
      if (typeof data !== "string") return;
      let frame: Record<string, unknown>;
      try { frame = JSON.parse(data) as Record<string, unknown>; } catch { return; }
      const id = typeof frame.id === "string" ? frame.id : undefined;
      if (frame.t === "auth?" && id) return send({ t: "auth", id, key });
      if (frame.t === "req" && id && typeof frame.method === "string" && typeof frame.path === "string") {
        // LittleDB checked the path. It is checked here too, since this computer is yours.
        if (!pathAllowed(paths, frame.path.split("?")[0]!)) return send({ t: "err", id, code: "path_refused" });
        const headers = Array.isArray(frame.headers) ? frame.headers.filter((pair): pair is [string, string] =>
          Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string") : [];
        const call: Call = { controller: new AbortController(), method: frame.method, path: frame.path, headers, chunks: [], started: Date.now() };
        calls.set(id, call);
        if (frame.body !== true) void start(id, call);
        return;
      }
      if (frame.t === "end" && id) {
        const call = calls.get(id);
        if (call) void start(id, call);
        return;
      }
      if (frame.t === "cancel" && id) {
        calls.get(id)?.controller.abort();
        calls.delete(id);
      }
    });
    socket.addEventListener("close", event => {
      const code = event.code ?? 1006;
      finish(dependencies.signal?.aborted ? "stopped" : code === 4000 ? "taken" : code === 4001 ? "ended" : code === 4003 ? "signed-out" : "dropped");
    });
    socket.addEventListener("error", () => { /* a close follows */ });
  });
}

/** Only this computer: calls never go on to another machine. */
/**
 * The two questions an MCP client asks that a server built with today's MCP SDK answers "no", which the client expects:
 * a GET for a stream of server messages (405: no such stream), and `server/discover` for a protocol newer than the
 * server's (400: it speaks an older one, so the client starts with `initialize`). They are not printed, so the log shows
 * what the app really answered. Any other 400 or 405 is printed.
 */
export function mcpProbe(call: Pick<Call, "method" | "headers">, body: Uint8Array | undefined, status: number): boolean {
  if (call.method === "GET" && status === 405) {
    return call.headers.some(([name, value]) => name.toLowerCase() === "accept" && value.toLowerCase().includes("text/event-stream"));
  }
  if (call.method !== "POST" || status !== 400 || body === undefined || body.byteLength > 64 * 1024) return false;
  try {
    const message = JSON.parse(new TextDecoder().decode(body)) as unknown;
    return typeof message === "object" && message !== null && !Array.isArray(message)
      && (message as { method?: unknown }).method === "server/discover";
  } catch {
    return false;
  }
}

function loopbackOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new CliError("--forward is an address on this computer, such as http://localhost:3000."); }
  const host = url.hostname.toLowerCase();
  const loopback = host === "localhost" || host === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(host);
  if (!loopback || (url.protocol !== "http:" && url.protocol !== "https:") || url.pathname !== "/" || url.search || url.username || url.password) {
    throw new CliError("--forward is an address on this computer, such as http://localhost:3000, with no path.");
  }
  return url.origin;
}

function gitBranch(): string | undefined {
  try {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
    return branch && branch !== "HEAD" ? branch : undefined;
  } catch { return undefined; }
}

/** The same rules as LittleDB's (service/listen.ts there). */
export function pathProblem(path: string): string | undefined {
  if (!path.startsWith("/") || path.length > 512) return "A path starts with / and names a route of the app, such as /api/mcp.";
  if (/[?#\\\s\p{Cc}]/u.test(path) || /%(?:2e|2f|5c|25)/i.test(path) || /\/\/|\/\.\.?(?:[/;]|$)/.test(path)) {
    return "A path has no query, no dot segments, no doubled or encoded slashes, no %25 and no spaces.";
  }
}

export function pathAllowed(paths: readonly string[], path: string): boolean {
  if (/[\\\p{Cc}]/u.test(path) || /%(?:2e|2f|5c|25)/i.test(path) || /\/\/|\/\.\.?(?:[/;]|$)/.test(path)) return false;
  return paths.some(allowed => path === allowed || path.startsWith(allowed.endsWith("/") ? allowed : `${allowed}/`));
}

async function problem(response: Response, what: string): Promise<string> {
  const body = await response.json().catch(() => null) as { error?: unknown } | null;
  const said = typeof body?.error === "string" ? `: ${safeMessage(body.error)}` : "";
  const hint = response.status === 401 || response.status === 403 ? " littledb listen needs your own sign-in: run littledb login." : "";
  return `${what} (HTTP ${response.status})${said}${hint}`;
}
