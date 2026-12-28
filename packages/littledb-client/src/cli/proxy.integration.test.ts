import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "vitest";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { execFileSync, spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";

// Every credential in this file is synthetic. Child environments are allowlisted.
const username = "synthetic-proxy-user";
const password = "synthetic:p@ss/word";
const wrongPassword = "synthetic:wr@ng/password";
const key = `ldbm_${"synthetic".repeat(4)}`;
const packageDir = fileURLToPath(new URL("../../", import.meta.url));
const cli = join(packageDir, "dist/cli.js");
const bootstrap = pathToFileURL(join(packageDir, "dist/cli/proxy.js")).href;
// Allow the installed Node matrix to run the compiled CLI with one stable test driver.
const cliNode = process.env.LITTLEDB_CLI_TEST_NODE ?? process.execPath;
const cliProcessTimeoutMs = 15_000;
// Give each subprocess its full watchdog budget plus time for the local fixture and assertions.
const singleRunTestTimeoutMs = cliProcessTimeoutMs + 5_000;
const twoRunTestTimeoutMs = 2 * cliProcessTimeoutMs + 5_000;
let homeDir: string;
let origin: string;
let proxyUrl: string;
let service: Server;
let proxy: Server;
let accepted: number;
let refused: number;
let paths: string[];
let bodies: unknown[];
let rejectPoll = false;
let rejectChat = false;
let responseError = "";
const sockets = new Set<Socket>();
const track = (socket: Socket) => {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
};
const listen = async (server: Server) => {
  server.on("connection", track);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
};

beforeAll(() => {
  console.info(`Compiled proxy CLI runtime: ${execFileSync(cliNode, ["--version"], { encoding: "utf8", env: {} }).trim()}`);
}, 30_000);
beforeEach(async () => {
  homeDir = await mkdtemp(join(tmpdir(), "littledb-proxy-test-"));
  accepted = refused = 0;
  paths = [];
  bodies = [];
  rejectPoll = rejectChat = false;
  responseError = "";
  // Browser approval is a local fake too; never open a real browser from a test.
  await mkdir(join(homeDir, "bin"));
  for (const command of ["open", "xdg-open"])
    await writeFile(join(homeDir, "bin", command), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  service = createServer(async (req, res) => {
    paths.push(req.url!);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const binary = req.headers["content-type"] === "application/octet-stream";
    bodies.push(binary ? bytes : bytes.length ? JSON.parse(bytes.toString()) : undefined);
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/agents/support/deployments/source") {
      return void res.end(JSON.stringify(req.method === "GET" ? { source: [] } : {
        sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length,
      }));
    }
    if (req.url === "/api/cli/config") return void res.end(JSON.stringify({ agentsUrl: origin }));
    if (req.url === "/api/cli/logins") return void res.end(JSON.stringify({ code: "TEST-CODE", verifyUrl: `${origin}/approve`, interval: 0 }));
    if (req.url === "/api/cli/logins/poll") {
      if (rejectPoll) return void req.socket.destroy();
      return void res.end(JSON.stringify({ status: "approved", key, agentsUrl: origin,
        organization: { slug: "test-org", name: "Test organization" },
        project: { slug: "test-project", name: "Test project" } }));
    }
    if (req.url === "/api/org/key?project=test-project") return void res.end(JSON.stringify({
      organization: { slug: "test-org", name: "Test organization" },
      project: { slug: "test-project", name: "Test project" }, key: { scopes: ["read", "deploy"] },
    }));
    if (req.url === "/v1/agents" && responseError) {
      res.statusCode = 500;
      return void res.end(JSON.stringify({ error: responseError }));
    }
    if (req.url === "/") return void res.end(JSON.stringify({ agent: "support", branch: "dev", version: { number: 1 } }));
    if (req.url === "/chat") {
      if (rejectChat) return void req.socket.destroy();
      res.setHeader("content-type", "text/event-stream");
      const send = (event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      send({ type: "text-start", id: "text" });
      send({ type: "text-delta", id: "text", delta: "Hello " });
      // Multiple writes across turns of the event loop exercise the SSE reader.
      setTimeout(() => {
        send({ type: "text-delta", id: "text", delta: "through proxy" });
        send({ type: "text-end", id: "text" });
        res.end("data: [DONE]\n\n");
      }, 10);
      return;
    }
    if (req.url === "/v1/agents/support/deployments") return void res.end(JSON.stringify({
      deployment: { number: 1 }, branch: { url: `${origin}/dev`, production: false },
      productionUrl: `${origin}/production`, agent: { productionBranch: "main" }, reporting: { ok: true },
    }));
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "Unknown local fixture path" }));
  });
  origin = await listen(service);
  proxy = createServer((_req, res) => { res.writeHead(405); res.end(); });
  proxy.on("connect", (req, downstream, head) => {
    if (req.headers["proxy-authorization"] !== `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`) {
      refused++;
      downstream.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=local-test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      return;
    }
    // The fixture cannot tunnel to external services, even if a caller regresses.
    if (req.url !== new URL(origin).host) {
      downstream.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    accepted++;
    const upstream = connect(Number(new URL(origin).port), "127.0.0.1", () => {
      downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
    track(upstream);
    upstream.on("error", () => downstream.destroy());
    downstream.on("error", () => upstream.destroy());
    downstream.on("close", () => upstream.destroy());
    upstream.on("close", () => downstream.destroy());
  });
  proxyUrl = await listen(proxy);
});
afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all([service, proxy].map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await rm(homeDir, { recursive: true, force: true });
});
afterAll(() => { for (const socket of sockets) socket.destroy(); });

function proxyAddress(pass = password) {
  return proxyUrl.replace("://", `://${encodeURIComponent(username)}:${encodeURIComponent(pass)}@`);
}
function cleanEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: `${join(homeDir, "bin")}:${process.env.PATH ?? ""}`,
    HOME: homeDir, USERPROFILE: homeDir, TMPDIR: tmpdir(),
    HTTP_PROXY: proxyAddress(), HTTPS_PROXY: proxyAddress(), NO_PROXY: "",
    ...extra,
  };
}
async function run(args: string[], extra: NodeJS.ProcessEnv = {}, input = "", entry = cli, execArgs: string[] = []) {
  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(cliNode, [...execArgs, entry, ...args], { env: cleanEnv(extra), stdio: "pipe" });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Local compiled CLI did not finish in ${cliProcessTimeoutMs / 1_000} seconds`));
    }, cliProcessTimeoutMs);
    child.stdout.on("data", (data) => { stdout += String(data); });
    child.stderr.on("data", (data) => { stderr += String(data); });
    child.once("error", reject);
    child.once("close", (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    child.stdin.end(input);
  });
  // Run for successes and failures; neither encoding nor Basic auth may leak.
  for (const secret of [username, password, wrongPassword, encodeURIComponent(password), encodeURIComponent(wrongPassword), key,
    encodeURIComponent(password).toLowerCase(), encodeURIComponent(wrongPassword).toLowerCase(),
    Buffer.from(`${username}:${password}`).toString("base64"), Buffer.from(`${username}:${wrongPassword}`).toString("base64")]) {
    expect(result.stdout).not.toContain(secret);
    expect(result.stderr).not.toContain(secret);
  }
  return result;
}
const loginArgs = () => ["login", "--url", origin, "--project", "test-project"];

test("compiled login, approval polling and saved credentials use the authenticated proxy", async () => {
  const result = await run(loginArgs());
  expect(result).toMatchObject({ code: 0, signal: null, stderr: "" });
  expect(result.stdout).toContain("Signed in to Test organization / Test project");
  expect(accepted).toBeGreaterThan(0);
  expect(refused).toBe(0);
  expect(paths).toEqual(["/api/cli/config", "/api/cli/logins", "/api/cli/logins/poll"]);
  expect(JSON.parse(await readFile(join(homeDir, ".config/littledb/config.json"), "utf8")).key).toBe(key);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test.each(["NO_PROXY", "no_proxy"])("%s explicitly bypasses a proxy with wrong credentials", async (name) => {
  const result = await run([...loginArgs(), "--key", key], {
    HTTP_PROXY: proxyAddress(wrongPassword), HTTPS_PROXY: proxyAddress(wrongPassword),
    [name]: "127.0.0.1",
  });
  expect(result.code).toBe(0);
  expect(accepted).toBe(0);
  expect(refused).toBe(0);
  expect(paths).toHaveLength(2);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test.each(["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"])("%s alone triggers startup and proxy authentication", async (name) => {
  // An HTTPS-only proxy setting triggers startup; HTTP fetch still follows HTTP_PROXY.
  const http = name.toLowerCase() === "http_proxy";
  const result = await run([...loginArgs(), "--key", key], {
    HTTP_PROXY: undefined, HTTPS_PROXY: undefined,
    [name]: proxyAddress(),
  });
  expect(result.code).toBe(0);
  expect(accepted > 0).toBe(http);
  expect(paths).toHaveLength(2);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test.each([false, true])("wrong password exits one with safe causes and proxy hint (verbose=%s)", async (verbose) => {
  const result = await run([...loginArgs(), ...(verbose ? ["--verbose"] : [])], {
    HTTP_PROXY: proxyAddress(wrongPassword), HTTPS_PROXY: proxyAddress(wrongPassword),
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Request was cancelled");
  expect(result.stderr).toContain("Check the proxy user/password");
  expect(result.stderr).toContain("percent-encode reserved @ : /");
  expect(result.stderr.trim().split("\n")).toHaveLength(2);
  expect(refused).toBeGreaterThan(0);
  expect(paths).toEqual([]);
  if (verbose) expect(result.stderr).toContain("error.cause.cause");
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test("explicitly disabled proxy environment stays disabled", async () => {
  const result = await run([...loginArgs(), "--key", key], { NODE_USE_ENV_PROXY: "0", HTTP_PROXY: proxyAddress(wrongPassword) });
  expect(result.code).toBe(0);
  expect(accepted + refused).toBe(0);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test("piped multiline chat consumes streamed replies through re-execution", async () => {
  const result = await run(["chat", origin], {}, "first\nsecond\n");
  expect(result).toMatchObject({ code: 0, signal: null, stderr: "" });
  expect(result.stdout.match(/Hello through proxy/g)).toHaveLength(2);
  expect(paths).toEqual(["/", "/chat", "/chat"]);
  expect(bodies.slice(1).map((body: any) => body.message.parts[0].text)).toEqual(["first", "second"]);
  expect(accepted).toBeGreaterThan(0);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test("polling connection failures retain their safe underlying cause", async () => {
  rejectPoll = true;
  const result = await run([...loginArgs(), "--verbose"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Sign-in interrupted");
  expect(result.stderr).toContain("fetch failed");
  expect(result.stderr).toContain("error.cause.cause");
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test("chat POST failures retain their underlying cause and exit one", async () => {
  rejectChat = true;
  const result = await run(["chat", origin, "--verbose"], {}, "hello\n");
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(`Request to ${origin} failed`);
  expect(result.stderr).toContain("fetch failed");
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test("re-execution preserves child exit codes, signals and Node exec arguments", async () => {
  const fixture = join(homeDir, "bootstrap.mjs");
  await writeFile(fixture, `import { withEnvironmentProxy } from ${JSON.stringify(bootstrap)};\nawait withEnvironmentProxy(async () => {\nif (process.argv[2] === 'signal') process.kill(process.pid, 'SIGTERM');\nelse process.exitCode = process.execArgv.includes('--no-warnings') ? 7 : 9;\n});\n`);
  expect(await run([], {}, "", fixture, ["--no-warnings"])).toMatchObject({ code: 7, signal: null });
  expect(await run(["signal"], {}, "", fixture)).toMatchObject({ code: null, signal: "SIGTERM" });
}, twoRunTestTimeoutMs);
test("compiled deploy uploads its bundle and source through the authenticated proxy", async () => {
  expect((await run([...loginArgs(), "--key", key])).code).toBe(0);
  const folder = join(homeDir, "support");
  await mkdir(folder);
  execFileSync("git", ["init", "-q"], { cwd: folder, stdio: "ignore" });
  await symlink(join(packageDir, "node_modules"), join(homeDir, "node_modules"), "dir");
  await writeFile(join(folder, "agent.ts"), 'import { createHarness, virtualHost } from "@little-stack/harness";\nexport default createHarness({ host: virtualHost(), system: "Synthetic local fixture", runtime: { bash: false } });\n');
  const result = await run(["deploy", folder, "--branch", "dev", "--verbose"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("Deployed support v1");
  expect(paths).toContain("/v1/agents/support/deployments");
  const body = bodies[paths.indexOf("/v1/agents/support/deployments")] as { bundle: string; branch: string; manifest: { source: { path: string }[] } };
  expect(body.bundle).toContain("Synthetic local fixture");
  expect(body.branch).toBe("dev");
  expect(body.manifest.source).toMatchObject([{ path: "agent.ts" }]);
  const sourceRoute = "/v1/agents/support/deployments/source";
  expect(paths.filter((path) => path === sourceRoute)).toHaveLength(2);
  expect((bodies[paths.lastIndexOf(sourceRoute)] as Buffer).toString()).toContain("Synthetic local fixture");
  expect(accepted).toBeGreaterThan(1);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test("compiled deploy ships a bounded, native-free workflow folder bundle", async () => {
  expect((await run([...loginArgs(), "--key", key])).code).toBe(0);
  const folder = join(homeDir, "support");
  await cp(join(packageDir, "test/fixtures/workflow-agent"), folder, { recursive: true });
  await symlink(join(packageDir, "node_modules"), join(homeDir, "node_modules"), "dir");
  execFileSync("git", ["init", "-q"], { cwd: folder, stdio: "ignore" });

  const result = await run(["deploy", folder, "--branch", "dev", "--verbose"]);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("Deployed support v1");
  expect(result.stdout).not.toContain("Could not inspect available resolution metadata");
  expect(result.stdout).not.toContain("Could not load the folder");
  const body = bodies[paths.indexOf("/v1/agents/support/deployments")] as {
    bundle: string;
    manifest: { workflows: string[]; source: { path: string }[] };
  };
  expect(body.manifest.workflows).toEqual(["echo"]);
  expect(body.manifest.source.map(({ path }) => path)).toContain("workflows/echo.ts");
  expect(body.bundle).toContain("fixture.echo@1");
  expect(body.bundle).not.toMatch(/(?:\.node["']|better-sqlite3|@mongodb-js\/zstd|node-liblzma)/u);
  // LittleDB's runtime provides Workflow and Bash, so the bundle holds only the folder's own code.
  // With copies of them it was about 2.5 MiB, too large for LittleDB to build again.
  expect(body.bundle).toMatch(/from ?"\.\/lib-workflow\.js"/u);
  expect(Buffer.byteLength(body.bundle)).toBeLessThan(64 * 1024);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test.each(["bad host:8", "127.0.0.1:999999"])("invalid proxy addresses are rejected before Node can print URL credentials", async (host) => {
  const invalid = `http://${username}:${encodeURIComponent(password)}@${host}`;
  const result = await run(loginArgs(), { HTTP_PROXY: invalid, HTTPS_PROXY: invalid });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Use a valid http or https proxy URL");
  expect(result.stderr.trim().split("\n")).toHaveLength(1);
  expect(paths).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test.each([false, true])("compiled error output strips raw and encoded URL credentials (encoded=%s)", async (encoded) => {
  const raw = `http://${username}:${password}@${new URL(proxyUrl).host}`;
  responseError = `${encoded ? encodeURIComponent(proxyAddress()) : raw} ${key}`;
  const result = await run(["agents", "--url", origin, "--project", "test-project", "--key", key, "--verbose"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain(encoded ? "***%40" : "***@");
  expect(result.stderr).toContain("[redacted]");
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
test("automatic startup retains unrelated process warnings", async () => {
  const fixture = join(homeDir, "warning.mjs");
  await writeFile(fixture, `import { withEnvironmentProxy } from ${JSON.stringify(bootstrap)};\nawait withEnvironmentProxy(async () => { process.emitWarning('Synthetic retained warning', { code: 'LOCAL_TEST_WARNING' }); });\n`);
  const result = await run([], {}, "", fixture);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("LOCAL_TEST_WARNING");
}, singleRunTestTimeoutMs);
