import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mcpProbe, pathAllowed, pathProblem, runListen, type ListenSocket } from "./listen.js";

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async importOriginal => ({ ...await importOriginal<typeof import("node:os")>(), homedir: () => home.path }));

const cell = "https://cell.fixture.invalid";
const agents = "https://agents.fixture.invalid";
const loginKey = "ldbm_synthetic_saved_terminal";
const id = `lst_${"a".repeat(26)}`;
const address = `${agents}/listen/${id}`;
const entry = (more: object = {}) => ({ id, address, agent: "assistant", branch: "dev", paths: ["/api/mcp", "/api/tools"],
  online: false, yours: true, attachedAt: "2026-12-28T00:00:00.000Z", ...more });
let output: string[];
let request: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(async () => {
  home.path = await mkdtemp(join(tmpdir(), "littledb-listen-"));
  const config = join(home.path, ".config", "littledb");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.json"), JSON.stringify({ url: cell, agentsUrl: agents, key: loginKey, project: { slug: "fixture" } }), { mode: 0o600 });
  output = [];
  request = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", request);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(home.path, { recursive: true, force: true });
});

/** LittleDB's side of the WebSocket. */
function fakeSocket() {
  const listeners = new Map<string, ((event: { data?: unknown; code?: number; reason?: string }) => void)[]>();
  const sent: (Record<string, unknown> | Uint8Array | string)[] = [];
  const socket: ListenSocket & { url?: string; headers?: Record<string, string> } = {
    binaryType: "blob", readyState: 1,
    send: data => { sent.push(typeof data === "string" ? (data === "ping" ? data : JSON.parse(data)) : data); },
    close: (code = 1000, reason = "") => emit("close", { code, reason }),
    addEventListener: (type, listener) => { listeners.set(type, [...listeners.get(type) ?? [], listener]); },
  };
  const emit = (type: string, event: { data?: unknown; code?: number; reason?: string } = {}) => listeners.get(type)?.forEach(listener => listener(event));
  const frame = (value: Record<string, unknown>) => emit("message", { data: JSON.stringify(value) });
  const bytes = (call: string, text: string) => {
    const body = new TextEncoder().encode(text);
    const data = new Uint8Array(36 + body.byteLength);
    data.set(new TextEncoder().encode(call));
    data.set(body, 36);
    emit("message", { data: data.buffer });
  };
  const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5)); };
  return { socket, sent, emit, frame, bytes, until };
}

test("makes the address with the saved sign-in and prints only it with --print-address", async () => {
  request.mockResolvedValueOnce(Response.json({ listener: entry() }));
  await runListen(["--agent", "assistant", "--branch", "dev", "--path", "/api/mcp", "--path", "/api/tools", "--print-address"], line => output.push(line));
  expect(output).toEqual([address]);
  expect(request).toHaveBeenCalledWith(`${agents}/v1/listen`, {
    method: "POST", headers: { authorization: `Bearer ${loginKey}`, "x-littledb-project": "fixture", "content-type": "application/json" },
    body: JSON.stringify({ agent: "assistant", branch: "dev", paths: ["/api/mcp", "/api/tools"] }), redirect: "error",
  });
});

test("refuses what would reach more than the developer named", async () => {
  const run = (args: string[]) => runListen(["--agent", "assistant", "--branch", "dev", ...args], () => {});
  await expect(run([])).rejects.toThrow("Name the app's routes");
  await expect(run(["--path", "/api/../admin"])).rejects.toThrow("dot segments");
  await expect(run(["--path", "/api/mcp", "--forward", "http://192.168.1.4:3000"])).rejects.toThrow("an address on this computer");
  await expect(run(["--path", "/api/mcp", "--forward", "http://localhost:3000/base"])).rejects.toThrow("with no path");
  expect(request).not.toHaveBeenCalled();
  expect(pathProblem("/api/mcp")).toBeUndefined();
  expect(pathAllowed(["/api/mcp"], "/api/mcp/sse")).toBe(true);
  expect(pathAllowed(["/api/mcp"], "/api/mcpx")).toBe(false);
});

