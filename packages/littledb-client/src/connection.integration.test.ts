import { afterAll, beforeAll, expect, test } from "vitest";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Local services and invented credentials only. Never inherit provider/service/proxy settings.
const password = "p@ss word";
const username = "synthetic-proxy-user";
const apiKey = "synthetic-api-key";
const hostname = "littledb.corp-test.example";
const packageDir = fileURLToPath(new URL("../", import.meta.url));
const runtime = process.env.LITTLEDB_CONNECTION_TEST_NODE ?? process.execPath;
let directory: string, origin: string, proxyOrigin: string, ca: string, script: string;
let service: HttpsServer, proxy: Server;
let proxyStatus = 200;
let streamDelay = 15;
let accepted = 0;
let requests: { method: string; path: string; body: string }[] = [];
const sockets = new Set<Socket>();
function track(socket: Socket) { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); }
async function listen(server: Server | HttpsServer) {
  server.on("connection", track);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return (server.address() as { port: number }).port;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "littledb-connection-"));
  ca = join(directory, "ca.crt");
  // Ephemeral CA and server key are confined to this directory, removed after the suite.
  const openssl = (args: string[]) => execFileSync("openssl", args, { cwd: directory, stdio: "pipe" });
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "2", "-subj", "/CN=Synthetic Test CA"]);
  openssl(["req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", `/CN=${hostname}`]);
  await writeFile(join(directory, "extensions.cnf"), `subjectAltName=DNS:${hostname}\nbasicConstraints=CA:FALSE\n`);
  openssl(["x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.crt", "-days", "2", "-extfile", "extensions.cnf"]);
  service = createHttpsServer({ key: await readFile(join(directory, "server.key")), cert: await readFile(join(directory, "server.crt")) }, async (req, res) => {
    // Count a request when its headers arrive: a client that gives up while the body is read was still sent it.
    const request = { method: req.method!, path: req.url!, body: "" };
    requests.push(request);
    for await (const chunk of req) request.body += chunk;
    res.setHeader("content-type", "application/json");
    if (req.headers.authorization !== `Bearer ${apiKey}`) { res.writeHead(401); res.end('{"error":{"code":"unauthorized","message":"Bad key"}}'); return; }
    // Deliberately stream the resolve proof, so the transport must consume the complete body.
    if (req.url === "/v1/resolve/batch") {
      res.write('{"items":');
      setTimeout(() => res.end("[]}"), streamDelay);
    } else res.end("{}");
  });
  const targetPort = await listen(service);
  origin = `https://${hostname}:${targetPort}`;
  proxy = createServer((_req, res) => { res.writeHead(405); res.end(); });
  proxy.on("connect", (req, downstream, head) => {
    if (proxyStatus !== 200 || req.headers["proxy-authorization"] !== `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`) {
      downstream.end(`HTTP/1.1 ${proxyStatus === 200 ? 407 : proxyStatus} Proxy Refused\r\nProxy-Authenticate: Basic realm=synthetic\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    accepted++;
    const upstream = connect(targetPort, "127.0.0.1", () => {
      downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(downstream); downstream.pipe(upstream);
    });
    track(upstream);
    upstream.on("error", () => downstream.destroy());
    downstream.on("error", () => upstream.destroy());
    downstream.on("close", () => upstream.destroy());
  });
  proxyOrigin = `http://127.0.0.1:${await listen(proxy)}`;
  script = join(directory, "client.mjs");
  const entry = pathToFileURL(join(packageDir, "dist/index.js")).href;
  await writeFile(script, `
import { createLittleDB } from ${JSON.stringify(entry)};
const mode = process.env.TEST_MODE;
const controller = new AbortController();
// Warm up native fetch/TLS separately from the 500 ms body deadline.
if (mode) await (await fetch(${JSON.stringify(origin + "/warmup")}, { headers: { authorization: ${JSON.stringify(`Bearer ${apiKey}`)} } })).text();
const db = createLittleDB({ url: ${JSON.stringify(origin)}, apiKey: ${JSON.stringify(apiKey)}, timeoutMs: 1500,
  ...(mode === "abort" ? { fetch: async (input, init) => {
    const response = await fetch(input, init);
    // Cancel only once the batch headers arrived, proving this is a response-body abort.
    if (String(input).endsWith("/resolve/batch")) setTimeout(() => controller.abort(), 0);
    return response;
  } } : {}),
});
try {
  const result = await db.check({ timeoutMs: mode === "timeout" ? 500 : 1500, signal: controller.signal });
  db.ingest({ traces: [{ id: "synthetic-trace", startTime: "2026-11-01T00:00:00Z" }] });
  await db.flush();
  console.log(JSON.stringify({ result, stats: db.stats() }));
} catch (error) {
  console.log(JSON.stringify({ problem: error.problem, code: error.code, status: error.status, message: error.message, hint: error.hint }));
}
await db.shutdown();
`);
  console.info(`Connection runtime: ${execFileSync(runtime, ["--version"], { encoding: "utf8", env: {} }).trim()}`);
}, 30_000);
afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all([service, proxy].filter(Boolean).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  if (directory) await rm(directory, { recursive: true, force: true });
});

function run(overrides: Record<string, string> = {}) {
  const proxyUrl = proxyOrigin.replace("://", `://${username}:${encodeURIComponent(password)}@`);
  return new Promise<{ result: Record<string, unknown>; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(runtime, [script], {
      env: { HTTPS_PROXY: proxyUrl, NO_PROXY: "", NODE_USE_ENV_PROXY: "1", NODE_EXTRA_CA_CERTS: ca, ...overrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("Local proxy child exceeded 8s")); }, 8000);
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      clearTimeout(timer);
      try {
        expect(code, stderr).toBe(0);
        for (const secret of [password, encodeURIComponent(password), username, apiKey]) expect(stdout + stderr).not.toContain(secret);
        resolve({ result: JSON.parse(stdout.trim()) as Record<string, unknown>, stdout, stderr });
      } catch (error) { reject(error); }
    });
  });
}

