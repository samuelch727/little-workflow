import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { openBrowser, savedLogin } from "./auth.js";
import { main } from "./main.js";

vi.mock("./auth.js", async original => ({
  ...await original<typeof import("./auth.js")>(), savedLogin: vi.fn(), openBrowser: vi.fn(),
}));

const url = "https://db.example.test";
const project = { name: "Shop", slug: "shop" };
const terminal = { url, agentsUrl: null, key: "ldbm_fixture_terminal", project };
const id = "site_" + "a".repeat(26);
const source = { kind: "github", repository: "sample/shop", branch: "main", folder: ".", publish: "pull-request" };
const site = { id, name: "Shop", origins: ["https://shop.example.test"], agent: "site-editor", publishers: "admins", source };
const add = ["add", site.name, "--origin", site.origins[0]!, "--repository", source.repository];
const run = (...args: string[]) => main(["sites", ...args]);
const send = vi.fn<typeof fetch>();
let output: string;

beforeEach(() => {
  for (const key of ["LITTLEDB_URL", "LITTLEDB_PROJECT", "LITTLEDB_API_KEY", "LITTLEDB_MANAGEMENT_KEY"]) vi.stubEnv(key, undefined);
  vi.mocked(savedLogin).mockResolvedValue(undefined);
  vi.stubGlobal("fetch", send.mockReset());
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += String(chunk); return true; });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function direct(key = "ldb_fixture_project") {
  vi.stubEnv("LITTLEDB_URL", url);
  vi.stubEnv(key.startsWith("ldbm_") ? "LITTLEDB_MANAGEMENT_KEY" : "LITTLEDB_API_KEY", key);
}

function sent(method: string, suffix = "") {
  expect(send).toHaveBeenCalledTimes(1);
  const [target, init] = send.mock.calls[0]!;
  expect(target).toBe(url + "/v1/sites" + suffix);
  expect(init).toMatchObject({ method, redirect: "error" });
  return { headers: new Headers(init!.headers), body: init!.body === undefined ? undefined : JSON.parse(String(init!.body)) };
}

test("help explains confirmation and source replacement without authentication", async () => {
  await run("--help");
  expect(output).toContain("sites remove");
  expect(output).toContain("--yes");
  expect(output).toContain("replaces");
  expect(send).not.toHaveBeenCalled();
});

test("a saved terminal sign-in lists sites in the selected project", async () => {
  vi.mocked(savedLogin).mockResolvedValue(terminal);
  const sites = [site, { ...site, id: "site_" + "b".repeat(26), source: { kind: "hosted" } }];
  send.mockResolvedValue(Response.json({ sites }));
  await run("list", "--json");
  const { headers, body } = sent("GET");
  expect(headers.get("authorization")).toBe("Bearer " + terminal.key);
  expect(headers.get("x-littledb-project")).toBe(project.slug);
  expect(body).toBeUndefined();
  expect(JSON.parse(output)).toEqual({ sites });
});

test("a project key creates with only name, origin and repository, asserting any selected project", async () => {
  direct();
  send.mockResolvedValue(Response.json({ site }, { status: 201 }));
  await run(...add, "--project", "shop");
  const { headers, body } = sent("POST");
  expect(headers.get("authorization")).toBe("Bearer ldb_fixture_project");
  expect(headers.get("x-littledb-project")).toBe("shop");
  expect(body).toEqual({ name: site.name, origins: site.origins, agent: "site-editor", source: { kind: "github", repository: "sample/shop" } });
  expect(output).toContain(id);
});

test("an organization key sends only changed fields and never defaults the agent on set", async () => {
  direct("ldbm_fixture_org");
  const origins = ["http://localhost:4000", "https://shop.example.test"];
  send.mockResolvedValue(Response.json({ site: { ...site, origins, publishers: "members" } }));
  await run("set", id, "--project=shop", "--origin", origins[0]!, "--origin", origins[1]!, "--publishers", "members", "--json");
  const { headers, body } = sent("PATCH", "/" + id);
  expect(headers.get("authorization")).toBe("Bearer ldbm_fixture_org");
  expect(headers.get("x-littledb-project")).toBe("shop");
  expect(body).toEqual({ origins, publishers: "members" });
  expect(JSON.parse(output).site.origins).toEqual(origins);
});

test("source replacement sends inert metadata and permits merge only on update", async () => {
  direct();
  const next = { ...source, publish: "merge", branch: "fix/shop", folder: "apps/shop", port: 4100,
    setup: "pnpm install", dev: "pnpm dev", check: "pnpm test" };
  send.mockResolvedValue(Response.json({ site: { ...site, source: next } }));
  await run("set", id, "--repository", source.repository, "--publish", "merge", "--branch", "fix/shop",
    "--folder", "apps/shop", "--setup", next.setup, "--dev", next.dev, "--check", next.check, "--port", "4100");
  expect(sent("PATCH", "/" + id).body).toEqual({ source: next });
});