test("answers LittleDB's calls from the app on this computer, its key checks, and stops when another listen takes over", async () => {
  request.mockResolvedValueOnce(Response.json({ listener: entry() }));
  const link = fakeSocket();
  const app = vi.fn<typeof fetch>(async (_input, init) => new Response(`got ${init?.body ? Buffer.from(init.body as Uint8Array).toString() : ""}`, {
    status: 201, headers: { "content-type": "text/plain", "content-encoding": "gzip", "x-app": "1" },
  }));
  const done = runListen(["--agent", "assistant", "--branch", "dev", "--path", "/api/mcp", "--path", "/api/tools", "--forward", "http://127.0.0.1:3000"],
    line => output.push(line), { socket: (url, headers) => Object.assign(link.socket, { url, headers }), fetchApp: app });
  await link.until(() => link.socket.url !== undefined);
  expect(link.socket.url).toBe(`wss://agents.fixture.invalid/v1/listen/${id}/connect`);
  expect(link.socket.headers).toEqual({ authorization: `Bearer ${loginKey}`, "x-littledb-project": "fixture" });
  link.emit("open");
  expect(link.socket.binaryType).toBe("arraybuffer");

  link.frame({ t: "auth?", id: "nonce" });
  expect(link.sent).toContainEqual({ t: "auth", id: "nonce", key: loginKey });

  const call = "c".repeat(36);
  link.frame({ t: "req", id: call, method: "POST", path: "/api/mcp?session=1", headers: [["content-type", "text/plain"], ["host", "agents.fixture.invalid"]], body: true });
  link.bytes(call, "question");
  link.frame({ t: "end", id: call });
  await link.until(() => link.sent.some(frame => !(frame instanceof Uint8Array) && typeof frame === "object" && frame.t === "end"));
  const [url, init] = app.mock.calls[0]!;
  expect(url).toBe("http://127.0.0.1:3000/api/mcp?session=1");
  expect(new Headers(init!.headers).get("host")).toBeNull();
  expect(init!.redirect).toBe("manual");
  const res = link.sent.find(frame => typeof frame === "object" && !(frame instanceof Uint8Array) && frame.t === "res") as Record<string, unknown>;
  expect(res).toMatchObject({ id: call, status: 201 });
  expect(Object.fromEntries(res.headers as [string, string][])).toEqual({ "content-type": "text/plain", "x-app": "1" });
  const body = link.sent.find(frame => frame instanceof Uint8Array) as Uint8Array;
  expect(new TextDecoder().decode(body.subarray(0, 36))).toBe(call);
  expect(new TextDecoder().decode(body.subarray(36))).toBe("got question");
  expect(output).toContain("POST /api/mcp 201 (" + output.find(line => line.startsWith("POST /api/mcp 201"))!.split("(")[1]);

  link.frame({ t: "req", id: "d".repeat(36), method: "GET", path: "/admin", headers: [], body: false });
  expect(link.sent).toContainEqual({ t: "err", id: "d".repeat(36), code: "path_refused" });
  expect(app).toHaveBeenCalledTimes(1);

  link.emit("close", { code: 4000, reason: "Another littledb listen took over this address." });
  await done;
  expect(output.at(-1)).toBe("Another littledb listen took over this address. This one stops.");
});

test("leaves out of the log only the two questions an MCP client expects a no to", async () => {
  request.mockResolvedValueOnce(Response.json({ listener: entry() }));
  const link = fakeSocket();
  const app = vi.fn<typeof fetch>(async (_input, init) => {
    if (init?.method === "GET") return new Response(null, { status: 405 });
    const text = Buffer.from(init!.body as Uint8Array).toString();
    return new Response("{}", { status: text.includes("server/discover") || text.includes("broken") ? 400 : 200 });
  });
  const done = runListen(["--agent", "assistant", "--branch", "dev", "--path", "/api/mcp"], line => output.push(line),
    { socket: (url, headers) => Object.assign(link.socket, { url, headers }), fetchApp: app });
  await link.until(() => link.socket.url !== undefined);
  link.emit("open");
  const ask = (call: string, method: string, headers: [string, string][], body?: string) => {
    link.frame({ t: "req", id: call, method, path: "/api/mcp", headers, body: body !== undefined });
    if (body !== undefined) { link.bytes(call, body); link.frame({ t: "end", id: call }); }
  };
  const before = output.length;
  ask("1".repeat(36), "POST", [["content-type", "application/json"]], JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover", params: {} }));
  ask("2".repeat(36), "GET", [["accept", "text/event-stream"]]);
  ask("3".repeat(36), "POST", [["content-type", "application/json"]], JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }));
  ask("4".repeat(36), "POST", [["content-type", "application/json"]], JSON.stringify({ jsonrpc: "2.0", id: 3, method: "broken" }));
  ask("5".repeat(36), "GET", [["accept", "application/json"]]);
  await link.until(() => link.sent.filter(frame => typeof frame === "object" && !(frame instanceof Uint8Array) && frame.t === "end").length === 5);
  // Calls answer in any order.
  expect(output.slice(before).map(line => line.replace(/ \(\d+ ms\)$/, "")).sort()).toEqual(["GET /api/mcp 405", "POST /api/mcp 200", "POST /api/mcp 400"]);
  link.emit("close", { code: 4001, reason: "Ended." });
  await done;

  expect(mcpProbe({ method: "POST", headers: [] }, new TextEncoder().encode("not json"), 400)).toBe(false);
  expect(mcpProbe({ method: "POST", headers: [] }, new TextEncoder().encode(JSON.stringify([{ method: "server/discover" }])), 400)).toBe(false);
  expect(mcpProbe({ method: "POST", headers: [] }, new TextEncoder().encode(JSON.stringify({ method: "server/discover" })), 500)).toBe(false);
  expect(mcpProbe({ method: "GET", headers: [["Accept", "text/event-stream"]] }, undefined, 404)).toBe(false);
});

