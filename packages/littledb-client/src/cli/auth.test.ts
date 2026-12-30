import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createServer, type Server } from "node:http";
import {
  mkdtemp,
  readdir,
  readFile,
  stat,
  rm,
  mkdir,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAdministration } from "./administration.js";
import { openEnvFile } from "./project-keys.js";
import {
  login,
  config,
  logout,
  whoami,
  safeMessage,
  boundControlKey,
  agentPullConnection,
  savedLogin,
} from "./auth.js";
let home: string, server: Server, url: string;
let poll: Record<string, unknown>[];
let seen: any[];
let agentsUrl: string | null;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "onb-login-"));
  vi.stubEnv("HOME", home);
  for (const k of [
    "LITTLEDB_URL",
    "LITTLEDB_MANAGEMENT_KEY",
    "LITTLEDB_AGENTS_URL",
    "LITTLEDB_AGENTS_KEY",
    "LITTLEDB_PROJECT",
    "LITTLEDB_API_KEY",
    "npm_command",
  ])
    vi.stubEnv(k, "");
  poll = [];
  seen = [];
  agentsUrl = "http://127.0.0.1:9000";
  server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ url: req.url, body: body ? JSON.parse(body) : null });
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/api/org/key?"))
      return void res.end(
        JSON.stringify({
          organization: { slug: "org", name: "Organization" },
          project: { slug: "project", name: "Project" },
          key: { scopes: ["read", "deploy"] },
        }),
      );
    if (req.url === "/api/org/key")
      return void res.end(
        JSON.stringify({
          organization: { slug: "org", name: "Organization" },
          key: { scopes: ["read", "deploy"] },
        }),
      );
    if (req.url === "/v1/org/projects")
      return void res.end(
        JSON.stringify({ project: { id: "prj_first", createdAt: "2026-12-24T00:00:00.000Z", ...JSON.parse(body) } }),
      );
    if (req.url === "/api/cli/config")
      return void res.end(JSON.stringify({ agentsUrl, signIn: true }));
    if (req.url === "/api/cli/logins")
      return void res.end(
        JSON.stringify({
          code: "ABCD-EFGH",
          verifyUrl: url + "/cli/ABCDEFGH",
          expiresAt: 0,
          interval: 0,
        }),
      );
    if (req.url === "/api/cli/logins/poll") {
      const data = poll.shift() ?? { status: "pending" };
      res.statusCode = Number(data.http ?? 200);
      if (data.http === 429) res.setHeader("Retry-After", "3");
      return void res.end(JSON.stringify(data));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});
const approved = {
  status: "approved",
  key: "ldbm_fake_for_test",
  organization: { slug: "org", name: "Organization" },
  project: { slug: "project", name: "Project" },
  agentsUrl: "http://127.0.0.1:9000",
};
const opts = {
  sleep: async (_ms: number) => {},
  openBrowser: (_url: string) => {},
  device: "work\n\u0085\u202estation",
};
test("browser login saves mode 0600 and never prints the delivered key", async () => {
  poll = [approved];
  const lines: string[] = [];
  await login({ url, project: "project" }, (line) => lines.push(line), opts);
  expect(
    (await stat(join(home, ".config/littledb/config.json"))).mode & 0o777,
  ).toBe(0o600);
  await whoami((line) => lines.push(line));
  expect(lines.join("\n")).not.toContain(approved.key);
  expect(lines.join("\n")).toContain("Organization / Project");
});