test("A: unused environment proxy is actionable", async () => {
  const { result } = await run({ NODE_USE_ENV_PROXY: "0" });
  expect(result).toMatchObject({ problem: "proxy_unused", status: 0, code: "network" });
  expect(result.hint).toContain("NODE_USE_ENV_PROXY=1");
});
test("B: untrusted private CA is TLS, not unused-proxy", async () => {
  const { result } = await run({ NODE_EXTRA_CA_CERTS: "" });
  expect(result).toMatchObject({ problem: "tls", code: "network" });
  expect(result.hint).toContain("NODE_EXTRA_CA_CERTS");
});
test("C: wrong proxy credentials are identified without leakage", async () => {
  const { result } = await run({ HTTPS_PROXY: proxyOrigin.replace("://", `://${username}:synthetic-wrong@`) });
  expect(result).toMatchObject({ problem: "proxy_auth" });
  expect(result.message).toContain("407");
});
test("D: a closed proxy port is identified", async () => {
  const probe = createServer();
  const port = await listen(probe);
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const { result } = await run({ HTTPS_PROXY: `http://127.0.0.1:${port}` });
  expect(result).toMatchObject({ problem: "proxy_unreachable" });
  expect(result.hint).toContain(`127.0.0.1:${port}`);
});
test("E: encoded Basic credentials and NODE_EXTRA_CA_CERTS send through HTTPS; check has no project payload", async () => {
  requests = [];
  const { result } = await run();
  expect(result).toMatchObject({ result: { ok: true }, stats: { sent: 1, dropped: 0 } });
  expect(requests.slice(0, 2)).toEqual([
    { method: "POST", path: "/v1/ingest", body: "{}" },
    { method: "POST", path: "/v1/resolve/batch", body: '{"items":[]}' },
  ]);
  expect(requests.map((r) => r.path)).not.toContain("/v1/resolve");
});
test("F: system-CA preserves the platform trust-store boundary", async () => {
  const { result } = await run({ NODE_EXTRA_CA_CERTS: "", NODE_OPTIONS: "--use-system-ca", SSL_CERT_FILE: ca });
  // macOS/Windows system CAs use the native certificate store, not SSL_CERT_FILE.
  // Keep the original F result visible; do not install the ephemeral CA into that store.
  if (process.platform === "darwin" || process.platform === "win32")
    expect(result).toMatchObject({ problem: "tls", code: "network" });
  else expect(result).toMatchObject({ result: { ok: true }, stats: { sent: 1, dropped: 0 } });
});
test("F-file: explicit OpenSSL CA file works without changing trust stores", async () => {
  const { result } = await run({ NODE_EXTRA_CA_CERTS: "", NODE_OPTIONS: "--use-openssl-ca", SSL_CERT_FILE: ca });
  expect(result).toMatchObject({ result: { ok: true }, stats: { sent: 1, dropped: 0 } });
});
test("G: explicit NO_PROXY bypass goes direct and is not reported unused", async () => {
  const before = accepted;
  const { result } = await run({ NO_PROXY: hostname });
  expect(result).toMatchObject({ problem: "unreachable" });
  expect(result.hint).toContain("NO_PROXY bypass");
  expect(accepted).toBe(before);
});
test("other CONNECT statuses remain distinct from authentication", async () => {
  proxyStatus = 403;
  try { expect((await run()).result).toMatchObject({ problem: "proxy_refused" }); }
  finally { proxyStatus = 200; }
});
test.each(["timeout", "abort"])("real response-body %s rejects without retrying or adding data", async (mode) => {
  // The body ends well after the deadline, which leaves a busy machine time to send and count the request.
  streamDelay = 2_000;
  requests = [];
  try {
    const { result } = await run({ TEST_MODE: mode });
    expect(result).toMatchObject({ code: mode === "timeout" ? "timeout" : "network", status: 0 });
    if (mode === "timeout") expect(result.message).toContain("after 500 ms");
    expect(requests.filter((r) => r.path === "/v1/ingest")).toHaveLength(1);
    expect(requests.filter((r) => r.path === "/v1/resolve/batch")).toHaveLength(1);
    expect(requests.some((r) => r.body.includes("synthetic-trace"))).toBe(false);
  } finally { streamDelay = 15; }
});