test("connects again after a drop, and says why when LittleDB refuses", async () => {
  request.mockResolvedValueOnce(Response.json({ listener: entry() }));
  const sockets: ReturnType<typeof fakeSocket>[] = [];
  const waits: number[] = [];
  const done = runListen(["--agent", "assistant", "--branch", "dev", "--path", "/api/mcp"], line => output.push(line), {
    socket: () => { const link = fakeSocket(); sockets.push(link); return link.socket; },
    wait: async ms => { waits.push(ms); },
    fetchApp: vi.fn(),
  });
  const first = await (async () => { for (let i = 0; i < 200 && sockets.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 5)); return sockets[0]!; })();
  first.emit("open");
  first.emit("close", { code: 1006 });
  for (let i = 0; i < 200 && sockets.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  expect(output).toContain("Lost the connection to LittleDB. Connecting again…");
  // The second never opens: the address's own request says why.
  request.mockResolvedValueOnce(Response.json({ error: "littledb listen needs a terminal sign-in with deploy access to the project. Run littledb login." }, { status: 403 }));
  sockets[1]!.emit("close", { code: 1006 });
  await expect(done).rejects.toThrow("LittleDB refused to listen (HTTP 403): littledb listen needs a terminal sign-in");
  expect(waits).toEqual([1000]);
});

test("connects again when a ping gets no pong, since a network that went away closes nothing", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    request.mockResolvedValueOnce(Response.json({ listener: entry() }));
    const sockets: ReturnType<typeof fakeSocket>[] = [];
    const controller = new AbortController();
    const done = runListen(["--agent", "assistant", "--branch", "dev", "--path", "/api/mcp"], line => output.push(line), {
      socket: () => { const link = fakeSocket(); sockets.push(link); return link.socket; },
      wait: async () => {}, fetchApp: vi.fn(), signal: controller.signal,
    });
    for (let i = 0; i < 200 && sockets.length < 1; i++) await new Promise(resolve => setTimeout(resolve, 5));
    const first = sockets[0]!;
    first.emit("open");
    vi.advanceTimersByTime(30_000);
    expect(first.sent.filter(frame => frame === "ping")).toHaveLength(1);
    first.emit("message", { data: "pong" });
    vi.advanceTimersByTime(30_000);
    expect(first.sent.filter(frame => frame === "ping")).toHaveLength(2);
    expect(sockets).toHaveLength(1);
    vi.advanceTimersByTime(30_000);
    for (let i = 0; i < 200 && sockets.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
    expect(sockets).toHaveLength(2);
    expect(output).toContain("Lost the connection to LittleDB. Connecting again…");
    sockets[1]!.emit("open");
    controller.abort();
    await done;
  } finally {
    vi.useRealTimers();
  }
});

test("refuses paths that some servers read as a step up", () => {
  for (const path of ["/api/mcp/..;/admin", "/api/mcp/.;/x", "/api/mcp/%252e%252e/admin", "/api/mcp/%2e%2e/admin"]) {
    expect(pathAllowed(["/api/mcp"], path)).toBe(false);
    expect(pathProblem(path)).toBeDefined();
  }
  expect(pathAllowed(["/api/mcp"], "/api/mcp/..data")).toBe(true);
});

test("ends the caller's own address, and lists the project's", async () => {
  request.mockResolvedValueOnce(Response.json({ listeners: [entry({ yours: false, branch: "main" }), entry()] }));
  request.mockResolvedValueOnce(Response.json({ ok: true }));
  await runListen(["--agent", "assistant", "--branch", "dev", "--end"], line => output.push(line));
  expect(request.mock.calls[1]![0]).toBe(`${agents}/v1/listen/${id}`);
  expect(request.mock.calls[1]![1]).toMatchObject({ method: "DELETE" });
  expect(output).toEqual([`Ended ${address}.`]);
  output.length = 0;
  request.mockResolvedValueOnce(Response.json({ listeners: [entry({ online: true })] }));
  await runListen(["list"], line => output.push(line));
  expect(output).toEqual([["assistant", "dev", "listening", "yours", "/api/mcp,/api/tools", address].join("\t")]);
});
