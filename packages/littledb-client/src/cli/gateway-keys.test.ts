import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";
import { safeMessage } from "../network-diagnostics.js";

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async importOriginal => ({ ...await importOriginal<typeof import("node:os")>(), homedir: () => home.path }));

const cell = "https://cell.fixture.invalid";
const agents = "https://agents.fixture.invalid";
const loginKey = "ldbm_synthetic_saved_terminal";
const gatewayKey = `ldbgk_${"a".repeat(32)}`;
const id = `gkey_${"a".repeat(16)}`;
const metadata = { id, createdAt: "2026-12-22T00:00:00.000Z", label: "App" };
let output: string[];
let request: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(async () => {
  home.path = await mkdtemp(join(tmpdir(), "littledb-gateway-keys-"));
  const config = join(home.path, ".config", "littledb");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.json"), JSON.stringify({ url: cell, agentsUrl: agents,
    key: loginKey, project: { slug: "fixture" } }), { mode: 0o600 });
  vi.stubEnv("LITTLEDB_AGENTS_URL", "https://ignored-agent.fixture.invalid");
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_ignored_environment_fixture");
  output = [];
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output.push(String(chunk)); return true; });
  request = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", request);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(home.path, { recursive: true, force: true });
});

test("uses the saved sign-in and project, prints the key once, and lists only metadata", async () => {
  request.mockResolvedValueOnce(Response.json({ ...metadata, key: gatewayKey }, { status: 201 }));
  await main(["gateway-keys", "create", "--label", "App"]);
  expect(output.join("").split(gatewayKey)).toHaveLength(2);
  expect(output.join("")).toContain(`${agents}/v1/gateway`);
  expect(request).toHaveBeenNthCalledWith(1, `${agents}/v1/gateway-keys`, {
    method: "POST", headers: { authorization: `Bearer ${loginKey}`, "x-littledb-project": "fixture", "content-type": "application/json" },
    body: JSON.stringify({ label: "App" }), redirect: "error",
  });
  output.length = 0;
  request.mockResolvedValueOnce(Response.json({ keys: [{ ...metadata, key: gatewayKey, extra: "internal" }] }));
  await main(["gateway-keys", "list", "--project", "other"]);
  expect(request).toHaveBeenNthCalledWith(2, `${agents}/v1/gateway-keys`, {
    method: "GET", headers: { authorization: `Bearer ${loginKey}`, "x-littledb-project": "other" }, redirect: "error",
  });
  expect(output.join("")).toBe(`${id}\t${metadata.createdAt}\t"App"\n`);
  request.mockResolvedValueOnce(Response.json({ ok: true }));
  await main(["gateway-keys", "revoke", id]);
  expect(request).toHaveBeenNthCalledWith(3, `${agents}/v1/gateway-keys/${id}`, {
    method: "DELETE", headers: { authorization: `Bearer ${loginKey}`, "x-littledb-project": "fixture" }, redirect: "error",
  });
});

test("rejects overrides and malformed arguments without requests and suppresses credential text in errors", async () => {
  for (const args of [["list", "--key", gatewayKey], ["create", "--label"], ["revoke", "../other"],
    ["list", "--project", "one", "--project", "two"], ["create", "--label", ""]]) {
    await expect(main(["gateway-keys", ...args])).rejects.toThrow("Usage");
  }
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(Response.json({ error: gatewayKey }, { status: 403 }));
  await expect(main(["gateway-keys", "list"])).rejects.toThrow(/HTTP 403.*deploy access/);
  request.mockResolvedValueOnce(Response.json({ ...metadata, key: gatewayKey, createdAt: "invalid" }, { status: 201 }));
  await expect(main(["gateway-keys", "create", "--label", "App"])).rejects.toThrow("Could not confirm gateway key creation");
  expect(output).toEqual([]);
  expect(safeMessage(`Key ${gatewayKey}`)).toBe("Key [redacted]");
});