test("a template's guide asks for the project and the app's key in one sign-in, and saves the key in its env file", async () => {
  const appKey = "ldb_fake_key_of_the_app_for_test", file = join(home, ".env.local");
  const flags = { url, guide: "pebble", project: "my-assistant", name: "Pebble Bikes assistant", app: "http://127.0.0.1:3000", "save-to": file };
  await writeFile(file, "OTHER=1\n");
  poll = [{ status: "pending" }, { ...approved, appKey }];
  const lines: string[] = [];
  await login(flags, (line) => lines.push(line), { ...opts, openEnvFile });
  expect(seen.find((request) => request.url === "/api/cli/logins").body).toMatchObject({
    project: "my-assistant", guide: { name: "pebble", app: "http://127.0.0.1:3000", projectName: "Pebble Bikes assistant" },
  });
  expect(await readFile(file, "utf8")).toBe(`OTHER=1\nLITTLEDB_URL=${url}\nLITTLEDB_API_KEY=${appKey}\n`);
  expect(lines.join("\n")).not.toContain(appKey);
  expect(await readdir(home)).toEqual([".config", ".env.local"]);
  // A file that has a key already is found before anybody is asked to approve another one.
  seen = [];
  await expect(login(flags, () => {}, { ...opts, openEnvFile })).rejects.toThrow("already has a LITTLEDB_API_KEY");
  expect(seen.map((request) => request.url)).toEqual(["/api/cli/config"]);
  for (const missing of ["project", "name", "app", "save-to"])
    await expect(login({ ...flags, [missing]: "" }, () => {}, opts)).rejects.toThrow("--guide needs");
  await expect(login({ url, app: "http://127.0.0.1:3000" }, () => {}, opts)).rejects.toThrow("with --guide");
});
test("login strips rejected controls from the device and hashes the poll secret", async () => {
  poll = [approved];
  await login({ url }, () => {}, opts);
  const started = seen.find(
    (request) => request.url === "/api/cli/logins",
  ).body;
  expect(started.device).toBe("workstation");
  expect(started.pollSecretHash).toMatch(/^[a-f0-9]{64}$/);
});

test("login obeys Retry-After rather than ending on the terminal clock", async () => {
  poll = [{ http: 429 }, { status: "pending" }, approved];
  const sleep = vi.fn(async () => {});
  await login({ url }, () => {}, { ...opts, sleep });
  expect(sleep).toHaveBeenCalledWith(3000);
});

test("409 repeats quietly until its message changes and polling continues", async () => {
  poll = [
    { http: 409, error: { message: "Key limit reached" } },
    { http: 409, error: { message: "Key limit reached" } },
    { http: 409, error: { message: "Choose a key to revoke" } },
    approved,
  ];
  const lines: string[] = [];
  await login({ url }, (line) => lines.push(line), opts);
  expect(lines.filter((line) => line === "Key limit reached")).toHaveLength(1);
  expect(
    lines.filter((line) => line === "Choose a key to revoke"),
  ).toHaveLength(1);
});

test.each(["denied", "expired"])("terminal %s ends sign-in", async (status) => {
  poll = [{ status }];
  await expect(login({ url }, () => {}, opts)).rejects.toThrow(status);
});
test("interrupted sign-in resumes saved code and secret rather than starting another", async () => {
  poll = [{ http: 503 }];
  await expect(login({ url }, () => {}, opts)).rejects.toThrow("resume");
  const pending = await readFile(
    join(home, ".config/littledb/login-pending.json"),
    "utf8",
  );
  poll = [approved];
  await login({ url }, () => {}, opts);
  expect(seen.filter((x) => x.url === "/api/cli/logins")).toHaveLength(1);
  expect(
    seen
      .filter((x) => x.url === "/api/cli/logins/poll")
      .map((x) => x.body.pollSecret),
  ).toEqual([JSON.parse(pending).pollSecret, JSON.parse(pending).pollSecret]);
});
test("env-only discovers service and supports absent service message", async () => {
  vi.stubEnv("LITTLEDB_URL", url);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_ci");
  vi.stubEnv("LITTLEDB_PROJECT", "project");
  expect(await config({})).toMatchObject({
    url: agentsUrl,
    key: "ldbm_ci",
    project: "project",
  });
  agentsUrl = null;
  await expect(config({})).rejects.toThrow(
    "still send runs with the client library",
  );
});

test("paste login and env-only whoami use management inspection without exposing credentials", async () => {
  const lines: string[] = [];
  await login(
    { url, key: "ldbm_script_test", project: "project" },
    (s) => lines.push(s),
    opts,
  );
  const saved = JSON.parse(
    await readFile(join(home, ".config/littledb/config.json"), "utf8"),
  );
  expect(saved.key).toBe("ldbm_script_test");
  expect(saved.scopes).toEqual(["read", "deploy"]);
  await logout(() => {});
  vi.stubEnv("LITTLEDB_URL", url);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_env_test");
  vi.stubEnv("LITTLEDB_PROJECT", "project");
  await whoami((s) => lines.push(s));
  expect(lines.join("")).toContain("Organization / Project");
  expect(lines.join("")).not.toContain("ldbm_");
});