test("hosted sources and an explicit agent are supported", async () => {
  direct();
  const patch = { agent: "other-editor", source: { kind: "hosted" } };
  send.mockResolvedValue(Response.json({ site: { ...site, ...patch } }));
  await run("set", id, "--agent", patch.agent, "--hosted");
  expect(sent("PATCH", "/" + id).body).toEqual(patch);
});

test("confirmed removal sends one bodyless DELETE by exact ID", async () => {
  direct();
  send.mockResolvedValue(Response.json({ ok: true }));
  await run("remove", id, "--yes", "--json");
  const { body, headers } = sent("DELETE", "/" + id);
  expect(body).toBeUndefined();
  expect(headers.has("content-type")).toBe(false);
  expect(JSON.parse(output)).toEqual({ ok: true });
});

test("bad selectors, ambiguous credentials and a changed sign-in origin stop before transport", async () => {
  direct("ldbm_fixture_org");
  await expect(run(...add)).rejects.toThrow();
  vi.stubEnv("LITTLEDB_PROJECT", "other");
  await expect(run(...add, "--project", "shop")).rejects.toThrow();
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_fixture_project");
  await expect(run(...add)).rejects.toThrow();
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", undefined);
  vi.stubEnv("LITTLEDB_API_KEY", undefined);
  vi.mocked(savedLogin).mockResolvedValue({ ...terminal, url: "https://elsewhere.example.test" });
  await expect(run(...add)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

test("rejects unsafe or ambiguous arguments without sending or echoing them", async () => {
  direct();
  for (const args of [
    ["remove", id], ["remove", "Shop", "--yes"], ["remove", id + "/../other", "--yes"],
    ["remove", id, "--yes=false"], ["remove", id, "--yes", "--name", "Shop"], ["set", id],
    ["set", id, "--name", "A", "--name", "B"], ["set", id, "--publish", "merge"],
    ["set", id, "--name", "bad\u202ename"], ["set", id, "--hosted", "--branch", "main"],
    ["list", "--project", "shop", "--project", "other"], ["list", "--origin", "https://shop.example.test"],
    [...add, "--publish", "merge"], [...add, "--hosted"], [...add, "--origin", site.origins[0]!],
    [...add, "--origin", "http://127.0.0.1"], [...add, "--origin", "https://*.example.test"],
    [...add, "--origin", "https://shop.example.test/"], [...add, "--origin", "https://private@shop.example.test"],
    [...add, "--agent", "Upper"], [...add, "--dev", "pnpm dev && echo private"], [...add, "--port", "65536"],
    [...add, "--branch", "x.lock"], [...add, "--folder", "../private"], [...add.slice(0, -1), "private/shop.git?x"],
    [...add, ...Array.from({ length: 16 }, (_, i) => ["--origin", "https://s" + i + ".example.test"]).flat()],
  ]) await expect(run(...args)).rejects.toThrow(/^(?![\s\S]*private)/);
  expect(send).not.toHaveBeenCalled();
  expect(output).toBe("");
});

test.each([add, ["set", id, "--agent", "new"], ["remove", id, "--yes"]].map(args => ({ args })))(
  "terminal write refusal is final for $args", async ({ args }) => {
    vi.mocked(savedLogin).mockResolvedValue(terminal);
    send.mockResolvedValue(new Response("private " + terminal.key, { status: 403 }));
    await expect(run(...args)).rejects.toThrow(/^.*403.*[Tt]erminal sign-in.*$/);
    expect(send).toHaveBeenCalledTimes(1);
    expect(openBrowser).not.toHaveBeenCalled();
    expect(output).toBe("");
  },
);

const missingAgent = { code: "not_found", message: "Managed agent not found" };
const invalid = { code: "bad_request", message: "Invalid request" };
const duplicate = { path: "origins", message: "Remove duplicate origins." };
const set = ["set", id, "--name", "Shop"];

test.each([add, set].map(args => ({ args })))("explains a missing installed agent for $args", async ({ args }) => {
  direct();
  send.mockResolvedValue(Response.json({ error: missingAgent }, { status: 404 }));
  await expect(run(...args)).rejects.toMatchObject({
    message: "Managed agent not found. Use --agent to choose a managed agent installed in this project.",
  });
  expect(send).toHaveBeenCalledTimes(1);
  expect(output).toBe("");
});

test.each([
  { args: add, detail: duplicate },
  { args: set, detail: { path: "origins.0", message: "Use an exact HTTPS origin or HTTP on localhost." } },
  { args: add, detail: { path: "", message: "New sites start with pull requests." } },
  { args: set, detail: { path: "", message: "Choose a setting to change." } },
])("explains the known validation failure $detail.message", async ({ args, detail }) => {
  direct();
  send.mockResolvedValue(Response.json({ error: { ...invalid, details: [detail] } }, { status: 400 }));
  await expect(run(...args, "--json")).rejects.toMatchObject({ message: detail.message });
  expect(send).toHaveBeenCalledTimes(1);
  expect(output).toBe("");
});

test("recognizes the project selection refusal without exposing a project", async () => {
  direct();
  const message = "Name the organization for a project slug or use the project ID.";
  send.mockResolvedValue(Response.json({ error: { code: "bad_request", message } }, { status: 400 }));
  await expect(run(...add)).rejects.toMatchObject({ message });
  sent("POST");
  expect(output).toBe("");
});

test("a missing site is not reported as a missing agent", async () => {
  direct();
  send.mockResolvedValue(Response.json({ error: { code: "not_found", message: "Site not found" } }, { status: 404 }));
  await expect(run(...set)).rejects.toMatchObject({
    message: "LittleDB returned HTTP 404 for this site request. Check the project and site settings.",
  });
  sent("PATCH", "/" + id);
  expect(output).toBe("");
});

test("absent, untrusted and malformed 400 responses keep the fixed fallback", async () => {
  direct();
  const privateText = "private ldb_fixture_project /private/fixture " + id;
  for (const body of [
    "", "null", "{}", privateText, JSON.stringify({ error: privateText }),
    JSON.stringify({ error: { ...invalid, message: privateText } }),
    JSON.stringify({ error: { ...invalid, message: [invalid.message], details: [duplicate] } }),
    JSON.stringify({ error: { ...invalid, details: [{ ...duplicate, path: privateText }] } }),
    JSON.stringify({ error: { ...invalid, details: [{ ...duplicate, message: duplicate.message + privateText }] } }),
    JSON.stringify({ error: { ...invalid, details: [null] } }),
    JSON.stringify({ error: { ...invalid, details: [duplicate, { path: "", message: privateText }] } }),
    JSON.stringify({ error: { ...invalid, code: "other", details: [duplicate] } }),
  ]) {
    send.mockReset().mockResolvedValue(new Response(body, { status: 400 }));
    await expect(run(...add)).rejects.toMatchObject({
      message: "LittleDB returned HTTP 400 for this site request. Check the project and site settings.",
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(output).toBe("");
  }
});

test.each([
  { status: 401, message: "LittleDB returned HTTP 401 for this site request. Check the project and site settings." },
  { status: 403, message: "LittleDB refused the change (403). Check the project and admin access. Terminal sign-in cannot change site settings. Nothing changed." },
])("a $status takes precedence over validation text and never retries", async ({ status, message }) => {
  direct();
  vi.mocked(savedLogin).mockResolvedValue(terminal);
  send.mockResolvedValue(Response.json({ error: { ...invalid, details: [duplicate] } }, { status }));
  await expect(run(...set)).rejects.toMatchObject({ message });
  expect(sent("PATCH", "/" + id).headers.get("authorization")).toBe("Bearer ldb_fixture_project");
  expect(openBrowser).not.toHaveBeenCalled();
  expect(output).toBe("");
});

test("server errors, invalid success payloads and transport errors stay private", async () => {
  direct();
  const detail = "private fixture ldb_fixture_project";
  for (const response of [
    Response.json({ error: { message: detail } }, { status: 409 }),
    Response.json({ site: { ...site, id: "site_" + "b".repeat(26), name: detail } }),
    Response.json({ site: { ...site, name: "\u001b" + detail } }),
    new Error(detail),
  ]) {
    send.mockReset();
    if (response instanceof Error) send.mockRejectedValue(response);
    else send.mockResolvedValue(response);
    await expect(run("set", id, "--name", "Shop")).rejects.toThrow(/^(?![\s\S]*private)/);
    expect(send).toHaveBeenCalledTimes(1);
    expect(output).toBe("");
  }
});

test("the top-level CLI advertises sites only in LittleDB mode", async () => {
  await main(["--help"]);
  expect(output).toContain("sites list");
  output = "";
  await main(["--help"], true);
  expect(output).not.toContain("sites list");
  expect(send).not.toHaveBeenCalled();
});

test("an explicit project mismatch is a final refusal even with a saved login present", async () => {
  direct();
  vi.mocked(savedLogin).mockResolvedValue(terminal);
  vi.stubEnv("LITTLEDB_PROJECT", "another-shop");
  send.mockResolvedValue(Response.json(null, { status: 403 }));
  await expect(run("remove", id, "--yes")).rejects.toThrow(/403.*Nothing changed/);
  const { headers } = sent("DELETE", "/" + id);
  expect(headers.get("x-littledb-project")).toBe("another-shop");
  expect(headers.get("authorization")).toBe("Bearer ldb_fixture_project");
  expect(output).toBe("");
});

test("an invalid delete acknowledgment is never reported as success", async () => {
  direct();
  send.mockResolvedValue(Response.json({ ok: false }));
  await expect(run("remove", id, "--yes")).rejects.toThrow("Unexpected response");
  sent("DELETE", "/" + id);
  expect(output).toBe("");
});

test("list refuses a malformed response and redacts the selected key in valid results", async () => {
  direct();
  send.mockResolvedValueOnce(Response.json({ sites: [{ ...site, source: { ...source, token: "private" } }] }));
  await expect(run("list", "--json")).rejects.toThrow("Unexpected response");
  expect(output).toBe("");
  send.mockResolvedValueOnce(Response.json({ sites: [{ ...site, name: "ldb_fixture_project" }] }));
  await run("list", "--json");
  expect(JSON.parse(output).sites[0].name).toBe("[redacted]");
});
