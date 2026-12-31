import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const manage = "ldbm_synthetic_management_key", providerKey = "synthetic-provider-key";
const row = (name: string, provider: string, level = "project") => ({
  id: `mc_${name}_${level}`, name, provider, level, status: "connected", overridden: false, baseUrl: "https://provider.fixture.invalid",
  models: { listed: ["google/gemini-3.8-flash"], enabled: ["google/gemini-3.8-flash"], truncated: false },
});
let home: string, origin: string, server: Server;
let calls: { method: string; url: string; project?: string | undefined; key?: string | undefined; body?: unknown }[];
let answers: Record<string, [status: number, body?: unknown]>;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "littledb-model-connections-"));
  calls = [];
  answers = { "GET ": [200, { connections: [row("vertex", "vertex"), row("fireworks", "fireworks", "org")], secretsReady: true }] };
  server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ method: req.method!, url: req.url!, project: req.headers["x-littledb-project"] as string | undefined, key: req.headers.authorization, ...(body ? { body: JSON.parse(body) } : {}) });
    const [status, answer] = answers[`${req.method} ${req.url!.replace(/^.*\/model-connections/, "")}`] ?? [500];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(answer === undefined ? undefined : JSON.stringify(answer));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  await rm(home, { recursive: true, force: true });
});

function run(args: string[], input = "", env: NodeJS.ProcessEnv = { LITTLEDB_MANAGEMENT_KEY: manage, LITTLEDB_PROJECT: "shop" }) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(process.execPath, [cli, "model-connections", ...args], { env: { HOME: home, LITTLEDB_URL: origin, ...env }, timeout: 5_000 }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      if (typeof code !== "number") return reject(error);
      resolve({ code, stdout, stderr });
    });
    child.stdin!.end(input);
  });
}
const sent = (method: string, url: string, body?: unknown) =>
  ({ method, url, project: url.startsWith("/v1/") ? "shop" : undefined, key: `Bearer ${manage}`, ...(body === undefined ? {} : { body }) });

test("adds Vertex AI with a service account's file and a location, and any other provider with a piped key", async () => {
  const file = join(home, "key.json"), account = JSON.stringify({ type: "service_account", project_id: "fictional-shop" }, null, 2);
  await writeFile(file, account + "\n");
  answers["POST "] = [201, { connection: row("vertex", "vertex"), test: { ok: true, models: 19 } }];
  expect(await run(["add", "vertex", "--key-file", file, "--location", "us"])).toEqual({ code: 0, stderr: "", stdout:
    "Added vertex. The key works and reaches 19 models.\nChoose its models: littledb model-connections models vertex <model> ...\n" });
  answers["POST "] = [201, { connection: row("fireworks", "fireworks", "org"), test: { ok: true } }];
  const org = await run(["add", "fireworks", "--org", "--skip-test"], providerKey + "\n");
  expect(org).toMatchObject({ code: 0, stderr: "" });
  expect(org.stdout).toContain("Added fireworks. Not tested yet.");
  expect(org.stdout).toContain("model-connections models fireworks <model> ... --org");
  expect(calls).toEqual([
    sent("POST", "/v1/model-connections", { provider: "vertex", level: "project", apiKey: account, location: "us" }),
    sent("POST", "/api/org/model-connections", { provider: "fireworks", level: "org", apiKey: providerKey, skipTest: true }),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("chooses models, replaces a key, tests and removes a provider by its name", async () => {
  const connection = row("vertex", "vertex"), at = "/v1/model-connections", id = `/${connection.id}`;
  answers[`PUT ${id}/models`] = [200, { connection }];
  answers[`PATCH ${id}`] = [200, { connection, test: { ok: true, models: 1 } }];
  answers[`POST ${id}/test`] = [200, { ok: false, error: "Google refused this key." }];
  answers[`DELETE ${id}`] = [204];
  const chosen = await run(["models", "vertex", "google/gemini-3.8-flash"]);
  expect(chosen.stdout).toContain("vertex offers:\n  vertex/google/gemini-3.8-flash\n");
  expect(chosen.stdout).toContain("models add vertex/google/gemini-3.8-flash --own-key");
  expect((await run(["key", "vertex", "--location", "eu"], providerKey)).stdout).toBe("Changed vertex. The key works and reaches 1 model.\n");
  expect(await run(["test", "vertex"])).toEqual({ code: 1, stderr: "", stdout: "The test failed: Google refused this key.\n" });
  expect((await run(["remove", "vertex"])).stdout).toBe("Removed vertex.\n");
  expect(calls.filter(call => call.method !== "GET")).toEqual([
    sent("PUT", `${at}${id}/models`, { models: ["google/gemini-3.8-flash"] }), sent("PATCH", at + id, { apiKey: providerKey, location: "eu" }),
    sent("POST", `${at}${id}/test`), sent("DELETE", at + id),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("says why a provider was refused, whose it is, and who may change it", async () => {
  answers["POST "] = [400, { error: { code: "bad_request", message: `Google Cloud has no Vertex AI in "moon". ${providerKey}` } }];
  const place = await run(["add", "vertex", "--location", "moon"], providerKey);
  expect(place).toMatchObject({ code: 1, stdout: "" });
  expect(place.stderr).toContain('Google Cloud has no Vertex AI in "moon".');
  expect(place.stderr).not.toContain(providerKey);
  expect((await run(["remove", "fireworks"])).stderr).toContain("fireworks belongs to the whole organization. Add --org");
  expect((await run(["test", "groq"])).stderr).toContain("No provider is called groq here.");
  // A plain `littledb login` can read the list. Saving a provider stays with a management key and the browser.
  const config = join(home, ".config", "littledb");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.json"), JSON.stringify({ url: origin, key: "ldbm_synthetic_saved_login", project: { slug: "shop", name: "Shop" } }), { mode: 0o600 });
  answers["POST "] = [403, { error: { code: "forbidden", message: "This needs the project:admin permission." } }];
  const login = await run(["add", "fireworks"], providerKey, {});
  expect(login.code).toBe(1);
  expect(login.stderr).toContain("Use a management key with manage scope in LITTLEDB_MANAGEMENT_KEY, or open Settings, Model providers in the browser.");
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("refuses incomplete or contradictory commands before any request", async () => {
  for (const args of [
    ["add"], ["add", "vertex", "extra"], ["add", "vertex", "--org", "--project", "other"], ["add", "vertex", "--region", "moon"],
    ["models", "vertex"], ["models", "vertex", "a", "--none"], ["test", "vertex", "--location", "us"], ["key", "vertex", "--key-file", join(home, "missing.json")],
    ["add", "fireworks"],
  ]) expect((await run(args)).code, args.join(" ")).toBe(1);
  expect(calls.filter(call => call.method !== "GET")).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the group's help names every command", async () => {
  const { stdout } = await run(["--help"]);
  for (const action of ["list", "presets", "add", "key", "test", "models", "remove"]) expect(stdout).toContain(`littledb model-connections ${action} `);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