test("a key alone signs in, and the first project made becomes the default", async () => {
  const lines: string[] = [];
  const saved = async () => JSON.parse(await readFile(join(home, ".config/littledb/config.json"), "utf8"));
  await login({ url, key: "ldbm_script_test" }, (line) => lines.push(line), opts);
  expect(lines.join("\n")).toContain("Signed in to Organization. No project is chosen yet.");
  expect(lines.join("\n")).toContain("littledb projects create <name> --slug <slug>");
  expect((await saved()).project).toBeUndefined();
  await whoami((line) => lines.push(line));
  expect(lines.at(-1)).toContain("Organization / No project chosen");

  await runAdministration("projects", ["create", "First", "--slug", "first"], (line) => lines.push(line));
  expect(lines.at(-1)).toBe("Created project first\tFirst\nCommands here now use this project.");
  expect((await saved()).project).toEqual({ slug: "first", name: "First" });
  expect((await config({})).project).toBe("first");

  await runAdministration("projects", ["create", "Second", "--slug", "second"], (line) => lines.push(line));
  expect(lines.at(-1)).toBe("Created project second\tSecond");
  expect((await saved()).project).toEqual({ slug: "first", name: "First" });
});

async function storeLogin(savedUrl = "https://saved.example") {
  await mkdir(join(home, ".config/littledb"), { recursive: true });
  await writeFile(
    join(home, ".config/littledb/config.json"),
    JSON.stringify({
      url: savedUrl,
      agentsUrl: "https://agents.saved.example",
      key: "ldbm_" + "a".repeat(43),
      organization: { slug: "org", name: "Organization" },
      project: { slug: "project", name: "Project" },
    }),
  );
}

test.each(["flag", "environment"])(
  "saved keys cannot follow an alternate %s address",
  async (source) => {
    await storeLogin();
    const flags = source === "flag" ? { url } : {};
    if (source === "environment") vi.stubEnv("LITTLEDB_URL", url);
    await expect(config(flags)).rejects.toThrow(
      `You are signed in to https://saved.example, not ${url}`,
    );
    await expect(whoami(() => {}, flags)).rejects.toThrow(
      "You are signed in to",
    );
    await expect(boundControlKey({}, url)).rejects.toThrow(
      "You are signed in to",
    );
    expect(seen).toHaveLength(0);
  },
);

test.each(["flag", "environment"])(
  "an explicit %s key retains caller-chosen destination behavior",
  async (source) => {
    await storeLogin();
    const flags =
      source === "flag"
        ? { url, key: "ldbm_explicit", project: "project" }
        : { url };
    if (source === "environment")
      vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_explicit");
    expect(await config(flags)).toMatchObject({
      key: "ldbm_explicit",
      url: agentsUrl,
    });
    expect(await boundControlKey(flags, url)).toBe("ldbm_explicit");
  },
);

test("saved keys cannot follow an agents service override", async () => {
  await storeLogin();
  vi.stubEnv("LITTLEDB_AGENTS_URL", url);
  const error = await config({}).catch((error) => error);
  expect(error.message).toContain("another agents service");
  expect(error.message).toContain("--key or LITTLEDB_MANAGEMENT_KEY");
  expect(error.message).not.toContain("login --url");
  expect(seen).toHaveLength(0);
});

test("a key with no address is never sent to hosted LittleDB", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_explicit");
  await expect(config({})).rejects.toThrow("No LittleDB address is known for this key");
  await expect(login({ key: "ldbm_explicit", project: "project" }, () => {}, opts))
    .rejects.toThrow("Name the LittleDB this key belongs to: --url <LittleDB> or LITTLEDB_URL. Hosted LittleDB is https://app.littledb.dev.");
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockRestore();
});

/** Hosted LittleDB, answered by the local fixture. Returns the origins that were called. */
function hostedFixture() {
  const real = globalThis.fetch;
  const origins = new Set<string>();
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const target = new URL(input instanceof Request ? input.url : input);
    origins.add(target.origin);
    return real(target.origin === "https://app.littledb.dev" ? url + target.pathname + target.search : target, init);
  });
  return { origins, restore: () => spy.mockRestore() };
}

