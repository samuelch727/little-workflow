import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { setupCommand } from "./setup-command.js";
import { planSetupProject } from "./setup-plan.js";
import { applySetupPlan } from "./setup-transaction.js";

test("interactive Create uses the shared device approval flow for a matching project", async () => {
  const home = await mkdtemp(join(tmpdir(), "create-agent-login-"));
  const url = "http://127.0.0.1:12010";
  const requests: string[] = [];
  let pollSecretHash: string;
  let preview = "";
  let display = "";
  const agent = Buffer.from("export default {}");
  const sha256 = createHash("sha256").update(agent).digest("hex");
  vi.stubEnv("HOME", home);
  vi.stubGlobal("fetch", async (input: string, options?: RequestInit) => {
    const request = new URL(input);
    expect(request.origin).toBe(url);
    const path = request.pathname;
    requests.push(path);
    if (path === "/api/cli/config") return Response.json({ agentsUrl: url });
    if (path === "/api/cli/logins") {
      const body = JSON.parse(String(options?.body));
      expect(body.project).toBe("fixture");
      pollSecretHash = body.pollSecretHash;
      return Response.json({ code: "TEST-CODE", verifyUrl: url + "/cli/fixture", interval: 0 });
    }
    if (path === "/api/cli/logins/poll") {
      const body = JSON.parse(String(options?.body));
      expect(body.code).toBe("TEST-CODE");
      expect(createHash("sha256").update(body.pollSecret).digest("hex")).toBe(pollSecretHash);
      return Response.json({ status: "approved", key: "ldbm_synthetic", agentsUrl: url,
        organization: { slug: "test", name: "Test" }, project: { slug: "fixture", name: "Fixture" } });
    }
    expect(new Headers(options?.headers).get("x-littledb-project")).toBe("fixture");
    expect(new Headers(options?.headers).get("authorization")).toBe("Bearer ldbm_synthetic");
    if (path === "/v1/agents/example") return Response.json({ agent: { builtIn: "standard", production: { id: "dep_fixture" } } });
    if (path === "/v1/agents/example/pull") return Response.json({
      deployment: "dep_fixture", managed: true, source: [{ path: "agent.ts", bytes: agent.length, sha256 }],
      content: { version: "ver_fixture", instructions: "Synthetic instructions.", knowledge: [] },
    });
    expect(path).toBe(`/v1/agents/example/deployments/dep_fixture/source/${sha256}`);
    return new Response(agent);
  });
  try {
    const target = join(home, "example");
    expect(await setupCommand([target, "--agent", "example", "--project", "fixture", "--littledb-url", url, "--plan"], {
      isTTY: true, stdout: (text) => { preview += text; }, stderr: (text) => { display += text; },
    })).toBe(0);
    expect(display).toContain(`Open ${url}/cli/fixture\nCode: TEST-CODE`);
    expect(JSON.parse(preview).files).toContainEqual({ path: "agents/example/agent.ts", action: "create" });
    expect(requests.slice(0, 3)).toEqual(["/api/cli/config", "/api/cli/logins", "/api/cli/logins/poll"]);
    expect(await readdir(home)).toEqual([".config"]);
    expect(JSON.parse(await readFile(join(home, ".config/littledb/config.json"), "utf8")).project.slug).toBe("fixture");
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  }
});

test("an unsuccessful apply restores the project after writing pulled binary knowledge", async () => {
  const root = await mkdtemp(join(tmpdir(), "create-agent-rollback-"));
  try {
    const name = "fixture";
    const original = Buffer.from([0, 255, 4, 128]);
    const plan = await planSetupProject(root, {}, { name, load: async () => new Map([
      ["agent.ts", Buffer.from("export default {}")],
      ["instructions.md", Buffer.from("Synthetic instructions.")],
      ["knowledge/original.bin", original],
    ]) });
    await expect(applySetupPlan(plan, { complete: async () => {
      expect(await readFile(join(root, "agents", name, "knowledge/original.bin"))).toEqual(original);
      throw new Error("synthetic verification failure");
    } })).rejects.toThrow("synthetic verification failure");
    expect(await readdir(root)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