test("login with no address signs in to hosted LittleDB", async () => {
  poll = [approved];
  const hosted = hostedFixture();
  try {
    await login({ project: "project" }, () => {}, opts);
  } finally {
    hosted.restore();
  }
  expect([...hosted.origins]).toEqual(["https://app.littledb.dev"]);
  expect(JSON.parse(await readFile(join(home, ".config/littledb/config.json"), "utf8"))).toMatchObject({
    url: "https://app.littledb.dev", key: approved.key,
  });
});

test("--url, LITTLEDB_URL and a saved sign-in all come before hosted LittleDB", async () => {
  const hosted = hostedFixture();
  try {
    poll = [approved, approved, approved];
    await login({ url }, () => {}, opts);
    // The saved sign-in now names the address.
    await login({}, () => {}, opts);
    await logout(() => {});
    vi.stubEnv("LITTLEDB_URL", url);
    await login({}, () => {}, opts);
  } finally {
    hosted.restore();
  }
  expect([...hosted.origins]).toEqual([url]);
});

test("sign-in hints name the address only when it isn't hosted LittleDB", async () => {
  const attempts = [() => config({}), () => config({ url: "https://app.littledb.dev" }), () => whoami(() => {})];
  for (const attempt of attempts) {
    const error = await attempt().catch((error) => error);
    expect(error.message).toContain("Not signed in. Run littledb login.");
  }
  await expect(config({ url })).rejects.toThrow(`Run littledb login --url ${url}.`);
  await expect(agentPullConnection({ project: "project", interactive: false, report: () => {} }))
    .rejects.toThrow("Run littledb login --project project to sign in to LittleDB, then retry.");
});

test("a saved sign-in elsewhere keeps the address in the hint, because login would follow it", async () => {
  await storeLogin();
  await expect(agentPullConnection({ url: "https://app.littledb.dev", interactive: false, report: () => {} }))
    .rejects.toThrow('Run littledb login --url "https://app.littledb.dev" to sign in to LittleDB, then retry.');
});

test("the saved names are used only for the saved key and its own project", async () => {
  await storeLogin();
  const saved = await savedLogin();
  expect(await config({})).toMatchObject({ organizationName: saved!.organization!.name, projectName: saved!.project!.name });
  const other = await config({ project: "another-project" });
  expect(other).toMatchObject({ project: "another-project", organizationName: saved!.organization!.name });
  expect(other.projectName).toBeUndefined();
  const explicit = await config({ key: "ldbm_explicit" });
  expect(explicit.organizationName).toBeUndefined();
  expect(explicit.projectName).toBeUndefined();
});

test("npx sign-in hints use this package version", async () => {
  vi.stubEnv("npm_command", "exec");
  const packageJson = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  await expect(config({ url })).rejects.toThrow(
    `npx @little-stack/littledb@${packageJson.version} login --url ${url}`,
  );
});

test("redaction matches complete key shapes, preserving ordinary agent and branch names", () => {
  expect(safeMessage("ldb_demo ldbm_feature ldbak_local")).toBe(
    "ldb_demo ldbm_feature ldbak_local",
  );
  for (const key of [
    "ldb_" + "a".repeat(32),
    "ldbm_" + "b".repeat(43),
    "ldbak_" + "c".repeat(32),
    "ldbak_" + "Ab_9-".repeat(5),
    "ldbm_" + "b".repeat(42),
    "ldbm_" + "b".repeat(44),
    "ldb_" + "a".repeat(33),
  ])
    expect(safeMessage(`Key: ${key}.`)).toBe("Key: [redacted].");
});

test("logout names only files actually removed, and is honest on a second call", async () => {
  await mkdir(join(home, ".config/littledb"), { recursive: true });
  await writeFile(join(home, ".config/littledb/login-pending.json"), "{}");
  const lines: string[] = [];
  await logout((line) => lines.push(line));
  expect(lines[0]).toContain("Removed login-pending.json.");
  expect(lines[0]).not.toContain("config.json");
  expect(lines[0]).not.toContain("agents.json");
  await logout((line) => lines.push(line));
  expect(lines[1]).toContain("No saved sign-in files were present.");
});
