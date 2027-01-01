import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { execFile, execFileSync, spawn } from "node:child_process";
import { lstat, mkdtemp, rm, mkdir, readdir, readFile, symlink, truncate, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { promisify } from "node:util";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, lstat: vi.fn(fs.lstat) };
});
vi.mock("node:readline/promises", async (importOriginal) => {
  const readline = await importOriginal<typeof import("node:readline/promises")>();
  return { ...readline, createInterface: vi.fn(readline.createInterface) };
});

const packageFixture = vi.hoisted(() => ({ managed: false, packages: vi.fn() }));
const bundle = (folder: string, name = "support") => ({
  name,
  folder,
  bundle: "export default {}",
  manifest: { tools: [], skills: [], ...(packageFixture.managed ? { managed: true } : {}) },
  packages: packageFixture.packages,
  warnings: [],
  inputs: [],
  traversals: [],
  searchPaths: [],
  provenanceInspected: true,
});
vi.mock("../agents/bundle/index.js", () => ({
  bundleAgent: async (folder: string) => bundle(folder),
}));
vi.mock("../agents/bundle/workspace.js", () => ({
  bundleWorkspace: async (folder: string) => [
    bundle(folder),
    bundle(folder, "research"),
  ],
}));
vi.mock("./git.js", () => ({
  git: () => undefined,
  GitProvenance: class {
    dirty() {
      return false;
    }
    hasRepository() {
      return false;
    }
  },
}));
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";
import { main } from "./main.js";
import { commandHint } from "./messages.js";
import { MAX_SOURCE_FILE_BYTES, MAX_SOURCE_FILES } from "../agents/source.js";

const defaultAttachmentLabels = {
  "Documents for the model": "Auto",
  "Images for the model": "Up to 2,048 pixels",
  "Largest upload": "As large as the model takes",
  "Earlier files": "Sent again each turn",
};

let home: string;
const cleanups: Array<() => Promise<void>> = [];
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "onb-command-"));
  vi.stubEnv("HOME", home);
  for (const name of [
    "LITTLEDB_URL",
    "LITTLEDB_MANAGEMENT_KEY",
    "LITTLEDB_AGENTS_URL",
    "LITTLEDB_AGENTS_KEY",
    "LITTLEDB_PROJECT",
    "LITTLEDB_API_KEY",
    "LITTLEDB_SESSION_TOKEN",
    "npm_command",
  ]) {
    vi.stubEnv(name, "");
    delete process.env[name];
  }
});
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()));
  await rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
async function service(
  reply: (path: string, body: any, method: string, headers: IncomingHttpHeaders) => { status?: number; body: unknown },
  sourceReply?: (path: string, body: any, method: string) => { status?: number; body: unknown },
) {
  const requests: Array<{ path: string; method: string; body: any }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    const binary = req.headers["content-type"] === "application/octet-stream";
    const body = binary ? bytes : bytes.length ? JSON.parse(bytes.toString()) : undefined;
    const path = req.url!;
    const method = req.method!;
    requests.push({ path, method, body });
    const result = path.endsWith("/deployments/source")
      ? sourceReply?.(path, body, method) ?? { body: { source: [] } }
      : reply(path, body, method, req.headers);
    res.statusCode = result.status ?? 200;
    if (Buffer.isBuffer(result.body)) {
      res.setHeader("content-type", "application/octet-stream");
      res.end(result.body);
    } else {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(result.body));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  vi.stubEnv("LITTLEDB_AGENTS_URL", url);
  vi.stubEnv("LITTLEDB_URL", url);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_test");
  vi.stubEnv("LITTLEDB_PROJECT", "project");
  return { url, requests };
}
function output() {
  const lines: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((line: any) => {
    lines.push(String(line));
    return true;
  });
  return () => lines.join("");
}

test("--version prints the installed package version", async () => {
  const { version } = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const stdout = output();
  await main(["--version"]);
  expect(stdout()).toBe(`${version}\n`);
});

test.each([
  { scope: "one agent", target: "support", path: "/v1/agents/support/secrets" },
  { scope: "all agents", target: "--all-agents", path: "/v1/secrets" },
])("lists secret metadata for $scope using the existing read request", async ({ target, path }) => {
  const url = "https://agents.fixture.invalid";
  const key = "ldbm_synthetic_test";
  vi.stubEnv("LITTLEDB_AGENTS_URL", url);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", key);
  vi.stubEnv("LITTLEDB_PROJECT", "fixture");

  const updatedAt = "2026-12-07T10:20:30.000Z";
  const projectWide = target === "--all-agents";
  const secrets = [
    {
      name: "DEMO_USER",
      ...(projectWide ? {} : { branch: "preview" }),
      updatedBy: "user:fixture-user",
      value: "fixture payload",
    },
    { name: "DEMO_KEY", updatedBy: "key:fixture-key" },
    { name: "DEMO_PROJECT_KEY", updatedBy: "agents-key:fixture-project-key" },
    { name: "DEMO_SYSTEM", updatedBy: "littledb" },
    { name: "DEMO_LEGACY_NULL", updatedBy: null },
    { name: "DEMO_LEGACY_MISSING" },
  ].map((row) => ({ ...row, updatedAt }));
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected request in secret list fixture"))
    .mockResolvedValueOnce(Response.json({ secrets }))
    .mockResolvedValueOnce(Response.json({ error: "Access denied." }, { status: 403 }));

  const stdout = output();
  const args = ["secrets", "list", target];
  await main(args);
  const defaultScope = projectWide ? "every agent" : "all branches";
  const expected = ([
    ["DEMO_USER", projectWide ? "every agent" : "preview", "  by a teammate"],
    ["DEMO_KEY", defaultScope, "  by a key"],
    ["DEMO_PROJECT_KEY", defaultScope, "  by a key"],
    ["DEMO_SYSTEM", defaultScope, "  by LittleDB"],
    ["DEMO_LEGACY_NULL", defaultScope, ""],
    ["DEMO_LEGACY_MISSING", defaultScope, ""],
  ] as const)
    .map(([name, scope, actor]) => `${name.padEnd(30)} ${scope}  2026-12-07 10:20${actor}\n`)
    .join("");
  expect(stdout()).toBe(expected);

  await expect(main(args)).rejects.toThrow(/^403: Access denied\.$/);
  expect(stdout()).toBe(expected);
  const request = [`${url}${path}`, {
    method: "GET",
    headers: { authorization: `Bearer ${key}`, "x-littledb-project": "fixture" },
  }];
  expect(fetch.mock.calls).toEqual([request, request]);
});

test("settings and test-user commands select the production or branch connection", async () => {
  const memoryKeys = { project: "fixture=preview" };
  const token = { user: "u:littledb-test:cli", token: "synthetic-test-token", expiresAt: "2026-12-01T00:10:00Z", connection: "lc_preview" };
  const { requests } = await service((path) => ({ body: path.endsWith("/test-user") ? token : path.endsWith("/patient")
    ? { agent: { branches: [{ name: "preview", connection: token.connection }] } }
    : { memoryKeys } }));
  const stdout = output();
  await main(["settings", "show", "patient"]);
  expect(JSON.parse(stdout())).toEqual({ memoryKeys, memoryRoles: null, ...defaultAttachmentLabels });
  await main(["settings", "set", "patient", "--branch", "preview", `--memory-keys=${JSON.stringify(memoryKeys)}`]);
  const params = { tenant: "demo", nested: { modes: ["careful", null] } };
  await main(["test-user", "patient", "--branch", "preview", "--groups", '{"team":"fixture"}', "--name", "Fixture Tester", "--params", JSON.stringify(params)]);
  expect(stdout()).toContain(token.token);
  await main(["test-user", "patient"]);
  expect(requests).toEqual([
    { method: "GET", path: "/v1/agents/patient/settings", body: undefined },
    { method: "PATCH", path: "/v1/agents/patient/settings?branch=preview", body: { memoryKeys } },
    { method: "GET", path: "/v1/agents/patient", body: undefined },
    { method: "POST", path: "/v1/agents/patient/test-user", body: { connection: token.connection, keys: { team: "fixture" }, name: "Fixture Tester", params } },
    { method: "POST", path: "/v1/agents/patient/test-user", body: {} },
  ]);
});

function terminalInput(lines: () => AsyncGenerator<string>) {
  vi.mocked(createInterface).mockReturnValue({ [Symbol.asyncIterator]: lines, close() {} } as unknown as ReturnType<typeof createInterface>);
}

const fixtureAgents = "https://agents.fixture.invalid";
const fixtureChatAgent = {
  productionConnection: "lc_stable", productionUrl: `${fixtureAgents}/c/lc_stable`,
  branches: [{ name: "preview", connection: "lc_preview", url: `${fixtureAgents}/c/lc_preview` }],
};
const fixtureChatToken = (letter: string) => `lut4.c3ludGhldGlj.${letter.repeat(64)}`;
const finishedChat = () => new Response('data: {"type":"text-start","id":"reply"}\n\ndata: {"type":"text-delta","id":"reply","delta":"fixture reply"}\n\ndata: [DONE]\n\n');

test.each(["terminal", "management"])("named chat renews on its selected connection using %s access", async (signIn) => {
  if (signIn === "terminal") await saveParityLogin("https://control.fixture.invalid");
  else {
    vi.stubEnv("LITTLEDB_AGENTS_URL", fixtureAgents);
    vi.stubEnv("LITTLEDB_PROJECT", "fixture");
    vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_management_fixture");
  }
  const scope = signIn === "terminal" ? "lc_preview" : "lc_stable";
  const params = signIn === "terminal" ? { tenant: "demo", test: [true, null] } : undefined;
  const tokens = [fixtureChatToken("A"), fixtureChatToken("B")];
  const mints: { at: number; connection: string }[] = [];
  const turns: { path: string; user: string | null; chatId: string }[] = [];
  const printed = output();
  vi.useFakeTimers();
  const startedAt = Date.now();
  try {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const headers = new Headers(init?.headers);
      if (path.startsWith("/v1/")) {
        expect(headers.get("authorization")).toBe(`Bearer ldbm_${signIn}_fixture`);
        expect(headers.get("x-littledb-project")).toBe(signIn === "terminal" ? "signed-in" : "fixture");
        if (path === "/v1/agents/support") return Response.json({ agent: fixtureChatAgent });
        expect(path).toBe("/v1/agents/support/test-user");
        expect(init?.redirect).toBe("error");
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({ connection: scope, ...(params === undefined ? {} : { params }) });
        mints.push({ at: Date.now() - startedAt, connection: body.connection });
        return Response.json({ connection: scope, user: "u:littledb-test:cli", token: tokens[mints.length - 1],
          expiresAt: new Date(Date.now() + 600_000).toISOString() });
      }
      expect(init?.redirect).toBe("error");
      expect(headers.has("authorization")).toBe(false);
      if (path === `/c/${scope}`) return Response.json({ agent: "support", branch: "preview", users: "signed" });
      const user = headers.get("x-little-user");
      if (user !== tokens[mints.length - 1]) return Response.json({ error: "signed credential refused" }, { status: 401 });
      const message = JSON.parse(String(init?.body));
      expect(message).not.toHaveProperty("params");
      expect(message.context?.params).toBeUndefined();
      turns.push({ path, user, chatId: message.chatId });
      return finishedChat();
    });
    terminalInput(async function* () {
      yield "First question";
      await vi.advanceTimersByTimeAsync(601_000);
      yield "Continue the same chat";
    });
    await main(["chat", "support", "--chat", "existing-chat",
      ...(params === undefined ? [] : ["--branch", "preview", `--params=${JSON.stringify(params)}`])]);
    expect(mints).toEqual([{ at: 0, connection: scope }, { at: 540_000, connection: scope }]);
    expect(turns).toEqual(tokens.map((user) => ({ path: `/c/${scope}/chat`, user, chatId: "existing-chat" })));
    expect(printed().match(/fixture reply/g)).toHaveLength(2);
    for (const token of tokens) expect(printed()).not.toContain(token);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(mints).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});

test("raw URL chat sends only an anonymous identity and gives local guidance on signed refusal", async () => {
  const url = "https://visitor.fixture.invalid/c/lc_visitor";
  let signed = false;
  const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(new Headers(init?.headers).get("x-little-user")).toMatch(/^anon:terminal-.*-cli$/);
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    expect(init?.redirect).toBeUndefined();
    if (input === url) return Response.json({ agent: "support", branch: "main", users: signed ? "signed" : "anonymous" });
    expect(input).toBe(`${url}/chat`);
    return signed ? Response.json({ error: "This agent needs a signed user token from your backend." }, { status: 401 }) : finishedChat();
  });
  terminalInput(async function* () { yield "Hello"; });
  const printed = output();
  await expect(main(["chat", url, "--params", "{}"])).rejects.toThrow("Name the agent with littledb chat <agent> to use --params.");
  expect(transport).not.toHaveBeenCalled();
  await main(["chat", url]);
  expect(printed()).toContain("fixture reply");
  signed = true;
  await expect(main(["chat", url])).rejects.toThrow("use littledb chat <agent>");
  expect(transport.mock.calls.map(([input]) => input)).toEqual([url, `${url}/chat`, url, `${url}/chat`]);
});

test.each(["test-user", "chat"])("%s rejects malformed params before making requests", async (command) => {
  const transport = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected fetch"));
  for (const value of [undefined, "[1]", "null", '"string"', "{unquoted:1}", '{"nested":[1e999]}']) {
    await expect(main([command, "support", "--params", ...(value === undefined ? [] : [value])]))
      .rejects.toThrow("--params needs a JSON object");
  }
  expect(transport).not.toHaveBeenCalled();
});

test.each(["denied", "wrong connection", "wrong destination", "changed identity"])("named chat stops safely on %s", async (failure) => {
  await saveParityLogin("https://control.fixture.invalid");
  let minted = 0;
  let sent = 0;
  vi.useFakeTimers();
  try {
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (input === `${fixtureAgents}/v1/agents/support`) return Response.json({ agent: failure === "wrong destination"
        ? { ...fixtureChatAgent, productionUrl: "https://foreign.fixture.invalid/c/lc_stable" } : fixtureChatAgent });
      if (input === `${fixtureAgents}/v1/agents/support/test-user`) {
        minted++;
        if (failure === "denied") return Response.json({ error: fixtureChatToken("A") }, { status: 403 });
        return Response.json({ connection: failure === "wrong connection" ? "lc_other" : "lc_stable",
          user: minted === 1 ? "u:littledb-test:cli" : "u:littledb-test:other", token: fixtureChatToken("A"),
          expiresAt: new Date(Date.now() + 600_000).toISOString() });
      }
      if (input === fixtureChatAgent.productionUrl) return Response.json({ agent: "support", branch: "main", users: "signed" });
      expect(input).toBe(`${fixtureChatAgent.productionUrl}/chat`);
      sent++;
      return finishedChat();
    });
    terminalInput(async function* () {
      yield "First question";
      await vi.advanceTimersByTimeAsync(541_000);
      yield "Second question";
    });
    const printed = output();
    await expect(main(["chat", "support"])).rejects.toThrow(failure === "denied" ? "existing deploy access"
      : failure === "wrong destination" ? "valid chat URL" : "valid tester credential");
    expect(minted).toBe(failure === "wrong destination" ? 0 : failure === "changed identity" ? 2 : 1);
    expect(sent).toBe(failure === "changed identity" ? 1 : 0);
    expect(printed()).not.toContain(fixtureChatToken("A"));
  } finally { vi.useRealTimers(); }
});

test.each([
  { memoryRoles: ["reader", "team.a"], branch: "preview" },
  { memoryRoles: [], branch: undefined },
  { memoryRoles: null, branch: undefined },
])("settings show distinguishes fixed roles from no override (%#)", async ({ memoryRoles, branch }) => {
  const memoryKeys = { team: "demo" };
  const { requests } = await service(() => ({ body: { agent: { name: "demo" }, memoryKeys, memoryRoles, extra: "private" } }));
  const stdout = output();
  await main(["settings", "show", "demo", ...(branch ? ["--branch", branch] : [])]);
  expect(JSON.parse(stdout())).toEqual({ memoryKeys, memoryRoles, ...defaultAttachmentLabels });
  expect(requests).toEqual([{
    method: "GET", path: "/v1/agents/demo/settings" + (branch ? "?branch=preview" : ""), body: undefined,
  }]);
});

test("attachment settings use the exact route and preserve other fields", async () => {
  const state: { documentsForModel: string; imageEdge: 2048 | null } = { documentsForModel: "auto", imageEdge: 2048 };
  const { requests } = await service((_path, body, method) => {
    if (method === "PATCH") Object.assign(state, body.attachments);
    return { body: method === "PATCH"
      ? { settings: { attachments: state } }
      : { agent: { name: "demo", attachments: state }, memoryKeys: {} } };
  });
  const stdout = output();
  await main(["settings", "set", "demo", "--documents-for-model", "pages"]);
  expect(JSON.parse(stdout())).toEqual({ documentsForModel: "pages", imageEdge: 2048 });
  const afterPages = stdout().length;
  await main(["settings", "set", "demo", "--image-edge", "originals"]);
  expect(JSON.parse(stdout().slice(afterPages))).toEqual({ documentsForModel: "pages", imageEdge: null });
  const afterOriginals = stdout().length;
  await main(["settings", "show", "demo"]);
  expect(JSON.parse(stdout().slice(afterOriginals))).toMatchObject({
    "Documents for the model": "Page images", "Images for the model": "Originals",
  });
  const afterShow = stdout().length;
  await main(["settings", "set", "demo", "--documents-for-model", "text", "--image-edge", "2048"]);
  expect(JSON.parse(stdout().slice(afterShow))).toEqual({ documentsForModel: "text", imageEdge: 2048 });
  const afterBoth = stdout().length;
  await main(["settings", "show", "demo"]);
  expect(JSON.parse(stdout().slice(afterBoth))).toMatchObject({
    "Documents for the model": "Text only", "Images for the model": "Up to 2,048 pixels",
  });
  const path = "/v1/agents/demo/settings";
  expect(requests).toEqual([
    { method: "PATCH", path, body: { attachments: { documentsForModel: "pages" } } },
    { method: "PATCH", path, body: { attachments: { imageEdge: null } } },
    { method: "GET", path, body: undefined },
    { method: "PATCH", path, body: { attachments: { documentsForModel: "text", imageEdge: 2048 } } },
    { method: "GET", path, body: undefined },
  ]);
});

test("attachment settings reject invalid flags before requesting and require write confirmation", async () => {
  const { requests } = await service(() => ({ body: { agent: { attachments: { imageEdge: 2048 } } } }));
  await expect(main(["settings", "set", "demo", "--documents-for-model", "pdf"])).rejects.toThrow("Use --documents-for-model");
  await expect(main(["settings", "set", "demo", "--image-edge", "100"])).rejects.toThrow("Use --image-edge");
  await expect(main(["settings", "set", "demo", "--image-edge", "originals", "--branch", "preview"])).rejects.toThrow("Usage:");
  expect(requests).toEqual([]);
  await expect(main(["settings", "set", "demo", "--image-edge", "originals"])).rejects.toThrow("did not confirm");
  expect(requests).toHaveLength(1);
});

test.each(["agent", "settings"])("compiled CLI sets, shows and resets chat file settings in the %s response", async shape => {
  const attachments = {
    documentsForModel: "pages", imageEdge: null, maxFileBytes: 100 as number | null, earlierFiles: "omit",
  };
  const access = { users: "signed", allowedOrigins: [], limits: { maxSteps: 20 } };
  const memory = { memoryKeys: { team: "demo" }, memoryRoles: [] };
  const { url, requests } = await service((_path, body, method) => {
    if (method === "PATCH") Object.assign(attachments, body.attachments);
    return { body: shape === "agent"
      ? { agent: { name: "demo", ...access, attachments }, ...memory }
      : { settings: { ...access, ...memory, attachments } } };
  });
  const run = contextCli(url, {
    LITTLEDB_AGENTS_URL: url, LITTLEDB_MANAGEMENT_KEY: "ldbm_synthetic_test", LITTLEDB_PROJECT: "fixture",
  });
  const set = async (...flags: string[]) => JSON.parse((await run("settings", "set", "demo", ...flags)).stdout);
  const show = async () => JSON.parse((await run("settings", "show", "demo")).stdout);
  const unchanged = { documentsForModel: "pages", imageEdge: null };
  const labels = { ...defaultAttachmentLabels, "Documents for the model": "Page images", "Images for the model": "Originals" };

  expect(await set("--max-file-bytes", "100000000000000000000")).toEqual({ ...unchanged, maxFileBytes: 1e20, earlierFiles: "omit" });
  expect(await set("--earlier-files=send")).toEqual({ ...unchanged, maxFileBytes: 1e20, earlierFiles: "send" });
  expect(await set("--max-file-bytes=1", "--earlier-files", "omit")).toEqual({ ...unchanged, maxFileBytes: 1, earlierFiles: "omit" });
  expect(await show()).toEqual({ ...memory, ...access, ...labels, "Largest upload": "1 bytes", "Earlier files": "Left out" });
  expect(await set("--max-file-bytes", "model", "--earlier-files", "send")).toEqual({ ...unchanged, maxFileBytes: null, earlierFiles: "send" });
  expect(await show()).toEqual({ ...memory, ...access, ...labels });

  const path = "/v1/agents/demo/settings";
  expect(requests).toEqual([
    { method: "PATCH", path, body: { attachments: { maxFileBytes: 1e20 } } },
    { method: "PATCH", path, body: { attachments: { earlierFiles: "send" } } },
    { method: "PATCH", path, body: { attachments: { maxFileBytes: 1, earlierFiles: "omit" } } },
    { method: "GET", path, body: undefined },
    { method: "PATCH", path, body: { attachments: { maxFileBytes: null, earlierFiles: "send" } } },
    { method: "GET", path, body: undefined },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("settings show defaults missing file settings without replacing older attachment values", async () => {
  await service(() => ({ body: { settings: { attachments: { documentsForModel: "text", imageEdge: null } } } }));
  const stdout = output();
  await main(["settings", "show", "demo"]);
  expect(JSON.parse(stdout())).toMatchObject({
    ...defaultAttachmentLabels, memoryKeys: {}, "Documents for the model": "Text only", "Images for the model": "Originals",
  });
});

test.each(["agent", "settings"])("file settings reject missing, mismatched or invalid confirmations in the %s response", async shape => {
  const responses = [
    { imageEdge: 2048, earlierFiles: "send" },
    { imageEdge: 2048, maxFileBytes: null },
    { maxFileBytes: 101, earlierFiles: "omit" },
    { maxFileBytes: 100, earlierFiles: "send" },
    { maxFileBytes: "100", earlierFiles: "omit" },
  ];
  const { requests } = await service(() => ({ body: { [shape]: { attachments: responses.shift() } } }));
  const stdout = output();
  const set = ["settings", "set", "demo"];
  for (const flags of [
    ["--max-file-bytes=model", "--earlier-files=send"],
    ["--max-file-bytes=model", "--earlier-files=send"],
    ["--max-file-bytes=100", "--earlier-files=omit"],
    ["--max-file-bytes=100", "--earlier-files=omit"],
    ["--max-file-bytes=100", "--earlier-files=omit"],
  ]) {
    await expect(main([...set, ...flags])).rejects.toThrow(/^LittleDB did not confirm the attachment settings\.$/);
  }
  expect(requests.map(({ method }) => method)).toEqual(Array(5).fill("PATCH"));
  expect(stdout()).toBe("");
});

test("file settings reject malformed flags before making any request", async () => {
  const { requests } = await service(() => ({ body: {} }));
  const set = ["settings", "set", "demo"];
  for (const value of ["0", "-1", "1.5", "1e3", "0x10", "Infinity", "9007199254740993", "9".repeat(400)]) {
    await expect(main([...set, `--max-file-bytes=${value}`])).rejects.toThrow(/^Use --max-file-bytes with an exactly representable positive integer or model\.$/);
  }
  await expect(main([...set, "--earlier-files", "keep"])).rejects.toThrow(/^Use --earlier-files send or omit\.$/);
  for (const flags of [["--max-file-bytes"], ["--earlier-files="], ["--earlier-files=send", "--earlier-files=omit"], ["--max-file-bytes=1", "--branch=preview"]]) {
    await expect(main([...set, ...flags])).rejects.toThrow(/^Usage: littledb settings set <agent>[^\n]*$/);
  }
  expect(requests).toEqual([]);
});

test("settings show rejects malformed roles without printing the response", async () => {
  const { requests } = await service(() => ({ body: { memoryKeys: {}, memoryRoles: ["invalid role"] } }));
  const stdout = output();
  await expect(main(["settings", "show", "demo"])).rejects.toThrow("invalid connection memory roles");
  expect(stdout()).toBe("");
  expect(requests).toHaveLength(1);
});

test.each([
  ["params-refresh-url", "paramsRefreshUrl", "parameter refresh"],
  ["turn-callback-url", "turnCallbackUrl", "turn callback"],
])("settings set, show and clear a branch's %s", async (flag, setting, name) => {
  const url = "https://developer.fixture.invalid/hook";
  const { requests } = await service((_path, body, method) => ({
    body: { agent: { name: "demo" }, memoryKeys: {}, [setting]: method === "PATCH" ? body[setting] : url },
  }));
  const stdout = output();
  await main(["settings", "show", "demo", "--branch", "preview"]);
  expect(JSON.parse(stdout())[setting]).toBe(url);
  await main(["settings", "set", "demo", "--branch", "preview", `--${flag}`, url]);
  await main(["settings", "set", "demo", "--branch", "preview", `--clear-${flag}`]);
  expect(stdout()).toContain(`Connection ${name} URL saved.`);
  expect(stdout()).toContain(`Connection ${name} URL cleared.`);
  const path = "/v1/agents/demo/settings?branch=preview";
  expect(requests).toEqual([
    { method: "GET", path, body: undefined },
    { method: "PATCH", path, body: { [setting]: url } },
    { method: "PATCH", path, body: { [setting]: null } },
  ]);
});

test("refresh URL settings reject malformed addresses and flags before a request", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const url = "https://developer.fixture.invalid/refresh";
  for (const flags of [
    ["--params-refresh-url"],
    ["--params-refresh-url", "http://developer.fixture.invalid/refresh"],
    ["--params-refresh-url", "https://user@developer.fixture.example/refresh"],
    ["--params-refresh-url", url + "#anchor"],
    ["--params-refresh-url", url, "--clear-params-refresh-url"],
    ["--params-refresh-url", url, "--params-refresh-url", url],
    ["--clear-params-refresh-url=true"],
    ["--clear-params-refresh-url", "--memory-keys", "{}"],
    ["--turn-callback-url", "http://developer.fixture.invalid/acted"],
    ["--turn-callback-url", url, "--params-refresh-url", url],
  ]) await expect(main(["settings", "set", "demo", ...flags])).rejects.toThrow();
  await expect(main(["settings", "show", "demo", "--clear-params-refresh-url"])).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

test("agent test parameters replace, show and clear through settings", async () => {
  const initial = { previous: true };
  const replacement = { filters: ["recent", null], locale: "en" };
  let fixture: Record<string, unknown> | undefined = initial;
  const { requests } = await service((_path, body, method) => {
    if (method === "PATCH") {
      fixture = body.testParams ?? undefined;
      return { body: { settings: fixture === undefined ? {} : { testParams: fixture } } };
    }
    return { body: { agent: { name: "demo" }, memoryKeys: {}, testParams: fixture } };
  });
  const stdout = output();
  const show = ["settings", "show", "demo"];
  const set = ["settings", "set", "demo"];
  await main(show);
  await main([...set, "--test-params", JSON.stringify(replacement)]);
  await main(show);
  await main([...set, "--test-params={}"]);
  await main(show);
  await main([...set, "--clear-test-params"]);
  await main([...set, "--clear-test-params"]);
  await main(show);
  // Settings show also lists the agent's attachment settings, here at their defaults.
  const attachments = defaultAttachmentLabels;
  expect(stdout()).toBe([
    JSON.stringify({ memoryKeys: {}, memoryRoles: null, ...attachments, testParams: initial }, null, 2),
    "Agent test parameters saved.",
    JSON.stringify({ memoryKeys: {}, memoryRoles: null, ...attachments, testParams: replacement }, null, 2),
    "Agent test parameters saved.",
    JSON.stringify({ memoryKeys: {}, memoryRoles: null, ...attachments, testParams: {} }, null, 2),
    "Agent test parameters cleared.",
    "Agent test parameters cleared.",
    JSON.stringify({ memoryKeys: {}, memoryRoles: null, ...attachments }, null, 2),
    "",
  ].join("\n"));
  const path = "/v1/agents/demo/settings";
  expect(requests).toEqual([
    { method: "GET", path, body: undefined },
    { method: "PATCH", path, body: { testParams: replacement } },
    { method: "GET", path, body: undefined },
    { method: "PATCH", path, body: { testParams: {} } },
    { method: "GET", path, body: undefined },
    { method: "PATCH", path, body: { testParams: null } },
    { method: "PATCH", path, body: { testParams: null } },
    { method: "GET", path, body: undefined },
  ]);
});

test("branch settings show omits agent test parameters", async () => {
  const { requests } = await service(() => ({ body: { memoryKeys: {}, testParams: { locale: "en" } } }));
  const stdout = output();
  await main(["settings", "show", "demo", "--branch", "preview"]);
  expect(JSON.parse(stdout())).toEqual({ memoryKeys: {}, memoryRoles: null, ...defaultAttachmentLabels });
  expect(requests).toEqual([{ method: "GET", path: "/v1/agents/demo/settings?branch=preview", body: undefined }]);
});

test("agent test parameter flags reject conflicting or invalid inputs without a request", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const set = ["settings", "set", "demo"];
  for (const value of ["{", "null", "true", '"fixture"', "[]", '{"nested":[1e999]}']) {
    await expect(main([...set, "--test-params", value])).rejects.toThrow("--test-params needs a JSON object");
  }
  for (const flags of [
    ["--test-params"], ["--test-params={}", "--clear-test-params"], ["--test-params={}", "--test-params={}"],
    ["--clear-test-params=true"], ["--clear-test-params", "true"], ["--clear-test-params", "--clear-test-params"],
    ["--clear-test-params", "--memory-keys", "{}"], ["--test-params={}", "--users", "signed"],
  ]) await expect(main([...set, ...flags])).rejects.toThrow();
  for (const flag of ["--test-params={}", "--clear-test-params"]) {
    await expect(main([...set, flag, "--branch=preview"])).rejects.toThrow("Test parameters belong to the agent");
    await expect(main(["settings", "show", "demo", flag])).rejects.toThrow();
  }
  expect(fetch).not.toHaveBeenCalled();
});

test("agent test parameter writes report denied or unconfirmed results without a fallback request", async () => {
  const url = "https://control.fixture.invalid";
  vi.stubEnv("LITTLEDB_URL", url);
  vi.stubEnv("LITTLEDB_AGENTS_URL", "https://agents.fixture.invalid");
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_synthetic_project_write");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(Response.json({ error: "fixture diagnostic" }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ settings: { testParams: { before: true } } }))
    .mockResolvedValueOnce(Response.json({}));
  const stdout = output();
  const set = ["settings", "set", "demo"];
  await expect(main([...set, "--test-params={}"])).rejects.toThrow("LittleDB returned HTTP 403. Check that your credential has project write permission.");
  await expect(main([...set, "--test-params={}"])).rejects.toThrow("LittleDB did not confirm the agent test parameters.");
  await expect(main([...set, "--clear-test-params"])).rejects.toThrow("LittleDB did not confirm the agent test parameters.");
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch).toHaveBeenLastCalledWith(`${url}/v1/agents/demo/settings`, {
    method: "PATCH", body: '{"testParams":null}', redirect: "error",
    headers: { authorization: "Bearer ldb_synthetic_project_write", "content-type": "application/json" },
  });
  expect(stdout()).toBe("");
});

test("settings show displays reported agent access and selected connection memory only", async () => {
  const agent = { name: "demo", users: "signed", allowedOrigins: [], limits: { maxSteps: 25, internal: "private" }, secret: "private" };
  const { requests } = await service(() => ({ body: { agent, memoryKeys: {}, memoryRoles: [], secrets: ["private"] } }));
  const stdout = output();
  await main(["settings", "show", "demo", "--branch", "preview"]);
  expect(JSON.parse(stdout())).toEqual({ memoryKeys: {}, memoryRoles: [], users: "signed", allowedOrigins: [], limits: { maxSteps: 25 }, ...defaultAttachmentLabels });
  expect(requests).toEqual([{ method: "GET", path: "/v1/agents/demo/settings?branch=preview", body: undefined }]);
});

test("automatic request saving sends and reports only its per-agent boolean", async () => {
  let enabled = false;
  const { url, requests } = await service((_path, body, method) => {
    if (method === "PATCH") {
      enabled = (body as { saveAutomaticRequests: boolean }).saveAutomaticRequests;
      return { body: { settings: { saveAutomaticRequests: enabled } } };
    }
    return { body: { agent: { name: "demo", saveAutomaticRequests: enabled }, memoryKeys: {} } };
  });
  vi.stubEnv("LITTLEDB_URL", url);
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_synthetic_project_write");
  const stdout = output();
  for (const value of ["on", "off"]) {
    await main(["settings", "set", "demo", "--save-automatic-requests", value]);
    stdout();
    await main(["settings", "show", "demo"]);
    expect(stdout()).toContain(`"saveAutomaticRequests": ${value === "on"}`);
  }
  expect(requests.filter(request => request.method === "PATCH").map(request => request.body))
    .toEqual([{ saveAutomaticRequests: true }, { saveAutomaticRequests: false }]);
});

test("production access flags reject branch selection, other settings and invalid fields before requesting", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  for (const flags of [
    ["--branch", "preview", "--users", "signed"], ["--branch=production", "--users", "anonymous"],
    ["--scope", "branch:preview", "--users", "signed"], ["--users", "signed", "--memory-keys", "{}"],
    ["--users"], ["--users", "private"], ["--users=signed", "--users=anonymous"],
    ["--allowed-origins", '"*"'], ["--allowed-origins", '["https://fixture-user@example.com"]'],
    ["--allowed-origins", '["https://fixture.invalid/path"]'], ["--allowed-origins", '["ftp://fixture.invalid"]'],
    ["--limits", '{"maxSteps":0}'], ["--limits", '{"maxTurnSeconds":901}'], ["--limits", '{"turnsPerUserPerDay":1.5}'],
    ["--limits", '{"computeSecondsPerUserPerDay":1}'], ["--limits", '{"maxSteps":1,"__proto__":{}}'], ["--limits", "{}"],
  ]) await expect(main(["settings", "set", "demo", ...flags])).rejects.toThrow();
  await expect(main(["settings", "show", "demo", "--users=signed"])).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

test("production settings accept a step limit above 100 and confirm that clearing omits it", async () => {
  const url = "https://control.fixture.invalid";
  vi.stubEnv("LITTLEDB_URL", url);
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_synthetic_project_write");
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(Response.json({ settings: { limits: { maxSteps: 125 } } }))
    .mockResolvedValueOnce(Response.json({ settings: { limits: { maxTurnSeconds: 300 } } }))
    .mockResolvedValueOnce(Response.json({ settings: { limits: { maxSteps: 125 } } }));
  output();
  const set = ["settings", "set", "demo", "--limits"];
  await main([...set, '{"maxSteps":125}']);
  await main([...set, '{"maxSteps":null}']);
  await expect(main([...set, '{"maxSteps":null}'])).rejects.toThrow("did not confirm");
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { limits: { maxSteps: 125 } }, { limits: { maxSteps: null } }, { limits: { maxSteps: null } },
  ]);
});

test("production access settings report denials and unconfirmed effects without diagnostics or fallback", async () => {
  const url = "https://control.fixture.invalid";
  const savedKey = "ldbm_synthetic_signin";
  const configDir = join(home, ".config/littledb");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "config.json"), JSON.stringify({ url, key: savedKey, project: { slug: "fixture" }, scopes: ["read", "deploy"] }));
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(Response.json({ error: { message: "private diagnostic" } }, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ settings: { users: "anonymous", private: "private diagnostic" } }))
    .mockResolvedValueOnce(Response.json({ error: "private diagnostic" }, { status: 503 }));
  const stdout = output();
  const set = ["settings", "set", "demo", "--users=signed"];
  await expect(main(set)).rejects.toThrow(/^LittleDB returned HTTP 403\. Check that your credential has project write permission\.$/);
  const projectKey = "ldb_synthetic_project_write";
  vi.stubEnv("LITTLEDB_API_KEY", projectKey);
  await expect(main([...set, "--project", "other"])).rejects.toThrow("A project API key selects its own project");
  await expect(main(set)).rejects.toThrow(/^LittleDB did not confirm the production agent settings\. Check the current settings before retrying\.$/);
  await expect(main(set)).rejects.toThrow(/^LittleDB returned HTTP 503\. LittleDB did not confirm the production agent settings\. Check the current settings before retrying\.$/);
  expect(stdout()).toBe("");
  function request(key: string, project?: string) {
    return [`${url}/v1/agents/demo/settings`, {
      method: "PATCH", body: '{"users":"signed"}', redirect: "error",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...(project ? { "x-littledb-project": project } : {}) },
    }];
  }
  expect(fetch.mock.calls).toEqual([request(savedKey, "fixture"), request(projectKey), request(projectKey)]);
});

test("compiled CLI keeps improvement hints off JSON stdout and patches access through the production project route", async () => {
  const page = { traces: [], total: 0, nextOffset: null };
  const patch = { users: "signed", allowedOrigins: ["https://portal.fixture.invalid"], limits: { maxSteps: 100 } };
  const { url, requests } = await service((path, _body, _method, headers) => {
    if (path === "/v1/review/traces?subject=harness%3Ademo" && headers.authorization === "Bearer ldbm_synthetic_signin") return { body: page };
    if (path === "/v1/agents/demo/settings" && headers.authorization === "Bearer ldbm_synthetic_manage" && headers["x-littledb-project"] === "fixture") {
      return { body: { settings: { ...patch, limits: { ...patch.limits, maxTurnSeconds: 300 } } } };
    }
    return { status: 403, body: { error: "private diagnostic" } };
  });
  const configDir = join(home, ".config/littledb");
  await mkdir(configDir, { recursive: true });
  await writeFile(join(configDir, "config.json"), JSON.stringify({ url, key: "ldbm_synthetic_signin", project: { slug: "fixture" }, scopes: ["read", "deploy"] }));
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], {
    env: { HOME: home, LITTLEDB_URL: url, LITTLEDB_AGENTS_URL: "http://127.0.0.1:1", LITTLEDB_MANAGEMENT_KEY: "ldbm_synthetic_manage" },
    timeout: 10_000,
  });
  const traces = ["reviews", "traces", "--subject", "harness:demo"];
  const { stdout, stderr } = await run(...traces, "--json");
  expect(JSON.parse(stdout)).toEqual(page);
  expect(stderr).toBe("Searched production only. Use --environment any to search all environments.\n");
  expect((await run("reviews", "traces", "--help")).stdout).toContain("--environment production|trial|experiment|any");
  await expect(run(...traces, "--environment", "development")).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("--environment production|trial|experiment|any") });
  const set = ["settings", "set", "demo", "--users", patch.users, "--allowed-origins", JSON.stringify(patch.allowedOrigins), "--limits", JSON.stringify(patch.limits), "--project", "fixture"];
  expect((await run(...set)).stdout).toBe("Production agent settings saved.\n");
  await expect(run(...set, "--branch", "preview")).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("production only") });
  expect(requests).toEqual([
    { method: "GET", path: "/v1/review/traces?subject=harness%3Ademo", body: undefined },
    { method: "PATCH", path: "/v1/agents/demo/settings", body: patch },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("settings and test-user reject malformed arguments without requests", async () => {
  const { requests } = await service(() => ({ body: {} }));
  await expect(main(["settings", "set", "patient", "--memory-keys", "[]"])).rejects.toThrow("JSON object");
  await expect(main(["settings", "show", "patient", "--branch", "wrong/branch"])).rejects.toThrow("must name a branch");
  await expect(main(["settings", "show", ".."])).rejects.toThrow("Invalid agent name");
  await expect(main(["settings", "show", "demo", "--branch"])).rejects.toThrow("branch");
  await expect(main(["settings", "show", "demo", "--branch", "one", "--branch=two"])).rejects.toThrow("branch");
  await expect(main(["test-user", "patient", "--name"])).rejects.toThrow("needs a display name");
  expect(requests).toEqual([]);
});

test("the built CLI edits only layer access and sends the planned agent role fields to the selected branch", async () => {
  const layer = { id: "msp_team", personal: false, access: { roles: [], signedIn: "write", anyone: "write" } };
  const access = {
    roles: [{ role: "executive", level: "write" }, { role: "staff", level: "suggest" }],
    signedIn: "read", anyone: "none",
  };
  const roles = ["staff", "team.lead"];
  const connection = "lc_preview";
  const token = { user: "u:littledb-test:cli", token: "synthetic-test-token", connection, expiresAt: "2026-12-15T00:10:00Z" };
  const { url, requests } = await service((path, body, method, headers) => {
    if (headers.authorization !== "Bearer ldbm_synthetic_test" || headers["x-littledb-project"] !== "fixture")
      return { status: 403, body: {} };
    if (path === "/v1/memory/layers/msp_team") return { body: { layer: method === "GET" ? layer : { ...layer, ...body } } };
    if (path === "/v1/agents/demo/settings?branch=preview") {
      return { body: body.memoryRoles === null ? { agent: { name: "demo" } } : { memoryRoles: roles } };
    }
    if (path === "/v1/agents/demo") return { body: { agent: { branches: [{ name: "preview", connection }] } } };
    if (path === "/v1/agents/demo/test-user") return { body: token };
    return { status: 404, body: {} };
  });
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], {
    env: { HOME: home, LITTLEDB_URL: url, LITTLEDB_AGENTS_URL: url, LITTLEDB_PROJECT: "fixture", LITTLEDB_MANAGEMENT_KEY: "ldbm_synthetic_test" },
    timeout: 10_000,
  });
  const edit = await run("memory", "layer", "set", layer.id, "--role", "executive=write", "--role", "staff=suggest",
    "--signed-in", "read", "--anyone", "none");
  expect(JSON.parse(edit.stdout).layer.access).toEqual(access);
  const settings = await run("settings", "set", "demo", "--memory-roles", roles.join(","), "--branch", "preview");
  expect(settings.stdout).toBe("Connection memory roles saved.\n");
  const clear = await run("settings", "set", "demo", "--clear-memory-roles", "--branch", "preview");
  expect(clear.stdout).toBe("Fixed connection memory roles cleared.\n");
  await expect(run("settings", "set", "demo", "--memory-roles", "staff", "--clear-memory-roles"))
    .rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("--clear-memory-roles") });
  expect((await run("settings", "--help")).stdout).toContain("settings set <agent> --clear-memory-roles [--branch <b>]");
  const tester = await run("test-user", "demo", "--branch", "preview", "--roles=staff,team.lead", "--groups", '{"team":"demo"}', "--name", "Tester");
  expect(JSON.parse(tester.stdout)).toEqual(token);
  await expect(run("memory", "changes", "approve", "mchg_demo")).rejects.toMatchObject({ code: 1, stdout: "" });
  expect(requests).toEqual([
    { method: "GET", path: "/v1/memory/layers/msp_team", body: undefined },
    { method: "PATCH", path: "/v1/memory/layers/msp_team", body: { access } },
    { method: "PATCH", path: "/v1/agents/demo/settings?branch=preview", body: { memoryRoles: roles } },
    { method: "PATCH", path: "/v1/agents/demo/settings?branch=preview", body: { memoryRoles: null } },
    { method: "GET", path: "/v1/agents/demo", body: undefined },
    { method: "POST", path: "/v1/agents/demo/test-user", body: { connection, roles, keys: { team: "demo" }, name: "Tester" } },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("only an explicit clear sends null, including for an agent named like a project setting", async () => {
  const { requests } = await service((_path, body) => ({ body }));
  const stdout = output();
  const args = ["settings", "set", "reviewer-schedule"];
  await main([...args, "--memory-keys", "{}"]);
  await main([...args, "--clear-memory-roles"]);
  expect(requests).toEqual([
    { method: "PATCH", path: "/v1/agents/reviewer-schedule/settings", body: { memoryKeys: {} } },
    { method: "PATCH", path: "/v1/agents/reviewer-schedule/settings", body: { memoryRoles: null } },
  ]);
  expect(stdout()).toContain("Fixed connection memory roles cleared.");
});

test.each([
  { body: { agent: { name: "demo" }, memoryRoles: [] }, status: 200 },
  { body: { agent: { name: "demo" }, memoryRoles: ["staff"] }, status: 200 },
  { body: { agent: { name: "other" }, memoryRoles: null }, status: 200 },
  { body: {}, status: 200 },
  { body: { error: "Forbidden" }, status: 403 },
])("clearing refuses fixed lists, unconfirmed replies and denials without retrying (%#)", async reply => {
  const { requests } = await service(() => reply);
  const stdout = output();
  await expect(main(["settings", "set", "demo", "--branch=dev", "--clear-memory-roles"]))
    .rejects.toThrow(reply.status === 403 ? "403" : "did not confirm");
  expect(stdout()).toBe("");
  expect(requests).toEqual([{
    method: "PATCH", path: "/v1/agents/demo/settings?branch=dev", body: { memoryRoles: null },
  }]);
});

test("clear-memory-roles takes no value or other setting and requires an unambiguous target", async () => {
  const { requests } = await service(() => ({ body: {} }));
  const clear = "--clear-memory-roles";
  for (const args of [
    [clear, "--memory-roles", "staff"], [clear, "--memory-keys", "{}"], [clear, clear],
    [clear, "--branch"], [clear, "--branch", "bad/branch"], [clear, "--branch", "dev", "--branch=other"],
    [clear + "=false"], [clear + "=true"], [clear, "false"],
  ]) await expect(main(["settings", "set", "demo", ...args])).rejects.toThrow();
  await expect(main(["settings", "show", "demo", clear])).rejects.toThrow();
  await expect(main(["test-user", "demo", clear])).rejects.toThrow();
  expect(requests).toEqual([]);
});

test("planned production role options accept long lists and keep project setting names usable as agents", async () => {
  const roles = ["a".repeat(63), ...Array.from({ length: 100 }, (_, index) => `0team._-${index}`)];
  const { requests } = await service(path => ({ body: path.endsWith("/test-user")
    ? { token: "synthetic-test-token", connection: "lc_production" } : { memoryRoles: [...roles].reverse() } }));
  output();
  await main(["settings", "set", "reviewer-schedule", `--memory-roles=${roles.join(",")}`]);
  await main(["test-user", "demo", "--roles", roles.join(",")]);
  expect(requests).toEqual([
    { method: "PATCH", path: "/v1/agents/reviewer-schedule/settings", body: { memoryRoles: roles } },
    { method: "POST", path: "/v1/agents/demo/test-user", body: { roles } },
  ]);
});

test("role commands never retry without roles, change the target or claim an unconfirmed save", async () => {
  const { requests } = await service(path => path.endsWith("/test-user")
    ? { status: 403, body: { error: "Forbidden" } }
    : path.endsWith("/demo") ? { body: { agent: { branches: [] } } }
    : { body: path.includes("?") ? { memoryRoles: ["other"] } : { memoryKeys: {} } });
  const stdout = output();
  for (const args of [[], ["--branch", "preview"]])
    await expect(main(["settings", "set", "demo", "--memory-roles", "staff", ...args])).rejects.toThrow("did not confirm");
  await expect(main(["test-user", "demo", "--branch", "absent", "--roles", "staff"])).rejects.toThrow("No matching branch");
  await expect(main(["test-user", "demo", "--roles", "staff"])).rejects.toThrow("403");
  expect(requests.map(({ method }) => method)).toEqual(["PATCH", "PATCH", "GET", "POST"]);
  expect(stdout()).toBe("");
});

test("test-user never prints a tester credential returned for another branch", async () => {
  const { requests } = await service(path => ({ body: path.endsWith("/test-user")
    ? { token: "synthetic-test-token", connection: "lc_other" }
    : { agent: { branches: [{ name: "preview", connection: "lc_preview" }] } } }));
  const stdout = output();
  await expect(main(["test-user", "demo", "--roles", "staff", "--branch", "preview"])).rejects.toThrow("selected connection");
  expect(requests).toHaveLength(2);
  expect(stdout()).toBe("");
});

test("role arguments are explicit, unique, valid and confined to settings and test-user", async () => {
  const { requests } = await service(() => ({ body: {} }));
  for (const args of [["settings", "set", "demo", "--memory-roles"], ["test-user", "demo", "--roles"]]) {
    for (const flags of [
      [], [""], ["staff,"], ["a,,b"], ["a,a"], ["Staff"], ["a".repeat(64)], ["a, b"], ["staff", "--branch"],
      ["staff", "--branch", "a", "--branch=b"], ["staff", "--project="], ["a", args.at(-1)!, "b"],
    ]) await expect(main([...args, ...flags])).rejects.toThrow();
  }
  for (const args of [
    ["settings", "set", "demo", "--memory-keys", "{}", "--memory-roles", "staff"],
    ["settings", "show", "demo", "--memory-roles", "staff"], ["test-user", "..", "--roles", "staff"],
    ["test-user", "demo", "--memory-roles", "staff"], ["chat", "demo", "--roles", "executive"],
  ]) await expect(main(args)).rejects.toThrow();
  expect(requests).toEqual([]);
});

test("the built agents code-editing command reads the control API and prints its JSON", async () => {
  const states = {
    support: { eligible: true, configured: { mode: "propose" }, effective: { mode: "off" }, canChange: false, canWiden: false },
    reviewer: { eligible: false, reason: "system" },
    archived: { eligible: false, reason: "not_managed" },
  };
  const pathFor = (agent: string) => `/v1/subjects/harness%3A${agent}/code-editing`;
  const key = "ldbm_synthetic_test";
  const { url, requests } = await service((path, _body, _method, headers) => {
    if (headers.authorization !== `Bearer ${key}` || headers["x-littledb-project"] !== "fixture") {
      return { status: 403, body: { error: { message: "Expected the synthetic project login" } } };
    }
    const match = Object.entries(states).find(([agent]) => path === pathFor(agent));
    return match ? { body: match[1] } : { status: 404, body: { error: { message: "Subject not found" } } };
  });
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const run = (agent: string) => promisify(execFile)(process.execPath, [cli, "agents", "code-editing", agent, "--project", "fixture"], {
    env: { HOME: home, LITTLEDB_URL: url, LITTLEDB_MANAGEMENT_KEY: key },
    timeout: 10_000,
  });
  for (const [agent, state] of Object.entries(states)) {
    const { stdout, stderr } = await run(agent);
    expect(JSON.parse(stdout)).toEqual(state);
    expect(stderr).toBe("");
  }
  await expect(run("missing")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("LittleDB 404: Subject not found") });
  expect(requests).toEqual([...Object.keys(states), "missing"].map((agent) => ({
    path: pathFor(agent), method: "GET", body: undefined,
  })));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("agents code-editing rejects invalid arguments before sending a request", async () => {
  const { requests } = await service(() => ({ body: {} }));
  await expect(main(["agents", "code-editing"])).rejects.toThrow("code-editing <agent>");
  await expect(main(["agents", "code-editing", "support", "--enable"])).rejects.toThrow("code-editing <agent>");
  await expect(main(["agents", "code-editing", "support", "off"])).rejects.toThrow("code-editing <agent>");
  await expect(main(["agents", "code-editing", "../support"])).rejects.toThrow("Invalid agent name.");
  const run = (...args: string[]) => main(["agents", "code-editing", "support", ...args]);
  await expect(run("--mode", "automatic", "--password", "unsupported")).rejects.toThrow("code-editing <agent>");
  for (const flags of [
    ["--mode"], ["--mode", "other"], ["--mode", "off", "--mode", "propose"],
    ["--mode="], ["--mode", "propose", "--surface", "tool"], ["--mode", "propose", "--tool", "lookup"], ["--mode", "off", "--project"],
  ]) await expect(run(...flags)).rejects.toThrow();
  expect(requests).toEqual([]);
});

test("built agents code-editing sends the mode alone with the terminal login", async () => {
  const path = "/v1/subjects/harness%3Asupport/code-editing";
  const { url, requests } = await service((_path, body, _method, headers) => {
    fixtureProject(headers, "fixture-project");
    return { body: { configured: body, effective: { mode: "off" } } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, {});
  const modes = ["propose", "automatic", "off"];
  for (const mode of modes) {
    const { stdout, stderr } = await cli("agents", "code-editing", "support", "--mode", mode, "--project", "fixture-project");
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual({ configured: { mode }, effective: { mode: "off" } });
  }
  expect(requests).toEqual(modes.map(mode => ({ path, method: "PUT", body: { mode } })));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("agents code-editing shows a refusal and does not retry the write", async () => {
  const cases = [
    { status: 403, code: "owner_required", message: "Denied.", expected: /project owner must sign in/i },
    { status: 400, code: "invalid", message: "LittleDB doesn't run this agent from its folder.", expected: /doesn't run this agent from its folder/ },
  ];
  let index = 0;
  const { requests } = await service(() => {
    const { status, code, message } = cases[index++]!;
    return { status, body: { error: { code, message } } };
  });
  for (const { expected } of cases) {
    await expect(main(["agents", "code-editing", "support", "--mode", "propose"])).rejects.toThrow(expected);
  }
  expect(requests.map(({ method, body }) => [method, body])).toEqual(cases.map(() => ["PUT", { mode: "propose" }]));
});

function contextCli(url: string, credentials: NodeJS.ProcessEnv = {
  LITTLEDB_MANAGEMENT_KEY: "ldbm_synthetic_test", LITTLEDB_PROJECT: "fixture",
}) {
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  return (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], {
    env: { HOME: home, LITTLEDB_URL: url, ...credentials },
    timeout: 10_000,
  });
}

async function saveParityLogin(url: string) {
  await mkdir(join(home, ".config/littledb"), { recursive: true });
  await writeFile(join(home, ".config/littledb/config.json"), JSON.stringify({
    url, agentsUrl: "https://agents.fixture.invalid", key: "ldbm_terminal_fixture", project: { slug: "signed-in" },
  }));
}

function fixtureProject(headers: IncomingHttpHeaders, project: string) {
  expect(headers.authorization).toBe("Bearer ldbm_terminal_fixture");
  expect(headers["x-littledb-project"]).toBe(project);
}

const personalOrigin = "https://personal.fixture.invalid";
const workspaceProject = { id: "prj_synthetic", slug: "signed-in", name: "Synthetic" };
const syntheticTime = "2026-01-01T00:00:00.000Z";
const syntheticSession = { id: "chat_example", projectId: workspaceProject.id, title: "Synthetic", mode: "ask",
  status: "idle", rev: 2, stopRequested: false, unread: false, waiting: 0, model: null, costUsd: 0,
  createdAt: syntheticTime, updatedAt: syntheticTime };
const syntheticChat = { session: syntheticSession, queued: [], items: [] };
const chatPath = "/v1/assistant/sessions/chat_example";

const syntheticFix = {
  issue: { id: "iss_sample", number: 42, title: "Missing greeting", state: "fixing" },
  agent: { id: "agt_sample", slug: "desk", name: "Desk" }, expected: "Say hello. See https://example.invalid/@desk.",
  steps: [
    { id: "rule", state: "skipped", detail: null },
    { id: "issue", state: "done", detail: "#42 Missing greeting" },
    { id: "eval", state: "done", detail: "Agrees with both marks." },
    { id: "review", state: "done", detail: "Proposed a change." },
    { id: "test", state: "done", detail: "Passed its tests." },
  ],
  evaluator: { id: "eval_sample", name: "Greeting" },
  change: { id: "prp_sample", title: "Say hello", status: "passed" },
  state: "needs_you", review_id: "rev_sample", started_at: syntheticTime, started_by_name: "Ada",
};

const deskLookup = { method: "GET", path: "/v1/fixes?subject=harness%3Adesk" };

test("built fix checks the agent and sends the page context using the same saved sign-in", async () => {
  const text = "  Missing greeting.\nPlease say hello.  ";
  const { url, requests } = await service((path, _body, _method, headers) => {
    fixtureProject(headers, "selected");
    if (path === deskLookup.path) return { body: { fixes: [] } };
    return { status: 201, body: running };
  });
  await saveParityLogin(url);
  const link = url + "/ask/@desk/chat_example";
  const running = { ...syntheticChat, session: { ...syntheticSession, status: "running", url: link } };
  const cli = contextCli(url);
  const args = ["fix", text, "--agent", "desk", "--project", "selected", "--no-wait"];
  expect(JSON.parse((await cli(...args, "--json")).stdout)).toEqual(running);
  const send = { method: "POST", path: "/v1/assistant/sessions", body: { message: {
    text, context: { page: "subject", subject: "harness:desk", says: "This agent does something wrong." },
  } } };
  expect(requests).toEqual([deskLookup, send]);
  expect((await cli(...args)).stdout).toBe("chat_example  ask  running  Synthetic\nLittleDB is reading the chats. Go on here: " + link + "\n");
  expect(requests).toEqual([deskLookup, send, deskLookup, send]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([
  { status: "waiting", waiting: [{ tool: "propose_change" }, { tool: "start_fix" }], next: "Mark the replies and start the fix: " },
  { status: "waiting", waiting: [{ tool: "propose_change" }], next: "Answer it here: " },
  { status: "idle", waiting: [], next: "Continue here: " },
])("built fix follows Ask to $status and leaves the verdict in the browser", async ({ status, waiting, next }) => {
  const { url, requests } = await service((path, _body, _method, headers) => {
    fixtureProject(headers, "fixture");
    if (path === deskLookup.path) return { body: { fixes: [] } };
    if (path === chatPath + "/stream") return { body: { rev: 3, status, stopRequested: false, staleAt: null, live: null } };
    if (path === chatPath) return { body: finished };
    return { status: 201, body: running };
  });
  await saveParityLogin(url);
  const link = url + "/ask/@desk/chat_example";
  const running = { ...syntheticChat, session: { ...syntheticSession, status: "running", url: url + "/ask" } };
  const finished = { ...syntheticChat, session: { ...syntheticSession, rev: 3, status, waiting: waiting.length, url: link },
    items: [{ kind: "assistant", at: syntheticTime, text: "Which replies are wrong?", seq: 1, extra: true }], waiting };
  const cli = contextCli(url);
  const args = ["fix", "Wrong greeting", "--agent", "desk"];
  const reply = status === "waiting" ? "" : "Reply 1\n";
  expect((await cli(...args)).stdout).toBe("chat_example\nWhich replies are wrong?\n" + reply + next + link + "\n");
  expect(JSON.parse((await cli(...args, "--json")).stdout)).toEqual(finished);
  const turn = [deskLookup, { method: "POST", path: "/v1/assistant/sessions" },
    { method: "GET", path: chatPath + "/stream" }, { method: "GET", path: chatPath }];
  expect(requests.map(({ method, path }) => ({ method, path }))).toEqual([...turn, ...turn]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([
  { status: 404, body: { error: { code: "not_found", message: "Harness or workflow not found" } }, error: 'No agent "missing" in this project.' },
  { status: 404, body: { error: { code: "not_found", message: "Harness or workflow not found." } }, error: 'No agent "missing" in this project.' },
  { status: 404, body: { error: { code: "not_found", message: "Project not found." } }, error: "LittleDB API returned HTTP 404." },
  { status: 503, body: { error: { message: "private" } }, error: "LittleDB API returned HTTP 503." },
  { status: 200, body: { fixes: null }, error: "LittleDB returned an unexpected response." },
])("fix preflight stops before any POST on $error", async ({ status, body, error }) => {
  const { url, requests } = await service((_path, _body, _method, headers) => {
    fixtureProject(headers, "signed-in");
    return { status, body };
  });
  await saveParityLogin(url);
  await expect(contextCli(url, {})("fix", "Wrong greeting", "--agent", "missing", "--no-wait")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: "Error: " + error + "\n",
  });
  expect(requests).toEqual([{ method: "GET", path: "/v1/fixes?subject=harness%3Amissing" }]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("fix uses a generic answer link for missing or malformed waiting cards", async () => {
  await saveParityLogin(personalOrigin);
  const stdout = output();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const url = personalOrigin + "/ask";
  const cards = [undefined, null, { tool: "start_fix" }, [], [null, "start_fix", {}, { tool: "START_FIX" }, { tool: "start_fix " }]];
  for (const waiting of cards) {
    fetch.mockResolvedValueOnce(Response.json({ fixes: [] }))
      .mockResolvedValueOnce(Response.json({ ...syntheticChat, waiting, session: { ...syntheticSession, status: "waiting", waiting: 1, url } }));
    await main(["fix", "Wrong greeting", "--agent", "desk"]);
  }
  expect(stdout()).toBe(("chat_example\nAnswer it here: " + url + "\n").repeat(cards.length));
});

test("fix --no-wait uses the card prompt if Ask already needs an answer", async () => {
  await saveParityLogin(personalOrigin);
  const stdout = output();
  const url = personalOrigin + "/ask";
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ fixes: [] }))
    .mockResolvedValueOnce(Response.json({ ...syntheticChat, waiting: [null, { tool: "start_fix" }],
      session: { ...syntheticSession, status: "waiting", waiting: 1, url } }));
  await main(["fix", "Wrong greeting", "--agent", "desk", "--no-wait"]);
  expect(stdout()).toBe("chat_example  ask  waiting  Synthetic\nMark the replies and start the fix: " + url + "\n");
});

const chatLimit = "Three chats are already working. Wait for one to finish, or stop one.";
test.each([["fix", "Wrong greeting", "--agent", "desk"], ["ask", "Question"]])(
  "the built %s command shows the known chat limit and hides arbitrary conflicts", async (...args) => {
    let message = chatLimit;
    const { url, requests } = await service(path => path === deskLookup.path ? { body: { fixes: [] } }
      : { status: 409, body: { error: { code: "too_many_running", message } } });
    await saveParityLogin(url);
    const cli = contextCli(url);
    await expect(cli(...args)).rejects.toMatchObject({
      code: 1, stdout: "", stderr: "Error: LittleDB API returned HTTP 409 (too_many_running). " + chatLimit + "\n",
    });
    message += " Private details.";
    await expect(cli(...args)).rejects.toMatchObject({ code: 1, stdout: "", stderr: "Error: LittleDB API returned HTTP 409.\n" });
    expect(requests.filter(r => r.method === "POST").map(r => r.path)).toEqual(["/v1/assistant/sessions", "/v1/assistant/sessions"]);
  }, CLI_OR_BUNDLE_TEST_TIMEOUT_MS,
);

test("ordinary Ask keeps its generic waiting prompt", async () => {
  await saveParityLogin(personalOrigin);
  const stdout = output();
  vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({
    ...syntheticChat, session: { ...syntheticSession, status: "waiting", waiting: 1 },
  }));
  await main(["ask", "Question"]);
  expect(stdout()).toBe("chat_example\nA response is needed in the LittleDB app.\n");
});

test("built fix status, list and check use the project key and retain all JSON fields", async () => {
  const page = { fixes: [syntheticFix, { ...syntheticFix, agent: null, change: null, state: "working" }] };
  const { url, requests } = await service((path, _body, _method, headers) => {
    expect(headers.authorization).toBe("Bearer ldb_project_fixture");
    expect(headers["x-littledb-project"]).toBeUndefined();
    if (path.endsWith("/check")) return { body: { ok: true } };
    return { body: path.startsWith("/v1/fixes/") ? { fix: syntheticFix } : page };
  });
  const cli = contextCli(url, { LITTLEDB_API_KEY: "ldb_project_fixture", LITTLEDB_PROJECT: "ambient" });
  await expect(cli("fix", "status", "42", "--project", "other")).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("A project API key selects its own project"),
  });
  const status = (await cli("fix", "status", "42")).stdout;
  expect(status.trim().split("\n")).toEqual([
    "#42 Missing greeting", "skipped  rule", "done  issue  #42 Missing greeting",
    "done  eval  Agrees with both marks.", "done  review  Proposed a change.", "done  test  Passed its tests.",
    "prp_sample  Say hello", expect.stringContaining("littledb proposals approve prp_sample"),
  ]);
  const list = (await cli("fix", "list", "--agent", "desk")).stdout;
  expect(list.trim().split("\n")).toEqual([expect.stringMatching(/#42.*Missing greeting.*desk.*needs_you/), expect.stringMatching(/#42.*working/)]);
  expect((await cli("fix", "check", "iss_sample")).stdout).toMatch(/eval/i);
  expect(JSON.parse((await cli("fix", "status", "iss_sample", "--json")).stdout)).toEqual({ fix: syntheticFix });
  expect(JSON.parse((await cli("fix", "list", "--json")).stdout)).toEqual(page);
  expect(JSON.parse((await cli("fix", "check", "42", "--json")).stdout)).toEqual({ ok: true });
  expect(requests).toEqual([
    { method: "GET", path: "/v1/fixes/42" }, { method: "GET", path: "/v1/fixes?subject=harness%3Adesk" },
    { method: "POST", path: "/v1/fixes/iss_sample/check" }, { method: "GET", path: "/v1/fixes/iss_sample" },
    { method: "GET", path: "/v1/fixes" }, { method: "POST", path: "/v1/fixes/42/check" },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("built fix review posts once per request with the selected project or a project key", async () => {
  const result = { ok: true, extra: "retained" };
  const { url, requests } = await service((path, _body, _method, headers) => {
    if (path === "/v1/fixes/42/review") {
      expect(headers.authorization).toBe("Bearer ldb_project_fixture");
      expect(headers["x-littledb-project"]).toBeUndefined();
    } else fixtureProject(headers, "selected");
    return { body: result };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, { LITTLEDB_API_KEY: "ldb_project_fixture", LITTLEDB_PROJECT: "ambient" });
  await expect(cli("fix", "review", "42", "--project", "other")).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining("A project API key selects its own project"),
  });
  expect((await cli("fix", "review", "42")).stdout).toBe("Started the review again. littledb fix status 42\n");
  const selected = contextCli(url, {});
  expect((await selected("fix", "review", "7", "--project", "selected")).stdout)
    .toBe("Started the review again. littledb fix status 7 --project selected\n");
  expect(JSON.parse((await selected("fix", "review", "iss_sample", "--project", "selected", "--json")).stdout)).toEqual(result);
  expect(requests).toEqual([
    { method: "POST", path: "/v1/fixes/42/review" },
    { method: "POST", path: "/v1/fixes/7/review" },
    { method: "POST", path: "/v1/fixes/iss_sample/review" },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([
  [404, "not_found", "Nobody started a fix of issue #42 from Ask."],
  [409, "conflict", "A fix of issue #42 is already running."],
  [503, "unavailable", "No model key is configured. Set LITTLEDB_ANTHROPIC_API_KEY, LITTLEDB_DEEPSEEK_API_KEY, or LITTLEDB_OPENAI_API_KEY/LITTLEDB_OPENAI_BASE_URL. Or review with your own agent through the reviewer API."],
  [403, "forbidden", 'This needs the "write" permission.'],
] as const)("built fix review shows the public HTTP %i refusal once", async (status, code, message) => {
  const { url, requests } = await service(() => ({
    status, body: { error: { code, message, details: [{ message: "Private details." }] } },
  }));
  const cli = contextCli(url, { LITTLEDB_API_KEY: "ldb_read_fixture" });
  await expect(cli("fix", "review", "iss_sample", "--json")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: "Error: LittleDB " + status + ": " + message + "\n",
  });
  expect(requests).toEqual([{ method: "POST", path: "/v1/fixes/iss_sample/review" }]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("fix review redacts credentials and hides untrusted or malformed responses", async () => {
  let response: { status: number; body: unknown };
  const { requests } = await service(() => response);
  const message = "Unavailable for ldbm_synthetic_test at https://user:password@fixture.invalid.";
  response = { status: 503, body: { error: { code: "unavailable", message } } };
  await expect(main(["fix", "review", "42"])).rejects.toMatchObject({
    message: "LittleDB 503: Unavailable for [redacted] at https://***@fixture.invalid.",
  });
  const privateText = "Private details.";
  const cases = [
    { error: { code: "internal", message: privateText } },
    { error: { code: "not_found", message: privateText } },
    { error: { code: "conflict", message: [privateText] } },
    { error: { code: "conflict", message: "Issue #42 is clo\u0000sed." } },
    Buffer.from(JSON.stringify({ error: { code: "conflict", message: privateText } })),
    Buffer.from("<html>" + privateText),
    { error: { code: "conflict", message: "Issue #42 is closed.\n" + privateText } },
    { error: { message: privateText } },
    { error: privateText },
    { details: privateText },
    null,
  ];
  for (const body of cases) {
    response = { status: 409, body };
    await expect(main(["fix", "review", "42", "--json"])).rejects.toMatchObject({
      message: "LittleDB API returned HTTP 409.",
    });
  }
  response = { status: 200, body: { ok: false } };
  await expect(main(["fix", "review", "42"])).rejects.toThrow("LittleDB returned an unexpected response.");
  expect(requests).toHaveLength(cases.length + 2);
});

test("fix status describes each outcome for the selected project even without a change", async () => {
  const stdout = output();
  let state = "working";
  await service((_path, _body, _method, headers) => {
    expect(headers["x-littledb-project"]).toBe("selected");
    return { body: { fix: { ...syntheticFix, change: null, state } } };
  });
  for (const [value, next] of [["working", /still working/i], ["live", /live/i], ["ended", /ended/i]] as const) {
    state = value;
    await main(["fix", "status", "42", "--project", "selected"]);
    expect(stdout().trim().split("\n").at(-1)).toMatch(next);
  }
});

test("fix status explains a missing fix and check reports an active check without retrying", async () => {
  const { requests } = await service(path => ({ status: path.endsWith("/check") ? 409 : 404, body: { error: { message: "Private details" } } }));
  await expect(main(["fix", "status", "42"])).rejects.toThrow("Nobody started a fix for this issue.");
  await expect(main(["fix", "check", "42"])).rejects.toThrow(/409.*eval/i);
  expect(requests).toHaveLength(2);
});

test("fix refuses missing, malformed or foreign links on creation and after following", async () => {
  await saveParityLogin(personalOrigin);
  const stdout = output();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const args = ["fix", "Wrong greeting", "--agent", "desk"];
  for (const url of [undefined, "bad", "https://other.invalid/ask", personalOrigin + "@other.invalid", "https://user@personal.fixture.invalid/ask"]) {
    fetch.mockResolvedValueOnce(Response.json({ fixes: [] }))
      .mockResolvedValueOnce(Response.json({ ...syntheticChat, session: { ...syntheticSession, url } }));
    await expect(main([...args, "--no-wait"])).rejects.toThrow(/signed-in LittleDB origin/);
  }
  fetch.mockResolvedValueOnce(Response.json({ fixes: [] }))
    .mockResolvedValueOnce(Response.json({ ...syntheticChat, session: { ...syntheticSession, status: "running", url: personalOrigin + "/ask" } }))
    .mockResolvedValueOnce(Response.json({ rev: 3, status: "idle", stopRequested: false, staleAt: null, live: null }))
    .mockResolvedValueOnce(Response.json({ ...syntheticChat, session: { ...syntheticSession, url: "https://other.invalid" } }));
  await expect(main([...args, "--json"])).rejects.toThrow(/signed-in LittleDB origin/);
  expect(stdout()).toBe("");
});

test("fix help and invalid requests never submit a message, a verdict or an approval", async () => {
  const stdout = output();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  await main(["fix", "--help"]);
  for (const command of ["fix status", "fix list", "fix check", "fix review <issue> [--project <slug>] [--json]", "--agent", "--no-wait", "--json"]) expect(stdout()).toContain(command);
  for (const args of [["bad"], ["  ", "--agent", "desk"], ["bad", "--agent", "../x"], ["list", "--no-wait"],
    ["review"], ["review", "../42"], ["review", "42", "--no-wait"], ["review", "42", "--agent", "desk"],
    ["check", "../42"], ["status"], ["start", "chat_example"], ["mark", "chat_example"], ["approve", "prp_sample"],
    ["bad", "--agent", "desk", "--start"]]) await expect(main(["fix", ...args])).rejects.toThrow(/littledb fix/);
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_project_fixture");
  await expect(main(["fix", "bad", "--agent", "desk"])).rejects.toThrow(/login/);
  expect(fetch).not.toHaveBeenCalled();
});

test("personal commands select the saved origin, use the right scope and return only response fields", async () => {
  await saveParityLogin(personalOrigin);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_ambient_ignored");
  const stdout = output();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const counts = { needs: 0, updates: 1, done: 0 };
  const projects = [{ ...workspaceProject, counts: { agents: 1, workflows: 0, activeIssues: 0, waiting: 0, liveTrials: 0 } }];
  const view = { id: "view_example", name: "Mine", filters: { owner: "me" }, mine: true, shared: false, can_edit: true,
    position: 0, created_at: syntheticTime, updated_at: syntheticTime };
  const ok = { ok: true };
  const cases: { args: string[]; method: string; path: string; body?: unknown; reply: object; project?: string }[] = [
    { args: ["inbox", "--tab", "updates", "--limit", "2", "--cursor", "a/b"], method: "GET",
      path: "/v1/org/inbox?tab=updates&limit=2&cursor=a%2Fb", reply: { counts, items: [], nextCursor: "next" } },
    { args: ["inbox", "counts", "--scope", "all"], method: "GET", path: "/v1/org/inbox/counts?scope=all", reply: { counts } },
    ...(["read", "unread", "archive", "restore"] as const).map(action => ({
      args: ["inbox", action, "issue:x", "issue:y"], method: "POST", path: "/v1/org/inbox/state", reply: ok,
      body: { ids: ["issue:x", "issue:y"], ...(["read", "unread"].includes(action) ? { read: action === "read" } : { archived: action === "archive" }) },
    })),
    { args: ["inbox", "read-all", "--tab", "updates"], method: "POST", path: "/v1/org/inbox/read-all",
      body: { tab: "updates", scope: "mine" }, reply: { updated: 1 } },
    { args: ["views"], method: "GET", path: "/v1/org/views", reply: { views: [view] } },
    { args: ["views", "create", "Mine", "--filters", '{"owner":"me"}'], method: "POST", path: "/v1/org/views",
      body: { name: "Mine", filters: view.filters }, reply: { view } },
    { args: ["views", "update", view.id, "--shared", "--position", "2"], method: "PATCH", path: "/v1/org/views/view_example",
      body: { shared: true, position: 2 }, reply: { view: { ...view, shared: true, position: 2 } } },
    { args: ["views", "issues", view.id, "--q", "a&b"], method: "GET", path: "/v1/org/issues?view=view_example&q=a%26b",
      reply: { issues: [], nextCursor: null } },
    { args: ["views", "issues", "--for", "person"], method: "GET", path: "/v1/org/issues?for=person", reply: { issues: [{ id: "iss_example", number: 4,
      project: workspaceProject, title: "Wrong hours", severity: "high", state: "open", tags: [], runs: 2, users: 2, for: "person" }], nextCursor: null } },
    { args: ["views", "counts"], method: "GET", path: "/v1/org/views/project-counts", reply: { projects } },
    { args: ["views", "counts", "--project", "sample"], method: "GET", path: "/v1/views/project-counts", project: "sample", reply: { projects } },
    { args: ["views", "remove", view.id], method: "DELETE", path: "/v1/org/views/view_example", reply: ok },
    { args: ["ask", "list", "--q", "title", "--limit", "4"], method: "GET", path: "/v1/assistant/sessions?limit=4&q=title", reply: { sessions: [] } },
    { args: ["ask", "create", "--mode", "plan"], method: "POST", path: "/v1/assistant/sessions", body: { mode: "plan" }, reply: syntheticChat },
    { args: ["ask", "chat_example", "More", "--no-wait", "--project", "sample"], method: "POST", path: chatPath + "/messages",
      project: "sample", body: { text: "More" }, reply: syntheticChat },
    { args: ["ask", "show", "chat_example"], method: "GET", path: chatPath, reply: syntheticChat },
    { args: ["ask", "update", "chat_example", "--title", "New"], method: "PATCH", path: chatPath, body: { title: "New" }, reply: syntheticChat },
    { args: ["ask", "stop", "chat_example"], method: "POST", path: chatPath + "/stop", reply: syntheticChat },
    { args: ["ask", "seen", "chat_example"], method: "POST", path: chatPath + "/seen", reply: ok },
    { args: ["ask", "rate", "chat_example", "0", "up"], method: "POST", path: chatPath + "/ratings", body: { seq: 0, thumbs: "up" },
      reply: { seq: 0, thumbs: null } },
    { args: ["ask", "ratings", "chat_example"], method: "GET", path: chatPath + "/ratings", reply: { ratings: [{ seq: 0, thumbs: "down" }] } },
    { args: ["ask", "remove", "chat_example"], method: "DELETE", path: chatPath, reply: ok },
  ];
  for (const { args, method, path, project, body, reply } of cases) {
    const start = stdout().length;
    fetch.mockClear().mockResolvedValueOnce(Response.json({ ...reply, privateField: "not for output" }));
    await main([...args, "--json"]);
    expect(fetch, path).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(personalOrigin + path);
    expect(init).toMatchObject({ method, redirect: "manual" });
    const headers = new Headers(init!.headers);
    expect(headers.get("authorization")).toBe("Bearer ldbm_terminal_fixture");
    expect(headers.get("x-littledb-project")).toBe(project ?? (args[0] === "ask" ? "signed-in" : null));
    expect(init!.body && JSON.parse(String(init!.body))).toEqual(body);
    expect(JSON.parse(stdout().slice(start))).toEqual(reply);
  }
});

test("personal Ask streams advancing frames once, then reconciles the saved answer and sequence", async () => {
  await saveParityLogin(personalOrigin);
  const stdout = output();
  const running = { ...syntheticChat, session: { ...syntheticSession, status: "running" } };
  const frame = (seq: number, text: string) => Response.json({ status: "running", rev: 3, stopRequested: false, staleAt: null,
    live: { step: 1, seq, startedAt: syntheticTime, text, thinking: "never print" } });
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(Response.json(running))
    .mockResolvedValueOnce(frame(2, "Par"))
    .mockResolvedValueOnce(frame(1, "Late"))
    .mockResolvedValueOnce(frame(3, "Partial"))
    .mockResolvedValueOnce(Response.json({ rev: 4, status: "idle", stopRequested: false, staleAt: null, live: null }))
    .mockResolvedValueOnce(Response.json({ ...syntheticChat, session: { ...syntheticSession, rev: 4 },
      items: [{ kind: "assistant", seq: 5, text: "Partial answer.", at: syntheticTime }] }));
  await main(["ask", "Synthetic prompt"]);
  expect(fetch.mock.calls.map(([url]) => String(url).slice(personalOrigin.length))).toEqual([
    "/v1/assistant/sessions", ...Array(4).fill(chatPath + "/stream"), chatPath,
  ]);
  expect(JSON.parse(String(fetch.mock.calls[0]![1]!.body))).toEqual({ message: { text: "Synthetic prompt" } });
  expect(stdout()).toBe("chat_example\nPartial answer.\nReply 5\n");
});

test("personal Ask follows a running chat to a waiting state without reading or answering cards", async () => {
  await saveParityLogin(personalOrigin);
  const stdout = output();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(Response.json({ ...syntheticChat, session: { ...syntheticSession, status: "running" } }))
    .mockResolvedValueOnce(Response.json({ rev: 4, status: "waiting", stopRequested: false, staleAt: null, live: null }))
    .mockResolvedValueOnce(Response.json({ ...syntheticChat, session: { ...syntheticSession, status: "waiting", waiting: 1, rev: 4 },
      waiting: [{ preview: "never print" }] }));
  await main(["ask", "stream", "chat_example", "--json"]);
  expect(JSON.parse(stdout()).session.waiting).toBe(1);
  expect(stdout()).not.toContain("never print");
  expect(fetch.mock.calls.map(([url, init]) => [String(url), init!.method])).toEqual(
    [chatPath, chatPath + "/stream", chatPath].map(path => [personalOrigin + path, "GET"]));
});

test.each([
  { error: "The model provider refused the key. (401)", reason: "The model provider refused the key. (401)" },
  { error: "\x1bThe model to\u009bok too long to answer.\r\n\u2028", reason: "The model took too long to answer." },
  { error: "A reason that this version of the CLI has never seen.", reason: "A reason that this version of the CLI has never seen." },
  { error: " \n", reason: null },
  { error: null, reason: null },
  { error: undefined, reason: null },
])("personal Ask prints the reason LittleDB gives for a failed turn ($error)", async ({ error, reason }) => {
  await saveParityLogin(personalOrigin);
  const stdout = output();
  const failed = { ...syntheticChat, session: { ...syntheticSession, status: "failed", error }, memoryNote: "private-marker" };
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(Response.json(failed)).mockResolvedValueOnce(Response.json(failed));
  const message = reason ? "The Ask turn failed: " + reason : "The Ask turn failed. Check the conversation in LittleDB.";
  await expect(main(["ask", "Synthetic prompt"])).rejects.toMatchObject({ message });
  expect(stdout()).toBe("chat_example\n");
  const start = stdout().length;
  await expect(main(["ask", "stream", "chat_example", "--json"])).rejects.toMatchObject({ message });
  // Printing removes terminal control codes that JSON leaves unescaped.
  expect(JSON.parse(stdout().slice(start)).session.error).toBe(error && error.replace("\u009b", ""));
  expect(stdout()).not.toContain("private-marker");
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("the built CLI publishes by slug and reports a failed Ask turn with exit code 1 offline", async () => {
  await saveParityLogin(personalOrigin);
  const preload = join(home, "offline.mjs");
  const session = { ...syntheticSession, status: "failed", error: "Something went wrong in LittleDB." };
  await writeFile(preload, `
    let lookedUp = false;
    globalThis.fetch = async (url, init) => {
      if (url.origin !== "${personalOrigin}" || init.headers["x-littledb-project"] !== "signed-in") throw new Error();
      if (url.pathname === "/v1/memory/layers" && init.method === "GET" && !lookedUp) {
        lookedUp = true;
        return Response.json({ layers: [{ slug: "company", id: "msp_demo" }] });
      }
      if (url.pathname === "/v1/memory/layers/msp_demo/publish" && init.method === "POST" && lookedUp) {
        return Response.json({ ok: true });
      }
      if (url.pathname === "${chatPath}" && init.method === "GET") {
        return Response.json({ session: ${JSON.stringify(session)}, items: [], queued: [] });
      }
      throw new Error("Unexpected request");
    };
  `);
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const run = (...args: string[]) => promisify(execFile)(process.execPath, ["--import", preload, cli, ...args], {
    env: { HOME: home }, timeout: 10000,
  });
  expect((await run("memory", "layer", "publish", "company")).stdout).toBe('{"ok":true}\n');
  await expect(run("ask", "stream", "chat_example")).rejects.toMatchObject({
    code: 1, stdout: "chat_example\n", stderr: expect.stringContaining("The Ask turn failed: Something went wrong in LittleDB."),
  });
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("personal Ask reports the pending decision conflict without echoing private errors or retrying", async () => {
  await saveParityLogin(personalOrigin);
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"))
    .mockResolvedValueOnce(Response.json({ error: { code: "conflict", message: "Respond to pending actions in the app first." } }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ error: { code: "conflict", message: "Synthetic private message" } }, { status: 409 }));
  await expect(main(["ask", "stop", "chat_example"])).rejects.toThrow("Respond to pending actions in the app first.");
  await expect(main(["ask", "chat_example", "New message"])).rejects.toThrow(/^LittleDB API returned HTTP 409\.$/);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("personal commands run through the built executable with an in-memory transport", async () => {
  await saveParityLogin(personalOrigin);
  const preload = join(home, "offline.mjs");
  await writeFile(preload, `
    globalThis.fetch = async (url, init) => {
      if (url.href !== "${personalOrigin}/v1/assistant/sessions" || init.method !== "GET" ||
          init.headers["x-littledb-project"] !== "signed-in" || init.headers.authorization !== "Bearer ldbm_terminal_fixture") {
        throw new Error("Unexpected request");
      }
      return Response.json({ sessions: [${JSON.stringify(syntheticSession)}] });
    };
  `);
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", preload, cli, "ask", "list"], {
    env: { HOME: home }, timeout: 10000,
  });
  expect(stdout).toBe("chat_example  ask  idle  Synthetic\n");
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("personal help, invalid arguments, attempted approval and mismatched origins never send requests", async () => {
  await saveParityLogin(personalOrigin);
  const stdout = output();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  for (const group of ["inbox", "views", "ask"]) {
    await main([group, "--help"]);
    expect(stdout()).toContain("littledb " + group);
  }
  for (const args of [
    ["inbox", "read-all"], ["inbox", "read", "bad"], ["inbox", "--limit", "101"], ["inbox", "--scope", "other"],
    ["views", "create", "Name", "--filters", '{"bogus":"hidden"}'], ["views", "remove", ".."],
    ["views", "update", "view_example"], ["views", "update", "view_example", "--shared", "--private"],
    ["ask", "rate", "chat_example", "-1", "up"], ["ask", "rate", "chat_example", "3", "bad"],
    ["ask", "decide", "chat_example"], ["ask", "approve", "chat_example"], ["ask", "create", "--mode", "auto"],
    ["ask", "send", ""], ["ask", "show", "chat_../x"], ["ask", "chat_example"], ["ask", "list", "--limit", "1", "--limit", "2"],
  ]) await expect(main(args)).rejects.toThrow(/littledb/);
  vi.stubEnv("LITTLEDB_URL", "https://other.invalid");
  await expect(main(["ask", "Do not send"])).rejects.toThrow("different LittleDB origin");
  expect(fetch).not.toHaveBeenCalled();
});

test("the built CLI changes only the reviewer schedule with the saved project login", async () => {
  const schedules = ["off", "runs", "daily", "weekly"];
  const { url, requests } = await service((_path, body, _method, headers) => {
    fixtureProject(headers, "fixture-project");
    const reviewer = { maxCostUsd: 3, maxRequestBytes: 800_000, schedule: body.reviewer.schedule };
    return { body: { ok: true, settings: { reviewer } } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url);
  for (const schedule of schedules) {
    const { stdout, stderr } = await cli("settings", "set", "reviewer-schedule", schedule, "--project", "fixture-project");
    expect(stdout).toBe(`Reviewer schedule is ${schedule} for fixture-project.\n`);
    expect(stderr).toBe("");
  }
  expect(requests).toEqual(schedules.map(schedule => ({
    path: "/v1/settings", method: "PATCH", body: { reviewer: { schedule } },
  })));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("a rule or skill for one person is used at once or waits, and nothing else about the reviewer changes", async () => {
  const { url, requests } = await service((_path, body) => ({ body: { ok: true, settings: { reviewer: { schedule: "runs", ...body.reviewer } } } }));
  await saveParityLogin(url);
  const print = output();
  await main(["settings", "set", "personal-additions", "ask", "--project", "fixture-project"]);
  await main(["settings", "set", "personal-additions", "live", "--project", "fixture-project"]);
  expect(requests).toEqual(["ask", "live"].map(personalAdditions => ({ path: "/v1/settings", method: "PATCH", body: { reviewer: { personalAdditions } } })));
  expect(print()).toBe("A rule or skill that a review writes for one person waits for a yes in fixture-project.\n" +
    "A rule or skill that a review writes for one person is used at once in fixture-project.\n");
  await expect(main(["settings", "set", "personal-additions", "off"])).rejects.toThrow("personal-additions live|ask");
});

test("reviewer schedule rejects ambiguous settings and does not shadow an agent's memory keys", async () => {
  const memoryKeys = { team: "fixture" };
  const { requests } = await service(() => ({ body: { memoryKeys } }));
  const command = ["settings", "set", "reviewer-schedule"];
  for (const args of [[], ["monthly"], ["runs", "--branch", "preview"], ["off", "--key", "synthetic"],
    ["weekly", "--project"], ["daily", "--project", "one", "--project=two"], ["off", "--memory-keys", "{}"]]) {
    await expect(main([...command, ...args])).rejects.toThrow("reviewer-schedule off|runs|daily|weekly");
  }
  await expect(main([...command, "runs"])).rejects.toThrow("login");
  output();
  await main([...command, "--memory-keys", JSON.stringify(memoryKeys)]);
  expect(requests).toEqual([{ path: "/v1/agents/reviewer-schedule/settings", method: "PATCH", body: { memoryKeys } }]);
});

test("the built CLI edits stored review fields at each scope and shows effective values and sources", async () => {
  const defaults = { afterRuns: 50, afterFailedRuns: 5, cooldownHours: 6 };
  const projectVersion = "c".repeat(64), agentVersion = "d".repeat(64);
  const project = { instructions: "Preserve.", review: { afterRuns: 90 } };
  const override = { goal: { text: "Keep." }, review: { afterFailedRuns: 0 } };
  const effectivePolicy = { review: { ...defaults, ...project.review } };
  const { url, requests } = await service((path, _body, method, headers) => {
    fixtureProject(headers, "fixture-project");
    if (method === "PATCH") return { body: { ok: true } };
    return { body: path === "/v1/settings"
      ? { settings: { policy: project }, defaults: { policy: { review: defaults } }, effectivePolicy, policyVersion: projectVersion }
      : { subject: { id: "sub_123" }, policy: { review: { ...effectivePolicy.review, ...override.review } },
          policyOverride: override, projectPolicy: project, policyVersion: agentVersion } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url);
  const selected = ["--project", "fixture-project"];
  const agent = ["--agent", "support", ...selected];
  const { stdout } = await cli("policy", "show", ...selected);
  expect(stdout).toContain("review.afterRuns (project) = 90");
  expect(stdout).toContain("review.afterFailedRuns (default) = 5");
  expect(stdout).toContain("review.cooldownHours (default) = 6");
  const json = await cli("policy", "show", ...agent, "--json");
  expect(JSON.parse(json.stdout)).toEqual({
    policy: { review: { afterRuns: 90, afterFailedRuns: 0, cooldownHours: 6 } },
    sources: { "review.afterRuns": ["project"], "review.afterFailedRuns": ["agent"], "review.cooldownHours": ["default"] },
  });
  await cli("policy", "set", ...selected, "--review-after-failed-runs", "0", "--review-cooldown-hours", "0.25");
  await cli("policy", "set", ...agent, "--review-after-runs", "0", "--goal", "Updated.");
  await cli("policy", "set", ...agent, "--review-after-runs", "500000", "--review-cooldown-hours", "0");
  const get = (path: string) => ({ path, method: "GET", body: undefined });
  const settings = get("/v1/settings"), subject = get("/v1/subjects/harness:support");
  expect(requests).toEqual([
    settings, subject,
    settings, { method: "PATCH", path: "/v1/settings", body: { expectedPolicyVersion: projectVersion,
      policy: { ...project, review: { afterRuns: 90, afterFailedRuns: 0, cooldownHours: 0.25 } } } },
    subject, { method: "PATCH", path: "/v1/subjects/sub_123", body: { expectedPolicyVersion: agentVersion,
      policy: { goal: { text: "Updated." }, review: { afterFailedRuns: 0, afterRuns: 0 } } } },
    subject, { method: "PATCH", path: "/v1/subjects/sub_123", body: { expectedPolicyVersion: agentVersion,
      policy: { ...override, review: { afterFailedRuns: 0, afterRuns: 500000, cooldownHours: 0 } } } },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("policy keep sends only the acknowledgment to the saved origin for the selected project", async () => {
  const url = "https://policy.fixture.invalid";
  await saveParityLogin(url);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_ambient_ignored");
  const stdout = output();
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({
    ok: true, settings: { rulesChosenAt: 1797957000000, policy: { autonomy: { mode: "off" } } },
  }));

  await main(["policy", "keep"]);
  await main(["policy", "keep", "--project", "fixture-project"]);

  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [index, project] of ["signed-in", "fixture-project"].entries()) {
    const [target, init] = fetch.mock.calls[index]!;
    const headers = new Headers(init?.headers);
    expect(String(target)).toBe(`${url}/v1/settings`);
    expect(init).toMatchObject({ method: "PATCH", body: '{"rulesChosenAt":true}', redirect: "error" });
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("x-littledb-project")).toBe(project);
    expect(headers.get("authorization")).toBe("Bearer ldbm_terminal_fixture");
  }
  expect(stdout()).toBe("Current project rules kept.\n".repeat(2));
});

test("policy keep requires a saved login and rejects extra scope or edit arguments before requesting", async () => {
  const url = "https://policy.fixture.invalid";
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const args = ["policy", "keep"];
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_ambient_ignored");
  await expect(main(args)).rejects.toThrow("Run littledb login");
  await saveParityLogin(url);
  for (const flags of [
    ["extra"], ["--agent", "support"], ["--trial", "off"], ["--goal", "Change rules"], ["--json"],
    ["--project", "one", "--project", "two"],
  ]) {
    await expect(main([...args, ...flags])).rejects.toThrow("Usage");
  }
  await expect(main([...args, "--project="])).rejects.toThrow("valid project slug");
  const stdout = output();
  await main([...args, "--help"]);
  expect(stdout()).toContain("policy keep [--project <slug>]");
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  { status: 401, message: "Terminal sign-in expired." },
  { status: 403, message: "This needs an admin." },
  { status: 404, message: "Project not found." },
])("policy keep propagates a $status refusal without retrying", async ({ status, message }) => {
  await saveParityLogin("https://policy.fixture.invalid");
  const stdout = output();
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ error: { message } }, { status }));

  await expect(main(["policy", "keep"])).rejects.toThrow(`LittleDB ${status}: ${message}`);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(stdout()).toBe("");
});

test("policy keep refuses to report success without a confirmed timestamp", async () => {
  await saveParityLogin("https://policy.fixture.invalid");
  const stdout = output();
  const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  const malformed = [null, true, "1797957000000", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1];
  const responses = [
    null,
    { ok: true, settings: { policy: {} } },
    { ok: false, settings: { rulesChosenAt: 1797957000000 } },
    ...malformed.map(rulesChosenAt => ({ ok: true, settings: { rulesChosenAt } })),
  ];

  for (const reply of responses) {
    fetch.mockResolvedValueOnce(Response.json(reply));
    await expect(main(["policy", "keep"])).rejects.toThrow("LittleDB did not confirm that it kept the project rules.");
  }
  expect(fetch).toHaveBeenCalledTimes(responses.length);
  expect(stdout()).toBe("");
});

test("review policy leaves defaults and inherited project fields out of a new override", async () => {
  const review = { afterRuns: 50, afterFailedRuns: 5, cooldownHours: 6 };
  const policyVersion = "f".repeat(64);
  const { url, requests } = await service((path, _body, method, headers) => {
    fixtureProject(headers, "signed-in");
    if (method === "PATCH") return { body: { ok: true } };
    if (path === "/v1/settings") return { body: { settings: {}, effectivePolicy: { review }, policyVersion } };
    return { body: { subject: { id: "sub_321" }, policy: { review: { ...review, afterRuns: 120 } },
      projectPolicy: { review: { afterRuns: 120 } }, policyOverride: null, policyVersion } };
  });
  await saveParityLogin(url);
  vi.stubEnv("LITTLEDB_PROJECT", "signed-in");
  const stdout = output();
  await main(["policy", "show"]);
  expect(stdout()).toContain("review.afterRuns (default) = 50");
  await main(["policy", "set", "--review-after-runs", "120"]);
  await main(["policy", "set", "--agent", "support", "--review-after-failed-runs", "2"]);
  expect(requests.filter(r => r.method === "PATCH")).toEqual([
    { path: "/v1/settings", method: "PATCH", body: { policy: { review: { afterRuns: 120 } }, expectedPolicyVersion: policyVersion } },
    { path: "/v1/subjects/sub_321", method: "PATCH", body: { policy: { review: { afterFailedRuns: 2 } }, expectedPolicyVersion: policyVersion } },
  ]);
});

test("review policy rejects invalid numbers and show edits before making requests", async () => {
  const { url, requests } = await service(() => ({ body: {} }));
  await saveParityLogin(url);
  for (const arg of ["--review-after-runs=1.5", "--review-after-failed-runs=-1", "--review-after-runs=9007199254740992",
    "--review-cooldown-hours=", "--review-cooldown-hours=-0.5", "--review-cooldown-hours=Infinity", "--review-after-failed-runs=0x10"]) {
    await expect(main(["policy", "set", arg])).rejects.toThrow("nonnegative");
  }
  await expect(main(["policy", "set", "--review-after-runs", "0", "--review-after-runs=4"])).rejects.toThrow("Usage");
  await expect(main(["policy", "set", "--review-after-runs", "0", "--project=a", "--project=b"])).rejects.toThrow("Usage");
  await expect(main(["policy", "show", "--review-after-runs", "0"])).rejects.toThrow("Usage");
  await expect(main(["policy", "set", "--review-cooldown-hours"])).rejects.toThrow("Usage");
  expect(requests).toEqual([]);
});

test("the built CLI reports review permission failures, missing support and conflicts without retry", async () => {
  const policyVersion = "e".repeat(64);
  let supported = false;
  let status = 403;
  const { url, requests } = await service((_path, _body, method, headers) => {
    fixtureProject(headers, "signed-in");
    const effectivePolicy = supported ? { review: { afterRuns: 50, afterFailedRuns: 5, cooldownHours: 6 } } : {};
    if (method === "GET") return { body: { settings: {}, policyVersion, effectivePolicy } };
    if (status === 200) return { body: { ok: true, settings: { reviewer: { schedule: "off" } } } };
    return { status, body: { error: { message: status === 409 ? "Policy changed." : "Admin required." } } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, {});
  const schedule = ["settings", "set", "reviewer-schedule", "runs"];
  const policy = ["policy", "set", "--review-after-runs", "12"];
  const failure = (message: string) => ({ code: 1, stdout: "", stderr: expect.stringContaining(message) });
  await expect(cli(...schedule)).rejects.toMatchObject(failure("LittleDB 403: Admin required."));
  await expect(cli(...policy)).rejects.toMatchObject(failure("server version"));
  supported = true;
  await expect(cli(...policy)).rejects.toMatchObject(failure("LittleDB 403: Admin required."));
  status = 409;
  await expect(cli(...policy)).rejects.toMatchObject(failure("LittleDB 409: Policy changed."));
  status = 200;
  await expect(cli(...schedule)).rejects.toMatchObject(failure("did not confirm"));
  expect(requests.map(r => r.method)).toEqual(["PATCH", "GET", "GET", "PATCH", "GET", "PATCH", "PATCH"]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI shows effective policy and clearing an override restores project inheritance", async () => {
  const project = { goal: { text: "Project guiding goal.", metric: "precision" }, instructions: "Project instructions." };
  let override: { goal: { text: string }; instructions: string } | null = {
    goal: { text: "Keep answers short." }, instructions: "Agent instructions.",
  };
  const effectivePolicy = { ...project, autoPromote: "none" };
  const policy = { goal: { text: "Keep answers short.", metric: "precision" }, instructions: "Project instructions.\n\nAgent instructions.", autoPromote: "none" };
  const policyVersion = "a".repeat(64);
  const { url, requests } = await service((path, body, method, headers) => {
    fixtureProject(headers, "signed-in");
    if (method === "PATCH") {
      override = body.policy;
      return { body: { ok: true } };
    }
    return { body: path === "/v1/settings" ? { settings: { policy: project }, effectivePolicy } :
      { subject: { id: "sub_123" }, policy: override ? policy : effectivePolicy, policyOverride: override, projectPolicy: project, policyVersion } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, {});
  const projectOutput = await cli("policy", "show");
  expect(projectOutput.stdout).toContain('goal.metric (project) = "precision"');
  const agentOutput = await cli("policy", "show", "--agent", "support", "--json");
  expect(JSON.parse(agentOutput.stdout)).toEqual({ policy, sources: {
    "goal.text": ["agent"], "goal.metric": ["project"], instructions: ["project", "agent"], autoPromote: ["default"],
  } });
  const stdout = output();
  const agent = ["--agent", "support", "--project", "signed-in"];
  await main(["policy", "set", ...agent, "--clear-goal", "--clear-instructions"]);
  expect(requests[3]).toEqual({ path: "/v1/subjects/sub_123", method: "PATCH", body: { policy: null, expectedPolicyVersion: policyVersion } });
  expect(override).toBeNull();
  const beforeShow = stdout().length;
  await main(["policy", "show", ...agent, "--json"]);
  expect(JSON.parse(stdout().slice(beforeShow))).toEqual({ policy: effectivePolicy, sources: {
    "goal.text": ["project"], "goal.metric": ["project"], instructions: ["project"], autoPromote: ["default"],
  } });
  expect(requests.map(request => request.path)).toEqual([
    "/v1/settings", "/v1/subjects/harness:support", "/v1/subjects/harness:support", "/v1/subjects/sub_123", "/v1/subjects/harness:support",
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI edits the UI policy fields and keeps all other stored fields", async () => {
  const existing = { goal: { text: "Prior goal", metric: "previous", maxCostRatio: 1.5, objective: "cost" },
    instructions: "Prior instructions", gates: { minScore: 0.8 }, futureSetting: { value: "preserve" } };
  const projectVersion = "a".repeat(64);
  const agentVersion = "b".repeat(64);
  const { url, requests } = await service((path, _body, method, headers) => {
    fixtureProject(headers, "signed-in");
    if (method === "PATCH") return { body: { ok: true } };
    return { body: path === "/v1/settings" ? { settings: { policy: existing }, policyVersion: projectVersion } :
      { subject: { id: "sub_123" }, policyOverride: existing, policyVersion: agentVersion } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, {});
  const file = join(home, "instructions.md");
  await writeFile(file, "Synthetic file instructions.\n");
  await cli("policy", "set", "--goal", "A better goal.", "--deciding-score", "precision", "--instructions", `@${file}`);
  const piped = cli("policy", "set", "--agent", "support", "--clear-goal", "--clear-deciding-score", "--instructions", "-");
  piped.child.stdin?.end("Synthetic piped instructions.\n");
  await piped;
  const stdout = output();
  await main(["policy", "set", "--clear-instructions", "--project", "signed-in"]);
  await main(["policy", "set", "--agent", "support", "--instructions", "Synthetic inline instructions.", "--project", "signed-in"]);
  expect(stdout()).toBe("Project policy saved.\nPolicy saved for support.\n");
  const { instructions: _instructions, ...cleared } = existing;
  expect(requests.filter(request => request.method === "PATCH")).toEqual([
    { method: "PATCH", path: "/v1/settings", body: {
      policy: { ...existing, goal: { ...existing.goal, text: "A better goal.", metric: "precision" }, instructions: "Synthetic file instructions.\n" },
      expectedPolicyVersion: projectVersion,
    } },
    { method: "PATCH", path: "/v1/subjects/sub_123", body: {
      policy: { ...existing, goal: { maxCostRatio: 1.5, objective: "cost" }, instructions: "Synthetic piped instructions.\n" },
      expectedPolicyVersion: agentVersion,
    } },
    { method: "PATCH", path: "/v1/settings", body: { policy: cleared, expectedPolicyVersion: projectVersion } },
    { method: "PATCH", path: "/v1/subjects/sub_123", body: {
      policy: { ...existing, instructions: "Synthetic inline instructions." }, expectedPolicyVersion: agentVersion,
    } },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI edits named outcome gates and trial settings without replacing other project fields", async () => {
  const existing = {
    goal: { metric: "precision" },
    gates: { minScore: 0.8, outcomes: [
      { name: "retained", margin: 0.01 }, { name: "resolved", margin: 0.06 }, { name: "unused-one" }, { name: "unused-two" },
    ] },
    evaluation: { repetitions: 3 }, trial: { maxHours: 72 },
  };
  const policyVersion = "a".repeat(64);
  let saved = existing;
  const { url, requests } = await service((_path, body, method, headers) => {
    fixtureProject(headers, "signed-in");
    if (method === "PATCH") {
      saved = body.policy;
      return { body: { ok: true } };
    }
    return { body: { settings: { policy: saved }, effectivePolicy: saved, policyVersion } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, {});
  await cli("policy", "set", "--outcome-gate", "resolved=0.02", "--outcome-gate", "verified",
    "--clear-outcome-gate", "unused-one", "--clear-outcome-gate", "unused-two",
    "--goal-outcome", "resolved", "--trial", "on", "--trial-min-runs", "50");
  const outcomes = [{ name: "retained", margin: 0.01 }, { name: "resolved", margin: 0.02 }, { name: "verified" }];
  expect(requests).toEqual([
    { method: "GET", path: "/v1/settings", body: undefined },
    { method: "PATCH", path: "/v1/settings", body: { expectedPolicyVersion: policyVersion, policy: {
      goal: { metric: "precision", outcome: "resolved" },
      gates: { minScore: 0.8, outcomes },
      evaluation: { repetitions: 3, trial: true }, trial: { maxHours: 72, minRuns: 50 },
    } } },
  ]);
  const { stdout } = await cli("policy", "show");
  expect(stdout).toContain(`gates.outcomes (project) = ${JSON.stringify(outcomes, null, 2)}`);
  const json = await cli("policy", "show", "--json");
  expect(JSON.parse(json.stdout)).toMatchObject({ policy: { gates: { outcomes } }, sources: { "gates.outcomes": ["project"] } });
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("agent outcome edits preserve inherited gates and can clear the last overridden gate", async () => {
  const project = { gates: { margin: 0.05, outcomes: [{ name: "inherited" }] }, evaluation: { trial: true } };
  const policyVersion = "b".repeat(64);
  let override = { goal: { metric: "precision" }, gates: { requireReview: true }, trial: { minRuns: 45 } };
  const { url, requests } = await service((_path, body, method) => {
    if (method === "PATCH") {
      override = body.policy;
      return { body: { ok: true } };
    }
    return { body: { subject: { id: "sub_123" }, policyOverride: override, projectPolicy: project, policyVersion } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, {});
  const agent = ["policy", "set", "--agent", "support"];
  await cli(...agent, "--outcome-gate", "resolved=0.01", "--goal-outcome", "resolved");
  await cli(...agent, "--outcome-gate", "resolved", "--clear-outcome-gate", "inherited");
  await cli(...agent, "--clear-outcome-gate", "resolved", "--clear-goal-outcome", "--trial", "off");
  expect(requests.filter(request => request.method === "PATCH")).toEqual([
    { method: "PATCH", path: "/v1/subjects/sub_123", body: { expectedPolicyVersion: policyVersion, policy: {
      goal: { metric: "precision", outcome: "resolved" },
      gates: { requireReview: true, outcomes: [{ name: "inherited" }, { name: "resolved", margin: 0.01 }] }, trial: { minRuns: 45 },
    } } },
    { method: "PATCH", path: "/v1/subjects/sub_123", body: { expectedPolicyVersion: policyVersion, policy: {
      goal: { metric: "precision", outcome: "resolved" },
      gates: { requireReview: true, outcomes: [{ name: "resolved" }] }, trial: { minRuns: 45 },
    } } },
    { method: "PATCH", path: "/v1/subjects/sub_123", body: { expectedPolicyVersion: policyVersion, policy: {
      goal: { metric: "precision" }, gates: { requireReview: true, outcomes: [] }, trial: { minRuns: 45 }, evaluation: { trial: false },
    } } },
  ]);
  expect(requests.filter(request => request.method === "GET").map(request => request.path)).toEqual(Array(3).fill("/v1/subjects/harness:support"));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("policy rejects invalid outcome and trial flags before reading policy", async () => {
  const { requests } = await service(() => ({ body: {} }));
  const args = ["policy", "set"];
  await expect(main([...args, "--goal-outcome", "resolved", "--clear-goal-outcome"])).rejects.toThrow("Choose either");
  await expect(main([...args, "--outcome-gate", "resolved", "--clear-outcome-gate", "resolved"])).rejects.toThrow("Choose either");
  await expect(main([...args, "--goal-outcome", " resolved"])).rejects.toThrow("outcome name");
  for (const gate of ["resolved=", "resolved=-1", "resolved=Infinity", "resolved=1.2oops"]) {
    await expect(main([...args, "--outcome-gate", gate])).rejects.toThrow("margin");
  }
  for (const runs of ["4", "5.5", "Infinity", "9007199254740992"]) {
    await expect(main([...args, "--trial-min-runs", runs])).rejects.toThrow("whole number of at least 5");
  }
  await expect(main([...args, "--trial", "true"])).rejects.toThrow("needs on or off");
  await expect(main(["policy", "show", "--trial", "on"])).rejects.toThrow("Usage:");
  expect(requests).toEqual([]);
});

test("policy edits fail closed on an old server, preserve stale-write errors and reject ambiguous arguments", async () => {
  let policyVersion: string | undefined;
  let status = 409;
  const { url, requests } = await service((_path, _body, method) =>
    method === "GET" ? { body: { settings: { policy: {} }, policyVersion } } :
      { status, body: { error: { message: status === 409 ? "The policy changed. Read it again before editing." : "This needs an admin." } } });
  await saveParityLogin(url);
  const args = ["policy", "set", "--goal", "Synthetic goal."];
  await expect(main([...args, "--clear-goal"])).rejects.toThrow("Choose either");
  await expect(main(["policy", "set", "--instructions", "@no-such-synthetic-file"])).rejects.toThrow("Could not read");
  await expect(main(["policy", "show", "--agent", "../fixture"])).rejects.toThrow("Invalid agent name.");
  await expect(main(args)).rejects.toThrow("did not supply a policy version");
  expect(requests.map(request => request.method)).toEqual(["GET"]);
  policyVersion = "a".repeat(64);
  await expect(main(args)).rejects.toThrow("LittleDB 409: The policy changed.");
  status = 403;
  await expect(main(args)).rejects.toThrow("LittleDB 403: This needs an admin.");
  expect(requests.map(request => request.method)).toEqual(["GET", "GET", "PATCH", "GET", "PATCH"]);
});

test("the built CLI promotes with the saved login and the current production pointer, with no stale retry", async () => {
  let stale = false;
  const { url, requests } = await service((_path, _body, method, headers) => {
    fixtureProject(headers, "fixture");
    if (method === "GET") return { body: { agent: { productionBranch: "main", production: { id: "dep_1" }, productionUrl: "https://fixture.invalid/c/current" } } };
    if (stale) return { status: 409, body: { error: { message: "Production changed. Refresh and try again." } } };
    return { body: { branch: { name: "main", deployment: { number: 2 }, production: true } } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, {});
  const args = ["promote", "support", "dev", "--project", "fixture"];
  expect((await cli(...args)).stdout).toContain("production URL: https://fixture.invalid/c/current");
  stale = true;
  await expect(cli(...args)).rejects.toMatchObject({ stderr: expect.stringContaining("LittleDB 409: Production changed.") });
  const expected = { productionBranch: "main", productionDeploymentId: "dep_1" };
  expect(requests).toEqual([false, true].flatMap(() => [
    { method: "GET", path: "/v1/agents/support", body: undefined },
    { method: "POST", path: "/v1/agents/support/promote", body: { from: "dev", expected } },
  ]));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI maps every sub-agent read to the project-scoped control API", async () => {
  const traceId = "fixture/trace?#";
  const runId = "child:run-1";
  const hash = `sha256:${"a".repeat(64)}`;
  const subjectId = "sub_00000000000000000000000000";
  const run = { traceId, runId, kind: "named", name: "Check", specHash: hash, costUsd: null, includedInParent: true };
  const counts = {
    runCount: 1,
    effortCounts: [{ effort: "low", runCount: 1 }],
    modelChosenByCounts: [{ modelFrom: "role", modelSelectedBy: "agent", runCount: 1 }],
    effortChosenByCounts: [{ effortFrom: "call", runCount: 1 }],
  };
  const tracePath = "/v1/traces/fixture%2Ftrace%3F%23/sub-agents";
  const subjectPath = "/v1/subjects/harness%3Asupport";
  const routes = [
    {
      args: ["agents", "sub-agents", "support", "--window", "30", "--sort", "count", "--limit", "1"],
      path: `${subjectPath}/sub-agents?window=30&sort=count&limit=1`,
      body: { summary: { turns: 1, turnsWithSubAgents: 1, costComplete: false }, named: [{ name: "Check", runCount: 1 }], workflows: [], inline: [], nextCursor: null },
    },
    {
      args: ["agents", "sub-agents", subjectId],
      path: `/v1/subjects/${subjectId}/sub-agents`,
      body: { summary: { turns: 0 }, named: [], workflows: [], inline: [], nextCursor: null },
    },
    {
      args: ["agents", "sub-agent-runs", "harness:support", "Check", "--limit", "2", "--cursor", "r+/="],
      path: `${subjectPath}/sub-agents/Check/runs?limit=2&cursor=r%2B%2F%3D`,
      body: { runs: [run], counts, nextCursor: null },
    },
    {
      args: ["agents", "sub-agent-runs", "support", "--one-off", hash],
      path: `${subjectPath}/sub-agents/inline/sha256%3A${"a".repeat(64)}/runs`,
      body: { runs: [{ ...run, kind: "inline", name: null }], nextCursor: null },
    },
    {
      args: ["traces", "sub-agents", traceId, "--limit", "1", "--cursor", "previous"],
      path: `${tracePath}?limit=1&cursor=previous`,
      body: { runs: [run], childCostUsd: 0.025, childCostComplete: false, nextCursor: null },
    },
    {
      args: ["traces", "sub-agent", traceId, runId],
      path: `${tracePath}/child%3Arun-1`,
      body: { run, payload: { instructions: null, prompt: { text: "fixture" }, output: false, outputSchema: null } },
    },
  ];
  const { url, requests } = await service((path, _body, method, headers) => {
    if (method !== "GET" || headers.authorization !== "Bearer ldbm_synthetic_test" || headers["x-littledb-project"] !== "selected") {
      return { status: 403, body: { error: { message: "Fixture project read required." } } };
    }
    const route = routes.find((entry) => entry.path === path);
    return route ? { body: route.body } : { status: 404, body: { error: { message: "Unexpected fixture route." } } };
  });
  const credentials = { LITTLEDB_MANAGEMENT_KEY: "ldbm_synthetic_test", LITTLEDB_PROJECT: "fixture" };
  const commands = routes.map(({ args }) => [...args, "--project", "selected", "--json"]);
  const entry = new URL("../../dist/cli/main.js", import.meta.url);
  // Reuse one compiled CLI instance for the JSON reads. The loopback server
  // still checks each request, and this avoids a fresh Node startup per route.
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    "--input-type=module", "--eval", `
      const [entry, batch] = process.argv.slice(1);
      const { main } = await import(entry);
      for (const args of JSON.parse(batch)) {
        await main(args);
        process.stdout.write("\\x1e");
      }
    `,
    entry.href, JSON.stringify(commands),
  ], {
    env: { HOME: home, LITTLEDB_URL: url, ...credentials },
    timeout: 5_000,
  });
  expect(stderr).toBe("");
  const results = stdout.split("\x1e");
  expect(results.pop()).toBe("");
  expect(results.map((result) => JSON.parse(result))).toEqual(routes.map(({ body }) => body));

  const trace = routes[4]!;
  const human = await contextCli(url, credentials)(...trace.args, "--project", "selected");
  expect(human.stderr).toBe("");
  expect(human.stdout).toContain("Child cost USD: 0.025");
  expect(human.stdout).toContain("Child cost complete: false");
  expect(requests).toEqual([...routes, trace].map(({ path }) => ({ path, method: "GET", body: undefined })));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI follows only the one-off index and retains the first page metrics", async () => {
  const cursor = "snapshot+/=&%";
  const firstPage = {
    summary: { turns: 6, childCostUsd: 0.1 },
    named: [{ name: "Check", runCount: 2, costUsd: 0.07, costComplete: true, improving: { proposalId: "prp_fixture", status: "open" } }],
    workflows: [{ handle: "child", runCount: 1, costUsd: 0.03, costComplete: true }],
    inline: [{ specHash: `sha256:${"a".repeat(64)}`, avgCostUsd: 0.02, keepProposalId: null }],
    nextCursor: cursor,
  };
  const continuation = {
    summary: null,
    named: [{ name: "Check", runCount: null, costUsd: null, costComplete: false, improving: null }],
    workflows: [{ handle: "child", runCount: null, costUsd: null, costComplete: false }],
    inline: [{ specHash: `sha256:${"b".repeat(64)}`, avgCostUsd: null, keepProposalId: "prp_keep" }],
    nextCursor: null,
  };
  const base = "/v1/subjects/harness%3Asupport/sub-agents?window=1&sort=count&limit=1";
  const nextPath = `${base}&cursor=snapshot%2B%2F%3D%26%25`;
  let expired = false;
  const { url, requests } = await service((path, _body, method, headers) => {
    if (method !== "GET" || headers.authorization !== "Bearer ldb_synthetic_test" || headers["x-littledb-project"] !== undefined) {
      return { status: 403, body: { error: "Fixture project key required." } };
    }
    if (path === base) return { body: firstPage };
    if (path === nextPath && !expired) return { body: continuation };
    return { status: 409, body: { error: { message: "The retained sub-agent groups changed." } } };
  });
  const cli = contextCli(url, { LITTLEDB_API_KEY: "ldb_synthetic_test" });
  const args = ["agents", "sub-agents", "support", "--window", "1", "--sort", "count", "--limit", "1", "--json"];
  expect(JSON.parse((await cli(...args)).stdout)).toEqual(firstPage);
  expect(JSON.parse((await cli(...args, "--cursor", cursor)).stdout)).toEqual(continuation);
  expect(JSON.parse((await cli(...args, "--all")).stdout)).toEqual({
    ...firstPage,
    inline: [...firstPage.inline, ...continuation.inline],
    nextCursor: null,
  });
  await expect(cli(...args, "--cursor", "stale")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("Reopen the first page by running the command again without --cursor."),
  });
  expired = true;
  await expect(cli(...args, "--all")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("Reopen the first page by rerunning the command."),
  });
  expect(requests.map(({ path }) => path)).toEqual([base, nextPath, base, nextPath, `${base}&cursor=stale`, base, nextPath]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("sub-agent reads reject invalid selectors", async () => {
  const { requests } = await service(() => ({ status: 404, body: { error: "Unexpected fixture route." } }));
  for (const [args, error] of [
    [["agents", "sub-agents", "support", "--window", "14"], "--window must be 1, 7, or 30."],
    [["agents", "sub-agents", "support", "--sort", "oldest"], "--sort must be recent or count."],
    [["agents", "sub-agents", "support", "--all", "--cursor", "resume"], "--all cannot be used with --cursor."],
    [["agents", "sub-agents", "support", "--version", "ver_fixture"], "Unknown flag --version"],
    [["agents", "sub-agent-runs", "support"], "Usage: littledb agents sub-agent-runs"],
    [["agents", "sub-agent-runs", "support", "Check", "--one-off", "hash"], "Usage: littledb agents sub-agent-runs"],
    [["agents", "sub-agent-runs", "support", "Check", "--limit", "201"], "--limit must be an integer from 1 to 200."],
    [["traces", "sub-agents", ".."], "cannot be a URL dot segment"],
    [["traces", "sub-agent", "trace", "run", "--cursor"], "Unknown flag --cursor"],
  ] as const) {
    await expect(main([...args])).rejects.toThrow(error);
  }
  expect(requests).toEqual([]);
});

test("the built CLI lists model limit provenance and only changes selected overrides", async () => {
  const checkedAt = "2026-12-01";
  const model = "fixture/Upstream/CaseSensitive";
  const other = "fixture/Other";
  const limits = {
    context: { tokens: 24000, source: "you", checkedAt },
    output: { tokens: 5000, source: "you", checkedAt },
    fetched: {
      context: { tokens: 32000, source: "provider", checkedAt },
      output: { tokens: 4000, source: "models.dev", checkedAt, url: "https://models.dev/api.json" },
    },
  };
  const otherLimits = { context: { tokens: 128000, source: "guess", checkedAt } };
  const modelEntry = { id: model, paidBy: "key", sweep: false, contextTokens: 24000, outputTokens: 5000 };
  const otherEntry = { id: other, paidBy: "key", sweep: true };
  const { url, requests } = await service((_path, _body, method, headers) => {
    if (headers.authorization !== "Bearer ldbm_synthetic_test" || headers["x-littledb-project"] !== "fixture") {
      return { status: 403, body: { error: { message: "Expected the synthetic project login" } } };
    }
    return { body: method === "GET" ? {
      settings: { agentModels: { default: model, newModelCheck: false, models: [modelEntry, otherEntry] } },
      agentModels: { choices: [{ ...modelEntry, limits, label: "Fixture" }, { ...otherEntry, limits: otherLimits }] },
    } : { ok: true } };
  });
  const run = contextCli(url);
  const json = await run("models", "limits", "--json");
  expect(json.stderr).toBe("");
  expect(JSON.parse(json.stdout)).toEqual([{ id: model, limits }, { id: other, limits: otherLimits }]);
  const human = (await run("models", "limits")).stdout;
  expect(human).toContain("24000 tokens (you, checked 2026-12-01)");
  expect(human).toContain("4000 tokens (models.dev, checked 2026-12-01, https://models.dev/api.json)");
  expect(human).toContain("Auto context    32000 tokens (provider");
  expect(human).toContain("Output limit    unknown");
  await run("models", "limit", model, "--context", "64000");
  await run("models", "limit", model, "--output", "auto");
  const get = { path: "/v1/settings", method: "GET", body: undefined };
  const patch = (entry: object) => ({
    path: "/v1/settings", method: "PATCH",
    body: { agentModels: { default: model, newModelCheck: false, models: [entry, otherEntry] } },
  });
  expect(requests).toEqual([get, get, get, patch({ ...modelEntry, contextTokens: 64000 }), get, patch({ ...modelEntry, outputTokens: null })]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI keeps model limits and checks when editing the model list", async () => {
  const old = { id: "fixture/old", paidBy: "key", sweep: false, contextTokens: 64000, outputTokens: 3000 };
  const other = { id: "fixture/other", paidBy: "key", sweep: true, outputTokens: 8000 };
  const { url, requests } = await service((_path, _body, method) => ({ body: method === "GET" ? {
    settings: { agentModels: { default: other.id, newModelCheck: false } },
    agentModels: { choices: [old, other] },
  } : { ok: true } }));
  const run = contextCli(url);
  await run("models", "add", old.id);
  await run("models", "rm", old.id);
  expect(requests.filter(({ method }) => method === "PATCH").map(({ body }) => body)).toEqual([
    { agentModels: { default: other.id, newModelCheck: false, models: [other, old] } },
    { agentModels: { default: other.id, newModelCheck: false, models: [other] } },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI reads and updates project and agent context using the settled wire shape", async () => {
  const project = { contextPolicy: { keepRecentTokens: 2000, summaries: true }, maxOutputTokens: 8000 };
  const agent = {
    agent: { contextPolicy: { summaries: false } },
    effective: { contextPolicy: { summaries: false }, contextFrom: "agent", maxOutputTokens: 8000, maxOutputFrom: "project" },
  };
  const inherits = {
    agent: {},
    effective: { contextPolicy: {}, contextFrom: "default", maxOutputTokens: null, maxOutputFrom: "default" },
  };
  const { url, requests } = await service((path, _body, method, headers) => {
    if (headers.authorization !== "Bearer ldb_synthetic_test" || headers["x-littledb-project"] !== undefined) {
      return { status: 403, body: { error: { message: "Expected the synthetic project key" } } };
    }
    if (method === "GET") return { body: path === "/v1/settings" ? { settings: project } : {
      agents: [{ slug: "support", context: agent }, { slug: "true", context: inherits }],
    } };
    return { body: {} };
  });
  const run = contextCli(url, { LITTLEDB_API_KEY: "ldb_synthetic_test", LITTLEDB_PROJECT: "ignored" });
  expect(JSON.parse((await run("context", "--json")).stdout)).toEqual({
    contextPolicy: project.contextPolicy, contextFrom: "project", maxOutputTokens: 8000, maxOutputFrom: "project",
  });
  expect(JSON.parse((await run("context", "--json", "--agent", "support")).stdout)).toEqual(agent);
  const human = (await run("context", "--agent", "support")).stdout;
  expect(human).toContain("Compression  on (agent)");
  expect(human).toContain("Max output   8000 tokens (project, used where the agent's code sets none)");
  expect((await run("context", "--agent", "true")).stdout).toContain(
    "Compression  on (LittleDB's default, used where the agent's code sets none)",
  );
  await run("context", "set", "--compress-at", "92.5%", "--max-summary-cost", "0", "--summaries", "off");
  await run("context", "set", "--max-output", "none");
  await run("context", "set", "--inherit");
  await run("context", "set", "--agent", "support", "--compress-at", "32000", "--keep", "1400");
  await run("context", "set", "--agent", "support", "--off", "--max-output", "3000");
  await run("context", "set", "--agent", "support", "--inherit");
  const settings = "/v1/settings";
  const agents = "/v1/agent-models";
  const subject = "/v1/subjects/harness%3Asupport/context";
  const get = (path: string) => ({ path, method: "GET", body: undefined });
  const patch = (body: object) => ({ path: settings, method: "PATCH", body });
  const put = (body: object) => ({ path: subject, method: "PUT", body });
  expect(requests).toEqual([
    get(settings), get(agents), get(agents), get(agents),
    get(settings), patch({ contextPolicy: { keepRecentTokens: 2000, summaries: false, compressAt: "92.5%", maxSummaryCostUsdPerChat: 0 } }),
    patch({ maxOutputTokens: null }),
    patch({ contextPolicy: null, maxOutputTokens: null }),
    get(agents), put({ contextPolicy: { summaries: false, compressAt: 32000, keepRecentTokens: 1400 } }),
    put({ contextPolicy: false, maxOutputTokens: 3000 }),
    put({ contextPolicy: null, maxOutputTokens: null }),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI prints effective summary settings with provenance and keeps full JSON", async () => {
  const preview = `Keep the first report.\n${"x".repeat(56)}😀`;
  const instructions = `${preview}Unprinted ending.`;
  const project = {
    contextPolicy: { prepareAt: "80%", summaryModel: "fixture/summary", summaryInstructions: instructions },
    contextFrom: "project", maxOutputTokens: null, maxOutputFrom: "default",
    prepareAtFrom: "default", summaryModelFrom: "project", summaryInstructionsFrom: "project",
    preparation: { tokens: 12_800 },
  };
  const inherited = { agent: {}, effective: { ...project, preparation: { tokens: 25_600 } } };
  const agent = {
    agent: { contextPolicy: { prepareAt: false, summaryModel: "same", summaryInstructions: "" } },
    effective: {
      ...project, contextPolicy: { prepareAt: false, summaryModel: "same", summaryInstructions: "" },
      contextFrom: "agent", prepareAtFrom: "agent", summaryModelFrom: "agent", summaryInstructionsFrom: "agent",
      preparation: { tokens: false },
    },
  };
  const conflict = {
    agent: { contextPolicy: { prepareAt: 9000, compressAt: "90%" } },
    effective: {
      ...project, contextPolicy: { prepareAt: 9000, compressAt: "90%", summaryModel: "same" },
      contextFrom: "agent", prepareAtFrom: "agent", summaryModelFrom: "default", summaryInstructionsFrom: "default",
      preparation: { tokens: false, reason: "prepare_point_not_below_compress_point" },
    },
  };
  const { url } = await service(path => ({ body: path === "/v1/settings"
    ? { settings: { contextPolicy: { summaryModel: "fixture/summary", summaryInstructions: instructions } }, contextSettings: { effective: project } }
    : { agents: [{ slug: "support", context: inherited }, { slug: "disabled", context: agent }, { slug: "conflict", context: conflict }] },
  }));
  const run = contextCli(url);
  const human = (await run("context")).stdout;
  expect(human).toContain("Prepare at      80% (12800 tokens) (LittleDB's default)");
  expect(human).toContain("Summary model   fixture/summary (project)");
  expect(human).toContain(`Summary instructions  ${JSON.stringify(preview)}… (${Array.from(instructions).length} characters) (project)`);
  expect(human).not.toContain("Unprinted ending.");
  expect(JSON.parse((await run("context", "--json")).stdout)).toEqual(project);
  const inheritedHuman = (await run("context", "--agent", "support")).stdout;
  expect(inheritedHuman).toContain("Prepare at      80% (25600 tokens) (LittleDB's default, used where the agent's code sets none)");
  expect(inheritedHuman).toContain("Summary model   fixture/summary (project, used where the agent's code sets none)");
  expect(JSON.parse((await run("context", "--agent", "support", "--json")).stdout)).toEqual(inherited);
  const disabled = (await run("context", "--agent", "disabled")).stdout;
  expect(disabled).toContain("Prepare at      off (agent)");
  expect(disabled).toContain("Summary model   same (agent)");
  expect(disabled).toContain("Summary instructions  none (agent)");
  expect((await run("context", "--agent", "conflict")).stdout).toContain(
    "Prepare at      off (preparation point is at or above compression) (agent)",
  );
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI sets summary controls at each scope and preserves raw policy and output caps", async () => {
  type Saved = { contextPolicy: Record<string, unknown>; maxOutputTokens: number };
  const project: Saved = { contextPolicy: { compressAt: "93%", keepRecentTokens: 4200 }, maxOutputTokens: 7000 };
  const agent: Saved = { contextPolicy: { compressAt: 15_000, summaries: true, maxSummaryCostUsdPerChat: 0 }, maxOutputTokens: 3000 };
  const file = join(home, "summary instructions.txt");
  const fileContents = "  Keep exact wording.\nKeep timing too.\n";
  await writeFile(file, fileContents);
  const effective = (saved: Saved) => ({
    ...saved, contextPolicy: { prepareAt: "80%", summaryModel: "same", ...saved.contextPolicy },
  });
  const { url, requests } = await service((path, body, method) => {
    if (method === "GET" && path === "/v1/settings") return { body: { settings: project, contextSettings: { effective: effective(project) } } };
    if (method === "GET" && path === "/v1/agent-models") {
      return { body: { agents: [{ slug: "support", context: { agent, effective: effective(agent) } }] } };
    }
    if (method === "PATCH" && path === "/v1/settings") Object.assign(project, body);
    else if (method === "PUT" && path === "/v1/subjects/harness%3Asupport/context") Object.assign(agent, body);
    else return { status: 404, body: { error: { message: "Unexpected fixture route." } } };
    return { body: {} };
  });
  const run = contextCli(url);
  const projectFields = { ...project.contextPolicy };
  const agentFields = { ...agent.contextPolicy };
  const model = "fixture/Vendor/Summary";
  const sentinels = ["--prepare-at", "off", "--summary-model", "same", "--summary-instructions", "none"];
  const disabled = { prepareAt: false, summaryModel: "same", summaryInstructions: "" };
  await run("context", "set", "--summary-instructions-file", file);
  await run("context", "set", "--prepare-at", "72.5%", "--summary-model", model, "--summary-instructions", "Keep source dates.");
  await run("context", "set", ...sentinels);
  await run("context", "set", "--agent", "support", "--summary-instructions-file", file);
  await run("context", "set", "--agent", "support", "--prepare-at", "12000", "--summary-model", model, "--summary-instructions", "Keep exact numbers.");
  await run("context", "set", "--agent", "support", "--keep", "2000", "--max-output", "3100");
  await run("context", "set", "--agent", "support", ...sentinels);
  expect(requests.map(({ method }) => method)).toEqual([
    "GET", "PATCH", "GET", "PATCH", "GET", "PATCH", "GET", "PUT", "GET", "PUT", "GET", "PUT", "GET", "PUT",
  ]);
  expect(requests.filter(({ method }) => method !== "GET").map(({ body }) => body)).toEqual([
    { contextPolicy: { ...projectFields, summaryInstructions: fileContents } },
    { contextPolicy: { ...projectFields, prepareAt: "72.5%", summaryModel: model, summaryInstructions: "Keep source dates." } },
    { contextPolicy: { ...projectFields, ...disabled } },
    { contextPolicy: { ...agentFields, summaryInstructions: fileContents } },
    { contextPolicy: { ...agentFields, prepareAt: 12000, summaryModel: model, summaryInstructions: "Keep exact numbers." } },
    { contextPolicy: { ...agentFields, prepareAt: 12000, summaryModel: model, summaryInstructions: "Keep exact numbers.", keepRecentTokens: 2000 }, maxOutputTokens: 3100 },
    { contextPolicy: { ...agentFields, ...disabled, keepRecentTokens: 2000 } },
  ]);
  expect(project.maxOutputTokens).toBe(7000);
  expect(agent.maxOutputTokens).toBe(3100);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI reports the server's summary-policy refusals", async () => {
  const modelRefusal = '"fixture/Unlisted" is not on this project\'s agent models (fixture/Allowed). Add it in Settings, Agent models, first.';
  const prepareRefusal = "prepareAt (90%) must be below compressAt (90%).";
  const lengthRefusal = "Too big: expected string to have <=4000 characters";
  const { url } = await service((path, body, method) => {
    if (method === "GET") return { body: path === "/v1/settings"
      ? { settings: { contextPolicy: { compressAt: "90%" } } }
      : { agents: [{ slug: "support", context: { agent: { contextPolicy: { compressAt: "90%" } } } }] } };
    const policy = body.contextPolicy;
    const [message, field, detail] = policy.summaryModel
      ? [modelRefusal, "summaryModel", modelRefusal]
      : policy.prepareAt
        ? [prepareRefusal, "prepareAt", prepareRefusal]
        : ["Invalid request", "summaryInstructions", lengthRefusal];
    return { status: 400, body: { error: { message, details: [{ path: `contextPolicy.${field}`, message: detail }] } } };
  });
  const run = contextCli(url);
  await expect(run("context", "set", "--summary-model", "fixture/Unlisted")).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining(`LittleDB 400: ${modelRefusal}`),
  });
  await expect(run("context", "set", "--agent", "support", "--prepare-at", "90%")).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining(`LittleDB 400: ${prepareRefusal}`),
  });
  await expect(run("context", "set", "--agent", "support", "--summary-instructions", "x".repeat(4001))).rejects.toMatchObject({
    code: 1, stderr: expect.stringContaining(`LittleDB 400: Invalid request contextPolicy.summaryInstructions: ${lengthRefusal}`),
  });
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI exposes LittleDB refusals and stops on rejected reads", async () => {
  const { url, requests } = await service((path, _body, method, headers) => {
    const key = headers.authorization;
    if (key === "Bearer ldb_invalid") return { status: 401, body: { error: { message: "Invalid API key." } } };
    if (key === "Bearer ldb_read" && method !== "GET") {
      const scope = method === "PATCH" ? "admin" : "write";
      return { status: 403, body: { error: { message: `This needs the "${scope}" permission.` } } };
    }
    if (key === "Bearer ldb_write" && method === "GET") {
      return { status: 403, body: { error: { message: 'This needs the "read" permission.' } } };
    }
    if (method === "PATCH") return { status: 400, body: { error: { message: "Invalid settings." } } };
    if (path.includes("missing")) return { status: 404, body: { error: { message: "Subject not found." } } };
    return { body: {} };
  });
  const run = (key: string) => contextCli(url, { LITTLEDB_API_KEY: key });
  await expect(run("ldb_invalid")("models", "limits")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("LittleDB 401: Invalid API key.") });
  await expect(run("ldb_read")("context", "set", "--off")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('LittleDB 403: This needs the "admin" permission.') });
  await expect(run("ldb_read")("context", "set", "--agent", "support", "--off")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('LittleDB 403: This needs the "write" permission.') });
  await expect(run("ldb_write")("context", "set", "--agent", "support", "--compress-at", "90%")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('LittleDB 403: This needs the "read" permission.') });
  await run("ldb_write")("context", "set", "--agent", "support", "--max-output", "2000");
  await expect(run("ldb_write")("context", "set", "--agent", "missing", "--off")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("LittleDB 404: Subject not found.") });
  await expect(run("ldb_admin")("context", "set", "--off")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("LittleDB 400: Invalid settings.") });
  expect(requests.map(({ method }) => method)).toEqual(["GET", "PATCH", "PUT", "GET", "PUT", "PUT", "PATCH"]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI refuses invalid context and model flags without HTTP requests", async () => {
  const { url, requests } = await service(() => ({ body: {} }));
  const run = contextCli(url);
  await expect(run("context", "set", "--agent", "support", "--max-output", "none")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Use --inherit") });
  await expect(run("context", "set", "--off", "--agent")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("--agent needs a valid agent name.") });
  await expect(run("context", "set", "--inherit", "--max-output", "2000")).rejects.toMatchObject({ code: 1 });
  await expect(run("context", "set", "--off", "--compress-at", "90%")).rejects.toMatchObject({ code: 1 });
  await expect(run("context", "set", "--compress-at", "101%")).rejects.toMatchObject({ code: 1 });
  await expect(run("context", "set", "--prepare-at", "80.25%")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("--prepare-at needs a percentage") });
  await expect(run("context", "set", "--prepare-at", "0")).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("--prepare-at needs a whole token count") });
  for (const flag of ["--prepare-at", "--summary-model", "--summary-instructions", "--summary-instructions-file"]) {
    await expect(run("context", "set", flag)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(`${flag} needs a value`) });
  }
  await expect(run("context", "set", "--summary-instructions", "none", "--summary-instructions-file", "example.md"))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Use either --summary-instructions or --summary-instructions-file.") });
  await expect(run("context", "set", "--inherit", "--summary-model", "same")).rejects.toMatchObject({ code: 1 });
  await expect(run("context", "set", "--off", "--prepare-at", "off")).rejects.toMatchObject({ code: 1 });
  await expect(run("models", "limit", "fixture/model", "--context", "10000001")).rejects.toMatchObject({ code: 1 });
  await expect(run("models", "limit", "fixture/model")).rejects.toMatchObject({ code: 1 });
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI prints exact context and model help without HTTP requests", async () => {
  const { url, requests } = await service(() => ({ body: {} }));
  const run = contextCli(url);
  const usages = [
    ["models limits [--json]", "Show each allowed model's context window, output limit, and sources.", ["models", "limits"]],
    ["models limit <provider/model> [--context <tokens|auto>] [--output <tokens|auto>] [--reason <text>] [--no-wait]", "Set at least one model limit. Use auto to clear that override. With a terminal sign-in, a person approves it in the browser.", ["models", "limit"]],
    ["models upkeep [--agent <ref>] [--json]", "Show effective rules, their sources, this month's test spend, and recent runs.", ["models", "upkeep"]],
    ["models upkeep set [--agent <ref>] [--preset never-worse|trade|better|current|ask|off] [--floor <pct>] [--paths cheaper,better,successor|none] [--discover list|providers] [--schedule on-change|daily|weekly|manual] [--quality <0-1|live>] [--cost <ratio>] [--latency <ratio>] [--prefer cheapest|best|newest] [--switch auto|ask] [--test-budget <usd|none>] [--reset <field>] [--inherit] [--yes] [--json]", "Apply a preset or adjust individual fields. Trade needs a percentage floor. Reset accepts comma-separated field names. Use --agent with --inherit to follow the project.", ["models", "upkeep", "set"]],
    ["models upkeep run --agent <ref> [--json]", "Start an upkeep pass now and show each candidate's outcome.", ["models", "upkeep", "run"]],
    ["models events [--since <date>] [--json]", "List catalog events for this project. Use an ISO date or timestamp with --since.", ["models", "events"]],
    ["context [--agent <name>] [--json]", "Show the project or agent context policy, output cap, and their sources.", ["context"]],
    [
      "context set [--agent <name>] [--compress-at <tokens|N%>] [--prepare-at <tokens|N%|off>] [--keep <tokens>] [--summaries on|off] [--summary-model <id|same>] [--summary-instructions <text|none> | --summary-instructions-file <path>] [--max-summary-cost <usd>] [--max-output <tokens|none>] [--off|--inherit]",
      [
        "Change the named settings. Use --off to turn compression off, --inherit alone to clear the policy and output cap, or --max-output none to clear only the project output cap.",
        "Use --prepare-at off to disable early preparation. Agents with MCP servers currently summarize only at the compression point.",
        "Use --summary-model same for the agent's own model. A summary model ID must be on the project's model list and available to the organization. If the gateway refuses it at runtime (for example, if the cell does not offer Claude on credits), the agent's own model writes the summary.",
        "Use --summary-instructions none to clear extra instructions, or --summary-instructions-file to read them from a UTF-8 file. Instructions can be up to 4,000 characters.",
      ].join("\n"),
      ["context", "set"],
    ],
  ] as const;
  const globalHelp = (await run("--help")).stdout;
  for (const [usage, summary, args] of usages) {
    expect(globalHelp).toContain(`  ${usage}\n`);
    expect(await run(...args, "--help")).toMatchObject({
      stdout: `Usage: littledb ${usage}\n${summary}\n`,
      stderr: "",
    });
  }
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

const upkeepSubject = "/v1/subjects/harness%3Asupport";
const upkeepProjectPolicy = {
  goal: { objective: "cost", text: "Keep the fixture affordable" },
  gates: { margin: 0.1, maxCostRatio: 1.05, maxLatencyRatio: 1.1 },
  instructions: "Retain the project instructions",
  modelUpkeep: { paths: ["cheaper"], switch: "ask", testBudgetUsdPerMonth: 12 },
};
const upkeepDefaults = { policy: { goal: { objective: "quality" }, gates: { margin: 0.05, maxCostRatio: 1.2, maxLatencyRatio: 1.5 } } };
const upkeepRun = {
  id: "mur_fixture",
  at: "2026-12-04T10:01:00.000Z",
  trigger: "manual",
  liveModel: "fixture/live",
  status: "filed",
  runs: 8,
  forced: false,
  tokens: { input: 100, output: 30 },
  testCostUsd: 0.42,
  candidates: [
    { model: "fixture/testing", path: "cheaper", outcome: "testing", forced: false, why: "Filed an experiment.", proposalId: "prop_fixture", experimentId: "exp_fixture" },
    { model: "fixture/switched", path: "successor", outcome: "switched", forced: true, why: "Passed each gate." },
    { model: "fixture/failed", path: "better", outcome: "failed", forced: false, why: "Missed the quality bar." },
    { model: "fixture/rejected", path: "cheaper", outcome: "rejected", forced: false, why: "A person rejected it." },
    { model: "fixture/waiting", path: "successor", outcome: "waiting", forced: false, why: "Waiting for a person." },
    { model: "fixture/skipped", outcome: "skipped", forced: false, why: "Does not support tool calls." },
  ],
};
const upkeepAgent = {
  slug: "support",
  name: "Support",
  own: { schedule: "daily" },
  from: "agent",
  fromFields: {
    paths: "project", discover: "default", schedule: "agent", prefer: "default", switch: "project",
    testBudgetUsdPerMonth: "project",
    accept: { quality: "default", cost: "default", latency: "default" },
  },
  effective: {
    paths: ["cheaper"], discover: "list", schedule: "daily", prefer: "cheapest", switch: "ask",
    testBudgetUsdPerMonth: 12, accept: { cost: { atMost: 1.05 }, latency: { atMost: 1.1 } },
  },
  gates: { margin: 0.1 },
  liveModel: "fixture/live",
  runs: [upkeepRun, {
    id: "mur_older", at: "2026-12-03T01:02:00.000Z", trigger: "event", status: "nothing", liveModel: "fixture/old",
    runs: 4, forced: false, eventIds: ["mce_fixture"], candidates: [], why: "No model qualified.",
  }],
  spend: { monthUsd: 4.25, budgetUsd: 12 },
  dataset: { cases: 16, score: null },
};

test("the built CLI reads project and agent upkeep with field sources and candidate outcomes", async () => {
  const noLive = { ...upkeepAgent, slug: "new-agent", name: "New Agent", liveModel: null, runs: [] };
  const overview = { project: upkeepProjectPolicy.modelUpkeep, spend: upkeepAgent.spend, agents: [upkeepAgent, noLive] };
  const { url, requests } = await service((path) => ({
    body: path === "/v1/model-upkeep" ? overview : path === "/v1/settings"
      ? { settings: { policy: upkeepProjectPolicy }, defaults: upkeepDefaults }
      : noLive,
  }));
  const run = contextCli(url);
  expect(JSON.parse((await run("models", "upkeep", "--json")).stdout)).toEqual(overview);
  const human = (await run("models", "upkeep")).stdout;
  expect(human).toContain("Quality: gate margin 0.1 (default)");
  expect(human).toContain("Cost ceiling: 1.05x (default)");
  expect(human).toContain("Schedule: daily (agent)");
  expect(human).toContain("Paths: cheaper (project)");
  expect(human).toContain("$4.25 / $12.00");
  expect(human.indexOf("mur_fixture")).toBeLessThan(human.indexOf("mur_older"));
  for (const candidate of upkeepRun.candidates) {
    const path = candidate.path ?? "no path";
    expect(human).toContain(`${candidate.model} (${path}${candidate.forced ? ", forced" : ""}) · ${candidate.outcome} · ${candidate.why}`);
  }
  const ref = "sub_01aaaaaaaaaaaaaaaaaaaaaaaa";
  expect(JSON.parse((await run("models", "upkeep", "--agent", ref, "--json")).stdout)).toEqual(noLive);
  const agent = (await run("models", "upkeep", "--agent", "harness:new-agent")).stdout;
  expect(agent).toContain("live model: none");
  expect(agent).toContain("No recent upkeep runs.");
  expect(requests.map(({ path }) => path)).toEqual([
    "/v1/model-upkeep", "/v1/model-upkeep", "/v1/settings",
    `/v1/subjects/${ref}/model-upkeep`, "/v1/subjects/harness%3Anew-agent/model-upkeep",
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([
  ["never-worse", [], { paths: ["cheaper"], accept: { quality: { atLeast: "live" } }, prefer: "cheapest", switch: "auto" }],
  ["trade", ["--floor", "92.5%"], { paths: ["cheaper"], accept: { quality: { atLeast: 0.925 } }, prefer: "cheapest", switch: "auto" }],
  ["better", [], { paths: ["better"], accept: { cost: { atMost: 1 } }, prefer: "best", switch: "auto" }],
  ["current", [], { paths: ["successor"], accept: { quality: { atLeast: "live" } }, prefer: "newest", switch: "auto" }],
  ["ask", [], { paths: ["cheaper", "better", "successor"], switch: "ask" }],
  ["off", [], { paths: [] }],
])("models upkeep set --preset %s preserves the stored project policy", async (preset, args, block) => {
  const project = { ...upkeepProjectPolicy, evaluation: { repetitions: 3 } };
  const savedPolicy = { ...project, modelUpkeep: block };
  const overview = { project: block, spend: { monthUsd: 4.25, budgetUsd: null }, agents: [] };
  const { requests } = await service((path, _body, method) => ({
    body: path === "/v1/model-upkeep" ? overview : method === "GET"
      ? { settings: { policy: project }, defaults: upkeepDefaults }
      : { ok: true, settings: { policy: savedPolicy } },
  }));
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const stdout = output();
  await main(["models", "upkeep", "set", "--preset", preset, ...args, "--yes", "--json"]);
  expect(JSON.parse(stdout())).toEqual(overview);
  expect(requests).toEqual([
    { method: "GET", path: "/v1/settings", body: undefined },
    { method: "PATCH", path: "/v1/settings", body: { policy: savedPolicy } },
    { method: "GET", path: "/v1/model-upkeep", body: undefined },
  ]);
});

test("models upkeep edits individual agent fields, resets them, and follows the project without overwriting unrelated settings", async () => {
  const other = { autonomy: { mode: "review" }, instructions: "Retain the agent instructions" };
  let stored: Record<string, unknown> | null = { ...other, modelUpkeep: { schedule: "daily" } };
  const { requests } = await service((path, body, method) => {
    if (path === "/v1/settings") return { body: { settings: { policy: upkeepProjectPolicy }, defaults: upkeepDefaults } };
    if (path.endsWith("/model-upkeep")) return { body: {
      ...upkeepAgent, effective: { ...upkeepAgent.effective, schedule: "manual" },
    } };
    if (method === "GET") return { body: { subject: { kind: "harness" }, policy: upkeepProjectPolicy, policyOverride: stored } };
    stored = body.policy;
    return { body: { ok: true } };
  });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const stdout = output();
  const set = (...args: string[]) => main(["models", "upkeep", "set", "--agent", "support", ...args]);
  await set("--paths", "cheaper,better,successor", "--discover", "providers", "--schedule", "manual",
    "--quality", "0", "--cost", "0", "--latency", "1.8", "--prefer", "newest", "--switch", "auto", "--test-budget", "none", "--yes");
  const modelUpkeep = {
    paths: ["cheaper", "better", "successor"], discover: "providers", schedule: "manual", prefer: "newest", switch: "auto",
    testBudgetUsdPerMonth: null, accept: { quality: { atLeast: 0 }, cost: { atMost: 0 }, latency: { atMost: 1.8 } },
  };
  expect(stored).toEqual({ ...other, modelUpkeep });
  expect(stdout()).toContain("Schedule: manual (agent)");
  await set("--reset", "quality, test-budget", "--yes");
  const { testBudgetUsdPerMonth: _budget, accept: { quality: _quality, ...accept }, ...retained } = modelUpkeep;
  expect(stored).toEqual({ ...other, modelUpkeep: { ...retained, accept } });
  await set("--inherit", "--yes");
  expect(stored).toEqual(other);

  stored = { modelUpkeep: { paths: [] } };
  await set("--inherit", "--yes");
  expect(stored).toBeNull();
  expect(requests.filter(({ method }) => method === "PATCH").map(({ path }) => path)).toEqual(Array(4).fill(upkeepSubject));
});

test("the built CLI confirms loosened changes and surfaces server permission or value refusals", async () => {
  const { url, requests } = await service((_path, body, method) => ({
    status: method === "PATCH" ? body.policy.modelUpkeep.accept ? 400 : 403 : 200,
    body: method === "PATCH" ? body.policy.modelUpkeep.accept
      ? { error: { code: "bad_request", message: "This project does not allow the requested value." } }
      : { error: { code: "owner_required", message: "Ask a project owner to sign in and make this change." } }
      : { settings: { policy: upkeepProjectPolicy }, defaults: upkeepDefaults },
  }));
  const run = contextCli(url);
  const set = (...args: string[]) => run("models", "upkeep", "set", ...args);
  await expect(set("--switch", "auto", "--json")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringMatching(/This change loosens the model upkeep rule\. It would allow switching without a person\.[\s\S]*Pass --yes/),
  });
  expect(requests.map(({ method }) => method)).toEqual(["GET"]);
  await expect(set("--switch", "auto", "--yes", "--json")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("LittleDB 403: Ask a project owner to sign in and make this change."),
  });
  await expect(set("--quality", "live")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: expect.stringContaining("LittleDB 400: This project does not allow the requested value."),
  });
  expect(requests.map(({ method }) => method)).toEqual(["GET", "GET", "PATCH", "GET", "PATCH"]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("interactive upkeep writes only after approval and a fresh policy read", async () => {
  let policy = { ...upkeepProjectPolicy };
  const { requests } = await service((path, _body, method) => ({
    body: method === "PATCH" ? { ok: true } : path === "/v1/model-upkeep"
      ? { project: policy.modelUpkeep, spend: upkeepAgent.spend, agents: [] }
      : { settings: { policy }, defaults: upkeepDefaults },
  }));
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  output();
  const set = () => main(["models", "upkeep", "set", "--test-budget", "20", "--json"]);
  const close = vi.fn();
  const answer = (value: () => string) => {
    vi.mocked(createInterface).mockReturnValueOnce({ question: async () => value(), close } as unknown as ReturnType<typeof createInterface>);
  };
  try {
    answer(() => "no");
    await expect(set()).rejects.toThrow("Model upkeep change cancelled.");
    answer(() => {
      policy = { ...policy, instructions: "Edited while the prompt was open" };
      return "yes";
    });
    await expect(set()).rejects.toThrow("The stored policy changed while you were confirming.");
    expect(requests.map(({ method }) => method)).toEqual(["GET", "GET", "GET"]);
    answer(() => "y");
    await set();
    expect(requests.find(({ method }) => method === "PATCH")?.body).toEqual({
      policy: { ...policy, modelUpkeep: { ...policy.modelUpkeep, testBudgetUsdPerMonth: 20 } },
    });
    expect(close).toHaveBeenCalledTimes(3);
  } finally {
    if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
    else Reflect.deleteProperty(process.stdin, "isTTY");
  }
});

test("the built CLI prints a 201 upkeep run and reports both kinds of 409 without retrying", async () => {
  const conflicts = ["This agent has no live version to compare.", "The live version changed while the pass was running. Run upkeep again."];
  let reply = 0;
  const { url, requests } = await service(() => {
    const message = conflicts[reply++ - 2];
    return message ? { status: 409, body: { error: { code: "conflict", message } } } : { status: 201, body: upkeepRun };
  });
  const run = contextCli(url);
  const now = (...args: string[]) => run("models", "upkeep", "run", "--agent", "support", ...args);
  expect(JSON.parse((await now("--json")).stdout)).toEqual(upkeepRun);
  expect((await now()).stdout).toContain("fixture/skipped (no path) · skipped · Does not support tool calls.");
  for (const message of conflicts) {
    await expect(now()).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining(`LittleDB 409: ${message}`) });
  }
  expect(requests).toEqual(Array(4).fill({ method: "POST", path: `${upkeepSubject}/model-upkeep/run`, body: undefined }));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI preserves legacy catalog event output and normalizes the since filter", async () => {
  const event = {
    publicId: "mce_fixture", at: "2026-12-04T01:02:00.000Z", kind: "cheaper", provider: "openai",
    model: "fixture", modelId: "openai/fixture", facts: { provider: "openai", id: "openai/fixture", model: "fixture" },
    price: { input: 1, output: 2 }, previousPrice: { input: 2, output: 4 }, catalogRevision: "catalog-fixture",
  };
  const { url, requests } = await service(() => ({ body: { events: [event] } }));
  const run = contextCli(url);
  expect(JSON.parse((await run("models", "events", "--json")).stdout)).toEqual({ events: [event] });
  expect((await run("models", "events", "--since", "2026-12-04")).stdout).toBe(
    `${event.at} · cheaper · openai/fixture · $1.00/$2.00 per M tokens in/out (was $2.00/$4.00)\n`,
  );
  expect(requests).toEqual([
    { method: "GET", path: "/v1/model-catalog/events", body: undefined },
    { method: "GET", path: "/v1/model-catalog/events?since=2026-12-04T00%3A00%3A00.000Z", body: undefined },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI prints catalog assessments under their events and passes the response through in JSON", async () => {
  const event = {
    publicId: "mce_release", at: "2026-12-04T01:02:00.000Z", kind: "added", modelId: "fixture/new",
    assessment: {
      summary: "A faster model for support agents.\nIt supports tool calls.",
      replaces: "fixture/old", fits: ["cheaper", "successor"], credits: { offer: true, why: "Fixture rationale." },
      version: "fixture-version", traceId: "fixture-trace", at: "2026-12-04T01:03:00.000Z",
    },
  };
  const unassessed = { publicId: "mce_cheaper", at: event.at, kind: "cheaper", modelId: "fixture/unassessed" };
  const retiring = {
    publicId: "mce_retiring", at: event.at, kind: "deprecated", modelId: "fixture/old",
    assessment: { ...event.assessment, summary: "Move existing support agents to the new model.", replaces: "fixture/new", fits: ["successor"] },
  };
  const payload = { events: [event, unassessed, retiring] };
  const { url, requests } = await service(() => ({ body: payload }));
  const run = contextCli(url);
  expect((await run("models", "events")).stdout).toBe([
    `${event.at} · added · fixture/new`,
    "  A faster model for support agents.",
    "  It supports tool calls.",
    "  Replaces: fixture/old",
    "  Fits: cheaper, successor",
    `${unassessed.at} · cheaper · fixture/unassessed`,
    `${retiring.at} · deprecated · fixture/old`,
    "  Move existing support agents to the new model.",
    "  Replacement: fixture/new",
    "  Fits: successor",
    "",
  ].join("\n"));
  expect(JSON.parse((await run("models", "events", "--json")).stdout)).toEqual(payload);
  expect(requests).toEqual([
    { method: "GET", path: "/v1/model-catalog/events", body: undefined },
    { method: "GET", path: "/v1/model-catalog/events", body: undefined },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("the built CLI prints a synthetic catalog assessment with no replacement or matching paths", async () => {
  const event = {
    publicId: "mce_synthetic", at: "2026-12-04T01:02:00.000Z", kind: "removed", modelId: "fixture/retired",
    assessment: {
      summary: "The retired model has no known replacement.", replaces: null, fits: [],
      credits: null, version: "fixture-version", traceId: "fixture-trace", at: "2026-12-04T01:03:00.000Z",
    },
  };
  const { url, requests } = await service(() => ({ body: { events: [event] } }));
  const run = contextCli(url);
  expect((await run("models", "events")).stdout).toBe([
    `${event.at} · removed · fixture/retired`,
    "  The retired model has no known replacement.",
    "  Fits: none",
    "",
  ].join("\n"));
  expect(requests).toEqual([
    { method: "GET", path: "/v1/model-catalog/events", body: undefined },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("model upkeep and events reject invalid flags before sending any requests", async () => {
  const { requests } = await service(() => ({ body: {} }));
  const set = (...args: string[]) => main(["models", "upkeep", "set", ...args]);
  await expect(set("--preset", "trade")).rejects.toThrow("--floor <pct>");
  await expect(set("--preset", "trade", "--floor", "101")).rejects.toThrow("number from 0 to 100");
  await expect(set("--paths", "better,better")).rejects.toThrow("each path at most once");
  await expect(set("--reset", "quality", "--quality", "live")).rejects.toThrow("either an adjustment or --reset");
  await expect(set("--inherit")).rejects.toThrow("--inherit needs --agent");
  await expect(set("--agent", "support", "--inherit", "--cost", "1")).rejects.toThrow("--inherit by itself");
  await expect(set("--paths", "none", "--agent")).rejects.toThrow("--agent needs a value");
  await expect(main(["models", "upkeep", "run"])).rejects.toThrow("--agent <ref>");
  await expect(main(["models", "upkeep", "--agent", "workflow:support"])).rejects.toThrow("--agent needs an agent slug");
  await expect(main(["models", "events", "--since", "2026-02-30"])).rejects.toThrow("--since needs an ISO date");
  expect(requests).toEqual([]);
});

function deployed(reporting: unknown) {
  return {
    deployment: { number: 3 },
    branch: { url: "http://localhost/c/demo", production: false },
    productionUrl: "http://localhost/c/prod",
    agent: { productionBranch: "main" },
    reporting,
  };
}

function sourceEntry(path: string, data: Buffer) {
  return { path, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
}

function fixtureGit(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

test.each([true, false])("deploy retains nested source and skips local state with Git=%s", async (git) => {
  const folder = join(home, "support");
  await mkdir(join(folder, "tools"), { recursive: true });
  if (git) fixtureGit(folder, "init", "-q");
  const agent = Buffer.from("synthetic agent");
  const tool = Buffer.from([1, 0, 2, 255]);
  await writeFile(join(folder, "agent.ts"), agent);
  await writeFile(join(folder, "tools", "fixture.bin"), tool);
  await writeFile(join(folder, "tools", "duplicate.bin"), tool);
  for (const path of [".env.sample", ".dev.vars", ".npmrc", "synthetic.pem"]) await writeFile(join(folder, path), "synthetic exclusion");
  for (const dir of ["knowledge", "node_modules", "dist", ".little-harness", ".little-workflow", "tools/.Little-Workflow/artifacts"]) {
    await mkdir(join(folder, dir), { recursive: true });
    await writeFile(join(folder, dir, "ignored.txt"), "synthetic exclusion");
  }
  await symlink(join(home, "outside.txt"), join(folder, "linked.txt"));
  await writeFile(join(home, "outside.txt"), "synthetic outside file");
  const previous = sourceEntry("agent.ts", agent);
  const legacy = sourceEntry("nested/.little-workflow/events.db", tool);
  const { requests } = await service(() => ({ body: deployed(undefined) }), (_, body, method) => ({
    body: method === "GET" ? { source: [previous, legacy] } : sourceEntry("unused", body),
  }));
  output();
  if (git) await main(["deploy", folder]);
  else {
    const { lstat: realLstat } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    // Some runners place a Git marker above the temporary fixture. Model a standalone folder.
    const ancestorMarkers = new Set<string>();
    for (let dir = dirname(home); ; dir = dirname(dir)) {
      ancestorMarkers.add(join(dir, ".git"));
      if (dir === dirname(dir)) break;
    }
    await vi.mocked(lstat).withImplementation(async (path) => {
      if (typeof path === "string" && ancestorMarkers.has(path))
        throw Object.assign(new Error("No Git marker"), { code: "ENOENT" });
      return realLstat(path);
    }, () => main(["deploy", folder]));
  }
  expect(requests.filter(({ path, method }) => path.endsWith("/deployments/source") && method === "POST")
    .map(({ body }) => body)).toEqual([tool]);
  expect(requests.find(({ path }) => path.endsWith("/deployments"))?.body.manifest.source).toEqual([
    previous, sourceEntry("tools/duplicate.bin", tool), sourceEntry("tools/fixture.bin", tool),
  ]);

  requests.length = 0;
  await main(["deploy", folder, "--no-source"]);
  expect(requests.map(({ path }) => path)).toEqual(["/v1/agents/support/deployments"]);
  expect(requests[0]?.body.manifest).not.toHaveProperty("source");
});

test("a deploy to production says that the reviewer reads the agent's policy.md", async () => {
  const folder = join(home, "support");
  await mkdir(folder);
  await writeFile(join(folder, "agent.ts"), "synthetic agent");
  let production = true;
  const reply = deployed(undefined);
  await service(() => ({ body: { ...reply, branch: { ...reply.branch, production } } }),
    (_, body, method) => ({ body: method === "GET" ? { source: [] } : sourceEntry("unused", body) }));
  const stdout = output();
  const line = "LittleDB's reviewer reads this agent's policy.md.";
  await main(["deploy", folder]);
  expect(stdout()).not.toContain(line);
  await writeFile(join(folder, "policy.md"), "Refunds within 30 days.");
  await main(["deploy", folder, "--no-source"]);
  production = false;
  await main(["deploy", folder, "--branch", "dev"]);
  expect(stdout()).not.toContain(line);
  production = true;
  await main(["deploy", folder]);
  expect(stdout()).toContain(line);
});

test("deploy sends the packages of the build to a service that builds changed folders", async () => {
  const folder = join(home, "support");
  await mkdir(folder);
  await writeFile(join(folder, "agent.ts"), "synthetic agent");
  const pack = { format: 1, files: { "../node_modules/x/index.js": "synthetic package" } };
  const entry = (({ path: _path, ...file }) => file)(sourceEntry("", Buffer.from(JSON.stringify(pack))));
  packageFixture.managed = true;
  packageFixture.packages.mockResolvedValue(pack);
  let latest: Record<string, unknown> = { source: [] };
  const { requests } = await service(() => ({ body: deployed(undefined) }), (_, body, method) => ({
    body: method === "GET" ? latest : sourceEntry("unused", body),
  }));
  const deploy = async () => {
    requests.length = 0;
    await main(["deploy", folder]);
    return { uploads: requests.filter(({ path, method }) => path.endsWith("/source") && method === "POST").map(({ body }) => String(body)),
      packages: requests.find(({ path }) => path.endsWith("/deployments"))!.body.manifest.packages };
  };
  const stdout = output();
  try {
    expect(await deploy()).toEqual({ uploads: ["synthetic agent"], packages: undefined });
    expect(packageFixture.packages).not.toHaveBeenCalled();
    latest = { source: [], packages: null };
    expect(await deploy()).toEqual({ uploads: ["synthetic agent", JSON.stringify(pack)], packages: entry });
    expect(packageFixture.packages).toHaveBeenLastCalledWith({ "agent.ts": "synthetic agent" });
    latest = { source: [], packages: entry };
    expect(await deploy()).toEqual({ uploads: ["synthetic agent"], packages: entry });
    // The folder can't be built again from what the service would have.
    expect(stdout()).not.toContain("can't repeat this build");
    packageFixture.packages.mockResolvedValue(undefined);
    expect(await deploy()).toEqual({ uploads: ["synthetic agent"], packages: undefined });
    expect(stdout()).toContain("LittleDB can't repeat this build, so its reviewer can't change this agent's code.");
    packageFixture.packages.mockResolvedValue(pack);
    packageFixture.managed = false;
    expect(await deploy()).toEqual({ uploads: ["synthetic agent"], packages: undefined });
  } finally {
    packageFixture.managed = false;
    packageFixture.packages.mockReset();
  }
});

test("deploy honors Git's standard excludes within a nested agent in a linked worktree", async () => {
  const repo = join(home, "repo");
  const checkout = join(home, "checkout");
  const agentDir = "agents/support";
  await mkdir(join(repo, agentDir, "notes"), { recursive: true });
  fixtureGit(repo, "init", "-q");
  await writeFile(join(repo, ".gitignore"), "*.cache\n*.note\n");
  await writeFile(join(repo, agentDir, ".gitignore"), "notes/*.db\n");
  await writeFile(join(repo, agentDir, "tracked.note"), "synthetic tracked file");
  await writeFile(join(repo, agentDir, ".env.fixture"), "synthetic denied file");
  await mkdir(join(repo, agentDir, "notes", ".little-workflow"));
  await writeFile(join(repo, agentDir, "notes", ".little-workflow", "events.db"), "synthetic tracked workflow state");
  fixtureGit(repo, "add", "-f", "--", ".");
  fixtureGit(repo, "-c", "user.name=Test Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
    "commit", "-qm", "seed synthetic worktree");
  fixtureGit(repo, "worktree", "add", "-q", "--detach", checkout, "HEAD");

  const excludes = join(home, "fixture-excludes");
  await writeFile(excludes, "globally-excluded.txt\n");
  fixtureGit(repo, "config", "core.excludesFile", excludes);
  await writeFile(join(repo, ".git", "info", "exclude"), "locally-excluded.txt\n");
  const folder = join(checkout, agentDir);
  const ignored = ["folder.cache", "untracked.note", "notes/placeholder.db", "locally-excluded.txt", "globally-excluded.txt"];
  for (const path of ignored) await writeFile(join(folder, path), "synthetic ignored content");
  await writeFile(join(checkout, "outside.txt"), "synthetic sibling file");
  await writeFile(join(folder, "agent.ts"), "synthetic agent");
  await writeFile(join(folder, "notes", "visible.txt"), "synthetic note");
  await mkdir(join(folder, "embedded"));
  fixtureGit(join(folder, "embedded"), "init", "-q");
  await writeFile(join(folder, "embedded", "unrelated.txt"), "synthetic nested checkout");

  const { requests } = await service(() => ({ body: deployed(undefined) }), (_, body, method) => ({
    body: method === "GET" ? { source: [] } : sourceEntry("unused", body),
  }));
  output();
  await main(["deploy", folder]);
  const deployment = requests.find(({ path }) => path.endsWith("/deployments"));
  expect(deployment?.body.manifest.source.map(({ path }: { path: string }) => path))
    .toEqual([".gitignore", "agent.ts", "notes/visible.txt", "tracked.note"]);
  expect(requests.filter(({ method, path }) => method === "POST" && path.endsWith("/deployments/source"))
    .map(({ body }) => (body as Buffer).toString()).sort()).toEqual([
    "notes/*.db\n", "synthetic agent", "synthetic note", "synthetic tracked file",
  ]);
});

test.each(["worktree marker", "index"])("deploy fails closed with an invalid Git %s", async (broken) => {
  const folder = join(home, "support");
  fixtureGit(home, "init", "-q");
  await mkdir(folder);
  if (broken === "worktree marker") await mkdir(join(folder, ".git"));
  else await writeFile(join(home, ".git", "index"), "synthetic invalid index");
  await writeFile(join(folder, "agent.ts"), "synthetic agent");
  const { requests } = await service(() => ({ body: deployed(undefined) }));
  output();
  await expect(main(["deploy", folder])).rejects.toThrow("Could not safely list agent source with Git.");
  expect(requests).toEqual([]);
});

test.each([
  { count: MAX_SOURCE_FILES + 1, size: 0, limit: "file count" },
  { count: 1, size: MAX_SOURCE_FILE_BYTES + 1, limit: "size" },
  { count: 9, size: MAX_SOURCE_FILE_BYTES, limit: "size" },
])("deploys the bundle without retained source when $count files of $size bytes exceed the $limit limit", async ({ count, size, limit }) => {
  const folder = join(home, "support");
  await mkdir(folder);
  fixtureGit(folder, "init", "-q");
  for (let i = 0; i < count; i++) {
    const path = join(folder, `synthetic-placeholder-${i}.txt`);
    await writeFile(path, "");
    if (size) await truncate(path, size);
  }
  const { requests } = await service(() => ({ body: deployed(undefined) }));
  const printed = output();
  await main(["deploy", folder]);
  expect(requests.map(({ path }) => path)).toEqual(["/v1/agents/support/deployments"]);
  expect(requests[0]?.body.bundle).toBe("export default {}");
  expect(requests[0]?.body.manifest).not.toHaveProperty("source");
  expect(printed().split("\n").filter((line) => line.startsWith("warning:")))
    .toEqual([`warning: Source was not retained because the folder exceeds the ${limit} limit.`]);
  expect(printed()).not.toContain("synthetic-placeholder");
});

test("pull chooses production files and live instructions, and asks before replacing local content", async () => {
  const folder = join(home, "pulled");
  const agent = Buffer.from("synthetic agent");
  const oldInstructions = Buffer.from("synthetic instructions from deploy");
  const source = [sourceEntry("agent.ts", agent), sourceEntry("instructions.md", oldInstructions)];
  const original = Buffer.from([0, 4, 255, 1]);
  const knowledgeFile = sourceEntry("fixture/original.dat", original);
  let knowledge = [knowledgeFile];
  const { requests } = await service((path) => {
    if (path.endsWith("/pull")) return { body: {
      deployment: "dep_fixture", managed: true, source,
      content: { version: "ver_fixture", instructions: "live synthetic instructions", knowledge },
    } };
    if (path.endsWith("/source/" + source[0]!.sha256)) return { body: agent };
    if (path === `/v1/agents/support/deployments/dep_fixture/pull/ver_fixture/knowledge/${knowledgeFile.sha256}`)
      return { body: original };
    return { status: 404, body: {} };
  });
  const printed = output();
  await main(["pull", "support", folder]);
  expect(await readFile(join(folder, "agent.ts"))).toEqual(agent);
  expect(await readFile(join(folder, "instructions.md"), "utf8")).toBe("live synthetic instructions");
  expect(await readFile(join(folder, "knowledge", knowledgeFile.path))).toEqual(original);
  expect(requests.some(({ path }) => path.endsWith(source[1]!.sha256))).toBe(false);
  await writeFile(join(folder, "agent.ts"), "local synthetic edit");
  await writeFile(join(folder, "local-only.txt"), "local synthetic notes");
  await expect(main(["pull", "support", folder])).rejects.toThrow("Local files differ");
  expect(printed()).toContain("replace agent.ts");
  expect(await readFile(join(folder, "agent.ts"), "utf8")).toBe("local synthetic edit");
  await main(["pull", "support", folder, "--force"]);
  expect(await readFile(join(folder, "agent.ts"))).toEqual(agent);
  expect(await readFile(join(folder, "local-only.txt"), "utf8")).toBe("local synthetic notes");

  knowledge = [{ ...knowledgeFile, path: "../fixture.dat" }];
  const incomplete = join(home, "incomplete");
  await expect(main(["pull", "support", incomplete])).rejects.toThrow("Invalid knowledge export file");
  await expect(readFile(join(incomplete, "agent.ts"))).rejects.toHaveProperty("code", "ENOENT");
});

test("pull writes the files that LittleDB changed in the live version", async () => {
  const folder = join(home, "pulled");
  const files = Object.fromEntries(["agent", "price before", "price after", "new", "old"].map(text => [text, Buffer.from(text)]));
  const own = [sourceEntry("agent.ts", files.agent!), sourceEntry("tools/price.ts", files["price before"]!), sourceEntry("lib/old.ts", files.old!)];
  const live = [own[0]!, sourceEntry("tools/price.ts", files["price after"]!), sourceEntry("lib/new.ts", files.new!)];
  let deployment = "dep_r_change";
  const { requests } = await service(path => path.endsWith("/pull")
    ? { body: { deployment: "dep_own", managed: true, source: own, change: { deployment, source: live } } }
    : { body: Object.values(files).find(data => path.endsWith(sourceEntry("", data).sha256))! });
  const printed = output();
  await main(["pull", "support", folder]);
  expect(await Promise.all(live.map(({ path }) => readFile(join(folder, path), "utf8")))).toEqual(["agent", "price after", "new"]);
  await expect(readFile(join(folder, "lib/old.ts"))).rejects.toHaveProperty("code", "ENOENT");
  expect(printed()).toContain("LittleDB changed tools/price.ts, lib/new.ts. Its version is live, so you get that one.\n");
  expect(printed()).toContain("LittleDB also removed lib/old.ts. Delete that from your folder too.\n");
  expect(requests.slice(1).every(({ path }) => path.startsWith("/v1/agents/support/deployments/dep_r_change/source/"))).toBe(true);
  deployment = "other";
  await expect(main(["pull", "support", folder])).rejects.toThrow("invalid production deployment");
});

test.each([".little-workflow/events.db", "tools/.Little-Workflow/artifacts/run.txt"])(
  "pull refuses legacy workflow state at %s before downloading or writing files",
  async (path) => {
    const folder = join(home, "pulled");
    await mkdir(folder);
    await writeFile(join(folder, "agent.ts"), "synthetic local agent");
    const source = [sourceEntry("agent.ts", Buffer.from("synthetic remote agent")),
      sourceEntry(path, Buffer.from("synthetic workflow state"))];
    const { requests } = await service(() => ({ body: { deployment: "dep_fixture", managed: false, source } }));
    output();

    await expect(main(["pull", "support", folder, "--force"]))
      .rejects.toThrow("Redeploy the production branch from the original agent folder with an updated LittleDB CLI, then retry pull.");
    expect(requests.map(({ path }) => path)).toEqual(["/v1/agents/support/pull"]);
    expect(await readdir(folder)).toEqual(["agent.ts"]);
    expect(await readFile(join(folder, "agent.ts"), "utf8")).toBe("synthetic local agent");
  },
);

test("the built CLI pulls mixed knowledge byte for byte and redeploys the folder unchanged", async () => {
  const folder = join(home, "support");
  const agent = Buffer.from(`import { createHarness, localHost } from "@little-stack/harness";
export const managed = { bootstrap: {}, resolveOnly: true, knowledge: true };
export default createHarness({ host: localHost() });\n`);
  const instructions = "Synthetic live instructions.\r\n";
  const stored = Buffer.from([0, 4, 255, 1]);
  const text = "\ufeffSynthetic inline café 雪 🐈\r\n";
  const agentFile = sourceEntry("agent.ts", agent);
  const storedFile = sourceEntry("nested/original.dat", stored);
  const inlineFile = { ...sourceEntry("guide.md", Buffer.from(text)), kind: "inline", text };
  const agentPath = "/v1/agents/support";
  const deploymentPath = `${agentPath}/deployments/dep_fixture`;
  const sourcePath = `${deploymentPath}/source/${agentFile.sha256}`;
  const storedPath = `${deploymentPath}/pull/ver_fixture/knowledge/${storedFile.sha256}`;
  const { url, requests } = await service((path, _body, method) => {
    if (path === `${agentPath}/pull`) return { body: {
      deployment: "dep_fixture", managed: true, source: [agentFile],
      content: { version: "ver_fixture", instructions, knowledge: [storedFile, inlineFile] },
    } };
    if (path === sourcePath) return { body: agent };
    if (path === storedPath) return { body: stored };
    if (path === `${agentPath}/deployments` && method === "POST") return { body: deployed(undefined) };
    return { status: 404, body: {} };
  }, (_path, body, method) => method === "GET" ? { body: { source: [agentFile] } }
    : { body: sourceEntry("instructions.md", body) });
  // Resolve the real local SDK dependencies without adding files to the pulled folder.
  await symlink(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(home, "node_modules"), "dir");
  fixtureGit(home, "init", "-q");
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const run = (...args: string[]) => promisify(execFile)(process.execPath, [cli, ...args], {
    cwd: home, env: { PATH: process.env.PATH, HOME: home, LITTLEDB_URL: url, LITTLEDB_AGENTS_URL: url,
      LITTLEDB_MANAGEMENT_KEY: "ldbm_synthetic_test", LITTLEDB_PROJECT: "project" }, timeout: 10_000,
  });
  const pull = await run("pull", "support", folder);
  expect(pull.stdout).toContain("Pulled 4 file(s)");
  expect(pull.stdout + pull.stderr).not.toContain("Synthetic inline");
  expect(pull.stderr).toBe("");
  expect(requests.map(({ path }) => path)).toEqual([`${agentPath}/pull`, sourcePath, storedPath]);
  const readFolder = () => Promise.all(["agent.ts", "instructions.md", `knowledge/${storedFile.path}`, `knowledge/${inlineFile.path}`]
    .map((path) => readFile(join(folder, path))));
  const pulled = await readFolder();
  expect(pulled).toEqual([agent, Buffer.from(instructions), stored, Buffer.from(text)]);

  const redeploy = await run("deploy", folder);
  expect(redeploy.stdout).toContain("Deployed support v3 to main.");
  expect(redeploy.stderr).toBe("");
  expect(requests.slice(3).map(({ method, path }) => `${method} ${path}`)).toEqual([
    `GET ${agentPath}/deployments/source`, `POST ${agentPath}/deployments/source`, `POST ${agentPath}/deployments`,
  ]);
  expect(requests[4]?.body).toEqual(Buffer.from(instructions));
  expect(requests[5]?.body.manifest).toMatchObject({ managed: true, managedKnowledge: true,
    source: [agentFile, sourceEntry("instructions.md", Buffer.from(instructions))] });
  expect(await readFolder()).toEqual(pulled);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([
  { fields: { kind: "future", sha256: undefined }, error: "Unknown knowledge export file kind" },
  { fields: { kind: "inline" }, error: "Invalid inline knowledge text" },
  { fields: { kind: "inline", text: "\ud800" }, error: "Invalid inline knowledge text" },
  { fields: { kind: "inline", text: "different" }, error: "Inline knowledge did not match" },
  { fields: { kind: "inline", text: "tampered" }, error: "Inline knowledge did not match" },
  { fields: { kind: "inline", text: "original", path: "../outside.md" }, error: "Invalid knowledge export file" },
  { fields: { kind: "inline", text: "original", path: "\ud800.md" }, error: "Invalid knowledge export file" },
  { fields: { kind: "inline", text: "original", path: "STORED.MD" }, error: "conflicting file or directory paths" },
])("pull rejects invalid knowledge before writing ($error)", async ({ fields, error }) => {
  const folder = join(home, "pulled");
  const data = Buffer.from("original");
  const { requests } = await service(() => ({ body: {
    deployment: "dep_fixture", managed: true, source: [sourceEntry("agent.ts", data)],
    content: { version: "ver_fixture", instructions: null, knowledge: [
      sourceEntry("stored.md", data), { ...sourceEntry("inline.md", data), ...fields },
    ] },
  } }));
  await expect(main(["pull", "support", folder])).rejects.toThrow(error);
  expect(requests).toHaveLength(1);
  await expect(readFile(join(folder, "agent.ts"))).rejects.toHaveProperty("code", "ENOENT");
});

test.each([
  { tty: true, manifest: true, installed: false, hint: true },
  { tty: false, manifest: true, installed: false, hint: false },
  { tty: true, manifest: false, installed: false, hint: false },
  { tty: true, manifest: true, installed: true, hint: false },
])("pull install hint with terminal=$tty, manifest=$manifest, and installed=$installed", async ({ tty, manifest, installed, hint }) => {
  const folder = join(home, "pulled");
  const agent = Buffer.from("synthetic agent");
  const packageJson = Buffer.from('{"private":true,"type":"module"}');
  const packageEntry = sourceEntry("package.json", packageJson);
  const source = [sourceEntry("agent.ts", agent), ...(manifest ? [packageEntry] : [])];
  await service((path) => path.endsWith("/pull")
    ? { body: { deployment: "dep_fixture", managed: false, source } }
    : { body: path.endsWith(packageEntry.sha256) ? packageJson : agent });
  if (installed) await mkdir(join(folder, "node_modules"), { recursive: true });

  const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
  Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
  try {
    const printed = output();
    await main(["pull", "support", folder]);
    expect(printed().split("\n").filter((line) => line.startsWith("Run npm install")))
      .toEqual(hint ? ["Run npm install, then littledb deploy."] : []);
  } finally {
    if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
    else Reflect.deleteProperty(process.stdout, "isTTY");
  }
});

test("pull refuses unsafe destinations and checks all file bytes before writing", async () => {
  const folder = join(home, "pulled");
  const outside = join(home, "outside");
  await mkdir(folder);
  await mkdir(outside);
  await writeFile(join(outside, "fixture.txt"), "synthetic marker");
  await symlink(outside, join(folder, "tools"), "dir");
  const data = Buffer.from("fixture");
  let source = [sourceEntry("tools/fixture.txt", data)];
  const { requests } = await service((path) => path.endsWith("/pull")
    ? { body: { deployment: "dep_fixture", managed: false, source } }
    : { body: Buffer.from("different bytes") });
  output();
  await expect(main(["pull", "support", folder, "--force"])).rejects.toThrow("symbolic link");
  expect(requests).toHaveLength(1);
  expect(await readFile(join(outside, "fixture.txt"), "utf8")).toBe("synthetic marker");

  source = [sourceEntry("a.txt", data), sourceEntry("a.txt/fixture.txt", data)];
  await expect(main(["pull", "support", folder])).rejects.toThrow("conflicting");
  source = [sourceEntry("../fixture.txt", data)];
  await expect(main(["pull", "support", folder])).rejects.toThrow("Invalid deployment source");
  source = [sourceEntry("a.txt", data)];
  await expect(main(["pull", "support", folder])).rejects.toThrow("larger than its deployment entry");
  await expect(readFile(join(folder, "a.txt"))).rejects.toHaveProperty("code", "ENOENT");
});
test.each([false, true])(
  "deploy hints are copyable and npx-aware (npx=%s)",
  async (npx) => {
    fixtureGit(home, "init", "-q");
    vi.stubEnv("npm_command", npx ? "exec" : "");
    await service(() => ({
      body: deployed({
        ok: false,
        code: "key_exists",
        reason: "Reporting key exists",
      }),
    }));
    const printed = output();
    await main(["deploy", home, "--branch", "dev", "--rotate-tracing-key"]);
    expect(printed()).toContain(
      `Next: ${commandHint("chat support --branch dev")}`,
    );
    expect(printed()).toContain(
      `To ship it: ${commandHint("promote support dev")}`,
    );
    expect(printed().split("\n")).toContain(
      commandHint(`deploy ${home} --branch dev --rotate-tracing-key`),
    );
    expect(printed()).not.toContain("--rotate-tracing-key.");
  },
);
test.each(["new", "redeployed", "open"])("deployment access guidance for a %s agent", async (kind) => {
  const reply = deployed(undefined);
  reply.deployment.number = kind === "redeployed" ? 2 : 1;
  Object.assign(reply.agent, { users: kind === "open" ? "anonymous" : "signed", allowedOrigins: kind === "open" ? ["*"] : [] });
  const { requests } = await service(() => ({ body: reply }));
  const printed = output();
  await main(["deploy", home, "--no-source", "--branch", "dev"]);
  const command = `littledb settings set support --users anonymous --allowed-origins '["https://app.example"]'`;
  expect(printed().includes("This agent is private")).toBe(kind === "new");
  expect(printed().includes(command)).toBe(kind === "new");
  expect(requests.map(({ method, path }) => [method, path])).toEqual([["POST", "/v1/agents/support/deployments"]]);
});

test("deploys code without its keys and shows what it asked for in vain", async () => {
  const network = {
    deployment: { id: "dep_r_fixture", number: 3, branch: "dev" }, restricted: true, withheld: ["OLD_KEY"], allowed: ["reach api.maps.example with the secret MAPS_KEY"],
    hosts: [{ host: "api.search.example", auth: { header: "x-api-key", secret: "SEARCH_KEY" }, readOnly: true }, { host: "api.weather.example" }],
    refused: [
      { kind: "host", name: "api.orders.example", reason: "Add this host to `network` in agent.ts.", count: 12, lastAt: "2026-12-23T06:44:41.000Z" },
      { kind: "method", name: "POST api.weather.example", reason: "A test with safe tools can't send POST.", count: 1, lastAt: "2026-12-23T06:40:00.000Z" },
    ],
  };
  let deployment: object = { number: 3 };
  const { requests } = await service(path => ({ body: path.includes("/network") ? network : { ...deployed(undefined), deployment } }));
  const printed = output();
  await expect(main(["deploy", home, "--no-source", "--branch", "dev", "--restricted"])).rejects.toThrow("so support v3 runs with its keys.");
  deployment = { number: 3, restricted: true };
  await main(["deploy", home, "--no-source", "--branch", "dev", "--restricted"]);
  expect(requests.at(-1)!.body.restricted).toBe(true);
  expect(printed()).toContain("see what it missed with littledb network support --branch dev");

  await main(["network", "support", "--branch", "dev"]);
  expect(requests.at(-1)!.path).toBe("/v1/agents/support/network?branch=dev");
  expect(printed().split("support v3 on dev: ")[1]).toBe(`its code has no keys and reaches only the hosts below.
Hosts in agent.ts:
  api.search.example, gets SEARCH_KEY in x-api-key, read-only
  api.weather.example
Code that LittleDB changed may also: reach api.maps.example with the secret MAPS_KEY
Secrets that no host gets: OLD_KEY
Refused:
  api.orders.example (12 times, last 2026-12-23 06:44): Add this host to \`network\` in agent.ts.
  POST api.weather.example (once, last 2026-12-23 06:40): A test with safe tools can't send POST.
A host that gets a secret: export const network = { hosts: [{ host: "api.example.com", auth: { bearer: "SECRET_NAME" } }] };
`);
  Object.assign(network, { deployment: { id: "dep_fixture", number: 4, branch: "main" }, restricted: false, withheld: [], refused: network.refused.slice(1) });
  await main(["network", "support"]);
  expect(printed().split("support v4 on main: ")[1]).toContain(`
Refused to code that LittleDB changed:
  POST api.weather.example (once, last 2026-12-23 06:40): A test with safe tools can't send POST.
`);
  expect(printed()).not.toContain("--restricted\n");
  network.refused = [];
  await main(["network", "support"]);
  expect(printed()).toMatch(/To see what the code needs, deploy it to a branch: .* --restricted\n$/);
  await expect(main(["network"])).rejects.toThrow("Usage: littledb network <agent>");
  await expect(main(["deploy", home, "--restricted=no"])).rejects.toThrow("--restricted takes no value.");
});

const change = (state: string, files: string[] = [], proposal: object | null = null) => ({ state, files, proposal });
test.each([
  [change("none"), ""],
  [change("kept", ["tools/price.ts", "lib/tax.ts"]), "  LittleDB's change to tools/price.ts, lib/tax.ts works with your new code and stays live.\n"],
  [change("yours", ["tools/price.ts"]), "  Your code now has LittleDB's change to tools/price.ts itself.\n"],
  [change("set_aside", ["tools/price.ts"], { id: "prop_1", title: "Fix the price" }),
    "  You changed tools/price.ts after LittleDB did, so your version is live.\n  LittleDB offers its change again on your new code: littledb review proposal prop_1\n"],
  [change("set_aside"), "  LittleDB's change to the code doesn't work with your new code, so only your code runs.\n"],
])("a deploy to production says what became of LittleDB's change: $state", async (last, line) => {
  const real = setTimeout;
  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => real(run, ms === 2000 ? 0 : ms)) as typeof setTimeout);
  let looks = 0;
  const reply = { ...deployed(undefined), deployment: { id: "dep_next", number: 3 }, changedCode: true };
  reply.branch.production = true;
  const { requests } = await service((path, _body, method) => ({ body: path.endsWith("/deployments") ? reply
    : method === "POST" ? { running: true } : looks++ ? last : change("running") }));
  const printed = output();
  await main(["deploy", home, "--no-source"]);
  timer.mockRestore();
  expect(printed().split("(main is production)\n")[1]!.split("Next: ")[0]).toBe(line);
  expect(requests.slice(1).map(({ method, path, body }) => [method, path, body])).toEqual([
    ["POST", "/v1/agents/support/deployed", { deployment: "dep_next" }],
    ["GET", "/v1/agents/support/deployed", undefined], ["GET", "/v1/agents/support/deployed", undefined],
  ]);
});

test("deploy --exact drops LittleDB's change, and says so when there is none", async () => {
  const reply = { ...deployed(undefined), deployment: { id: "dep_next", number: 3 }, changedCode: true as boolean | undefined };
  reply.branch.production = true;
  let refused = false;
  const { requests } = await service((path, _body, method) => path.endsWith("/deployments") ? { body: reply }
    : refused ? { status: 403, body: { error: { message: "This key can't drop a change." } } }
    : { body: method === "POST" ? { running: true } : change("dropped", ["tools/price.ts"]) });
  const printed = output();
  await main(["deploy", home, "--no-source", "--exact"]);
  expect(requests[1]!.body).toEqual({ deployment: "dep_next", exact: true });
  expect(printed()).toContain("  LittleDB's change to tools/price.ts is gone. Only your code runs.\n");

  refused = true;
  await expect(main(["deploy", home, "--no-source", "--exact"])).rejects.toThrow("This key can't drop a change.");
  await main(["deploy", home, "--no-source"]);
  expect(printed()).toContain("warning: Your code is deployed. LittleDB couldn't say what became of its own change to it:");

  requests.length = 0;
  reply.changedCode = undefined;
  await main(["deploy", home, "--no-source", "--exact"]);
  expect(printed()).toContain("LittleDB has no change to this agent's code, so there was nothing to drop.");
  reply.branch.production = false;
  await main(["deploy", home, "--no-source", "--branch", "dev", "--exact"]);
  expect(printed()).toContain("LittleDB changes only the code in production. --exact did nothing on dev.");
  expect(requests).toHaveLength(2);
  await expect(main(["deploy", home, "--exact=yes"])).rejects.toThrow("--exact takes no value.");
});

test("a workspace rotates the project's key only on its first deployment", async () => {
  fixtureGit(home, "init", "-q");
  const { requests } = await service(() => ({
    body: deployed({ ok: true, project: "project" }),
  }));
  output();
  await main([
    "deploy",
    home,
    "--all",
    "--branch",
    "dev",
    "--rotate-tracing-key",
  ]);
  expect(requests.filter((r) => r.path.endsWith("/deployments")).map((r) => r.body.rotateTracingKey)).toEqual([
    true,
    undefined,
  ]);
});
test("empty agents hints use the versioned npx command", async () => {
  vi.stubEnv("npm_command", "exec");
  await service(() => ({ body: { agents: [] } }));
  const printed = output();
  await main(["agents"]);
  expect(printed()).toContain(commandHint("deploy <folder>"));
});

const versionControlOrigin = "https://control.fixture.invalid";
const versionAgentUrl = `${fixtureAgents}/v1/agents/support`;
const versionSubjectUrl = `${versionControlOrigin}/v1/subjects/harness%3Asupport`;
const versionCreatedAt = "2026-12-18T13:20:00.000Z";
const mainCode = {
  id: "dep_main_fixture", number: 7, branch: "main", createdAt: versionCreatedAt,
  message: "Production deploy", git: { commit: "abcdef012345", dirty: true }, manifest: { schedules: [] },
};
const devCode = { ...mainCode, id: "dep_dev_fixture", number: 9, branch: "dev", message: "Preview deploy" };
const versionAgent = {
  agent: {
    name: "support", productionBranch: "main", production: mainCode, productionUrl: `${fixtureAgents}/c/lc_example`,
    users: "signed", allowedOrigins: [], deployments: [devCode, mainCode], branches: [
      { name: "main", deployment: mainCode, production: true, url: `${fixtureAgents}/c/lc_example` },
      { name: "dev", deployment: devCode, production: false, url: `${fixtureAgents}/c/lc_preview` },
    ],
  },
};
const reviewVersion = {
  id: "ver_review_fixture", number: 2, status: "approved", origin: "reviewer", createdAt: versionCreatedAt,
  summary: "\x1b[31mClarify delivery\x1b[0m\n\u009b32mwindows.\u009b0m\u2028For every order.\u202e",
  decisionNote: "A different note", createdBy: "private-actor-fixture",
};
const trialVersion = {
  id: "ver_trial_fixture", number: 3, status: "trial", origin: "human", createdAt: versionCreatedAt,
  summary: " \n\x1b[31m \x1b[0m", decisionNote: "Trial note\r\nfor the team.",
};
const productionPrompt = {
  channel: "production", liveVersionId: reviewVersion.id, updatedAt: "2026-12-19T14:00:23.000Z",
  trialVersionId: trialVersion.id, trialWeight: 0.125,
};
const subjectVersionFixture = {
  versions: [reviewVersion, { ...reviewVersion, id: "ver_sdk_fixture", number: 1, origin: "sdk", status: "retired", summary: "Code seed" }, trialVersion],
  releases: [{ ...productionPrompt, channel: "dev", liveVersionId: trialVersion.id, trialVersionId: null, trialWeight: 0 }, productionPrompt],
  events: [{ reason: "private-event-fixture" }],
};

function mockVersionReads() {
  return vi.spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected request in the code and prompt versions fixture"))
    .mockResolvedValueOnce(Response.json(versionAgent));
}

test("status keeps the production code line and shows the LittleDB production version and trial below it", async () => {
  await saveParityLogin(versionControlOrigin);
  const fetch = mockVersionReads().mockResolvedValueOnce(Response.json(subjectVersionFixture));
  const stdout = output();
  await main(["status", "support", "--project", "fixture"]);

  expect(stdout().split("\n").slice(0, 5)).toEqual([
    "support",
    `  production: main v7  ${fixtureAgents}/c/lc_example`,
    "  prompt: LittleDB v2, made by LittleDB, live since 2026-12-19 14:00 UTC — Clarify delivery windows. For every order.",
    "  trial: LittleDB v3, 12.5% of traffic",
    "  users: signed   origins: ",
  ]);
  expect(stdout()).toContain("  schedules: none on production\n  branches:\n");
  expect(fetch.mock.calls).toEqual([
    [versionAgentUrl, { method: "GET", headers: { authorization: "Bearer ldbm_terminal_fixture", "x-littledb-project": "fixture" } }],
    [versionSubjectUrl, { method: "GET", redirect: "error", headers: { authorization: "Bearer ldbm_terminal_fixture", "x-littledb-project": "fixture" } }],
  ]);
});

test("versions filters code by branch and lists LittleDB versions newest first with safe notes", async () => {
  await saveParityLogin(versionControlOrigin);
  const otherVersions = [
    { ...reviewVersion, id: "ver_agent_fixture", number: 4, origin: "agent", status: "draft", summary: null,
      decisionNote: `Saved ${reviewVersion.id} for prp_${"0".repeat(26)} with ldbm_terminal_fixture and ldbm_${"x".repeat(24)}.` },
    { ...reviewVersion, id: "ver_system_fixture", number: 5, origin: "system", status: "rejected", summary: "a".repeat(200) },
  ];
  const fetch = mockVersionReads().mockResolvedValueOnce(Response.json({
    ...subjectVersionFixture, versions: [...subjectVersionFixture.versions, ...otherVersions],
  }));
  const stdout = output();
  await main(["versions", "support", "--branch", "main"]);

  expect(stdout()).toBe([
    "Code deployments",
    "v7    main                 2026-12-18 13:20  abcdef0+ Production deploy  [serving: main*]",
    "LittleDB versions",
    `  v5  rejected  made by LittleDB  2026-12-18 13:20 UTC — ${"a".repeat(159)}…`,
    "  v4  draft  made by an agent  2026-12-18 13:20 UTC — Saved [redacted] for [redacted] with [redacted] and [redacted].",
    "  v3  trial  made by a person  2026-12-18 13:20 UTC [trial 12.5%] — Trial note for the team.",
    "  v2  approved  made by LittleDB  2026-12-18 13:20 UTC [live] — Clarify delivery windows. For every order.",
    "  v1  retired  from code  2026-12-18 13:20 UTC — Code seed",
    "",
  ].join("\n"));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([versionAgentUrl, versionSubjectUrl]);
});

test("status can look up a live version older than the subject's recent history", async () => {
  await saveParityLogin(versionControlOrigin);
  const fetch = mockVersionReads()
    .mockResolvedValueOnce(Response.json({ ...subjectVersionFixture, versions: [trialVersion] }))
    .mockResolvedValueOnce(Response.json({ version: { ...reviewVersion, content: "private prompt fixture" } }));
  const stdout = output();
  await main(["status", "support"]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([versionAgentUrl, versionSubjectUrl, `${versionSubjectUrl}/versions/${reviewVersion.id}`]);
  expect(stdout()).toContain("prompt: LittleDB v2, made by LittleDB, live since");
  expect(stdout()).not.toContain("private prompt fixture");
});

test.each(["status", "versions"])("%s reports none yet for a missing subject and an empty history", async (command) => {
  await saveParityLogin(versionControlOrigin);
  const fetch = mockVersionReads().mockResolvedValueOnce(Response.json({
    error: { code: "not_found", message: "Harness or workflow not found" },
  }, { status: 404 })).mockResolvedValueOnce(Response.json(versionAgent))
    .mockResolvedValueOnce(Response.json({ versions: [], releases: [] }));
  const stdout = output();
  await main([command, "support"]);
  await main([command, "support"]);
  expect(stdout().match(/none yet/g)).toHaveLength(2);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([versionAgentUrl, versionSubjectUrl, versionAgentUrl, versionSubjectUrl]);
});

test("an agents-only key skips the LittleDB read locally", async () => {
  vi.stubEnv("LITTLEDB_AGENTS_URL", fixtureAgents);
  const fetch = mockVersionReads().mockResolvedValueOnce(Response.json(versionAgent));
  const stdout = output();
  const flags = ["--key", "ldbak_synthetic_agents_only"];
  await main(["status", "support", ...flags]);
  await main(["versions", "support", ...flags]);
  expect(stdout().match(/LittleDB versions: unavailable with an agents-only key/g)).toHaveLength(2);
  expect(stdout()).toContain("production: main v7");
  expect(stdout()).toContain("Preview deploy  [serving: dev]");
  expect(stdout()).not.toContain("ldbak_");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([versionAgentUrl, versionAgentUrl]);
});

test.each([
  [401, "Sign in or send an API key."], [403, "This needs the read permission."],
  [404, "Project not found"], [503, "Read unavailable."],
])("keeps a LittleDB subject read failure visible (HTTP %s)", async (status, message) => {
  await saveParityLogin(versionControlOrigin);
  mockVersionReads().mockResolvedValueOnce(Response.json({ error: { message } }, { status }));
  const stdout = output();
  await expect(main(["versions", "support"])).rejects.toThrow(`LittleDB ${status}: ${message}`);
  expect(stdout()).toContain("Code deployments");
  expect(stdout()).not.toContain("none yet");
});

test.each([null, { ...subjectVersionFixture, versions: [{ ...reviewVersion, origin: "\x1b[31m" }] },
  { ...subjectVersionFixture, releases: [{ ...productionPrompt, trialWeight: 125 }] },
])("rejects malformed LittleDB subject versions without printing their fields", async (body) => {
  await saveParityLogin(versionControlOrigin);
  mockVersionReads().mockResolvedValueOnce(Response.json(body));
  const stdout = output();
  await expect(main(["versions", "support"])).rejects.toThrow("LittleDB returned invalid subject versions.");
  expect(stdout()).not.toMatch(/none yet|\x1b|ver_review_fixture/);
});

test("an offline LittleDB origin remains a read failure", async () => {
  await saveParityLogin(versionControlOrigin);
  mockVersionReads().mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }));
  const stdout = output();
  await expect(main(["status", "support"])).rejects.toThrow(`Request to ${versionControlOrigin} failed`);
  expect(stdout()).toContain("  branches:");
  expect(stdout()).toContain("Production deploy");
  expect(stdout()).not.toContain("none yet");
});

test("version reads keep the saved LittleDB origin and do not discover an unknown one", async () => {
  await saveParityLogin(versionControlOrigin);
  const fetch = mockVersionReads().mockResolvedValueOnce(Response.json(versionAgent));
  output();
  await expect(main(["status", "support", "--littledb-url", "https://other.fixture.invalid"])).rejects.toThrow("You are signed in to");
  await rm(join(home, ".config/littledb/config.json"));
  vi.stubEnv("LITTLEDB_AGENTS_URL", fixtureAgents);
  await expect(main(["versions", "support", "--key", "ldbm_synthetic_test", "--project", "fixture"]))
    .rejects.toThrow("Where is LittleDB?");
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([versionAgentUrl, versionAgentUrl]);
});

const missingAgent = "support.v2_test";
const deployMissingAgent = `deploy <folder> --name ${missingAgent}`;
const missingAgentReason = `No agent named ${missingAgent}. Deploy it first: `;
const missingAgentError = `${missingAgentReason}littledb-agents ${deployMissingAgent}`;

test.each([
  { npmCommand: "" },
  { npmCommand: "exec" },
  { npmCommand: "dlx" },
])(
  "formats the missing-agent deploy hint (npm_command=$npmCommand)",
  async ({ npmCommand }) => {
    vi.stubEnv("npm_command", npmCommand);
    await service(() => ({
      status: 404,
      body: { error: { message: missingAgentError } },
    }));

    const expected = missingAgentReason + commandHint(deployMissingAgent);
    await expect(main(["status", missingAgent])).rejects.toHaveProperty(
      "message",
      `404: ${expected}`,
    );
  },
);

test.each([
  {
    status: 404,
    name: missingAgent,
    error: `Custom error: ${missingAgentError}`,
  },
  { status: 404, name: "other-agent", error: missingAgentError },
  { status: 403, name: missingAgent, error: missingAgentError },
])(
  "preserves other Agent API errors ($status, $name)",
  async ({ status, name, error }) => {
    await service(() => ({ status, body: { error } }));
    await expect(main(["status", name])).rejects.toHaveProperty(
      "message",
      `${status}: ${error}`,
    );
  },
);

test.each([
  ["schedules", "support"],
  ["credits"],
  ["limits", "support"],
  ["retention", "support"],
  ["webhooks", "support"],
  ["email", "support"],
  ["user-secret", "support"],
])("developer command %s reaches its handler", async (...args) => {
  const { requests } = await service(() => ({
    status: 404,
    body: { error: "handler reached" },
  }));
  await expect(main(args)).rejects.toThrow("404: handler reached");
  expect(requests.length).toBeGreaterThan(0);
});
test("preserves non-scope 403 reasons", async () => {
  const { url } = await service(() => ({
    status: 403,
    body: { error: "End-user deletion is disabled." },
  }));
  await expect(
    main(["agents", "--url", url, "--key", "ldbak_synthetic"]),
  ).rejects.toThrow(/^403: End-user deletion is disabled\.$/);
});
test("adds sign-in guidance only for a scope refusal", async () => {
  vi.stubEnv("npm_command", "exec");
  await service(() => ({
    status: 403,
    body: { error: "This needs a management key with the deploy scope." },
  }));
  await expect(main(["agents"])).rejects.toThrow(commandHint("login"));
});
test("piped chat failure exits the compiled command with status one", async () => {
  const { url } = await service((path) =>
    path.endsWith("/chat")
      ? { status: 400, body: { error: "The model key is not set." } }
      : { body: { agent: "support", branch: "dev", version: { number: 1 } } },
  );
  // Vitest global setup builds the actual entry point so a clean checkout cannot test stale or absent output.
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const result = await new Promise<{ code: number | null; stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, [cli, "chat", url], {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      });
      let stderr = "";
      child.stdout.resume();
      child.stderr.on("data", (data) => {
        stderr += String(data);
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stderr }));
      child.stdin.end("hello\n");
    },
  );
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("The model key is not set.");
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("a failed first workspace deployment never repeats a requested rotation", async () => {
  fixtureGit(home, "init", "-q");
  let attempts = 0;
  const { requests } = await service(() => {
    attempts++;
    return attempts === 1
      ? { status: 500, body: { error: "Deployment answer lost." } }
      : { body: deployed({ ok: true, project: "project" }) };
  });
  output();
  await expect(
    main(["deploy", home, "--all", "--branch", "dev", "--rotate-tracing-key"]),
  ).rejects.toThrow("Workspace deployment incomplete");
  expect(requests.filter((r) => r.path.endsWith("/deployments")).map((request) => request.body.rotateTracingKey)).toEqual([
    true,
    undefined,
  ]);
});

test("npx help pins hints to this package's own version", async () => {
  vi.stubEnv("npm_command", "exec");
  const printed = output();
  await main(["help"]);
  expect(printed()).toMatch(
    /npx @little-stack\/littledb@\d+\.\d+\.\d+[^ ]* <command>/,
  );
  expect(printed()).not.toContain("@alpha");
});

async function isolatedServer(
  handler: (path: string, authorization: string | undefined) => unknown,
) {
  const requests: Array<{ path: string; authorization: string | undefined }> =
    [];
  const server = createServer((req, res) => {
    requests.push({ path: req.url!, authorization: req.headers.authorization });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(handler(req.url!, req.headers.authorization)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  return {
    url: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    requests,
  };
}

test("never sends an agents key to LittleDB", async () => {
  const control = await isolatedServer(() => ({ models: [], agents: [] }));
  const service = await isolatedServer(() => ({ littledbUrl: control.url }));
  vi.stubEnv("LITTLEDB_AGENTS_URL", service.url);
  vi.stubEnv("LITTLEDB_URL", control.url);
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_project_only");
  output();
  await main(["models", "--key", "ldbak_flag_only"]);
  expect(control.requests[0]?.authorization).toBe("Bearer ldb_project_only");
  expect(service.requests).toEqual([]);
});

test("workspace repair prints once after the final agent", async () => {
  fixtureGit(home, "init", "-q");
  await service(() => ({
    body: deployed({
      ok: false,
      code: "partial_secrets",
      reason: "Incomplete reporting",
    }),
  }));
  const printed = output();
  await main(["deploy", home, "--all", "--branch", "dev"]);
  const text = printed();
  expect(text.match(/Repair \(the old tracing key/g)).toHaveLength(1);
  expect(text.match(/--rotate-tracing-key/g)).toHaveLength(1);
  expect(text.indexOf("Repair (")).toBeGreaterThan(text.lastIndexOf("Next:"));
});

test("pnpm dlx hints retain the installed package version", () => {
  vi.stubEnv("npm_command", "dlx");
  expect(commandHint("status support")).toBe(
    "pnpm dlx @little-stack/littledb@0.2.0-alpha.55 status support",
  );
});

test("trigger commands use the LittleDB project origin and keep the owner-qualified address", async () => {
  const receipt = { status: "queued", runId: "run_fixture", wakeId: "wake_fixture" };
  const { url, requests } = await service(() => ({ body: receipt }));
  vi.stubEnv("LITTLEDB_AGENTS_URL", "https://agents.fixture.invalid");
  const stdout = output();
  const owner = "u:fixture/a";
  const target = "/v1/agents/support/triggers/u%3Afixture%2Fa/check";
  const options = ["--owner", owner, "--scope", "branch:dev", "--json"];
  await main(["triggers", "run", "support", "check", ...options, "--fire", "--url", url]);
  expect(JSON.parse(stdout())).toEqual(receipt);
  await main(["triggers", "show", "support", "check", ...options, "--source"]);
  await main(["triggers", "logs", "support", "check", ...options, "--cursor", "next&owner=fixture"]);
  for (const command of ["pause", "resume", "approve", "decline", "remove"]) {
    await main(["triggers", command, "support", "check", ...options]);
  }
  await main(["triggers", "approval", "support", "ask", "--scope", "branch:dev", "--json"]);
  expect(requests).toEqual([
    { method: "POST", path: target + "/run?scope=branch%3Adev", body: { fire: true } },
    { method: "GET", path: target + "/snapshot?scope=branch%3Adev", body: undefined },
    { method: "GET", path: target + "/logs?cursor=next%26owner%3Dfixture&scope=branch%3Adev", body: undefined },
    ...["pause", "resume", "approve", "decline"].map(action => ({
      method: "POST", path: target + "/" + action + "?scope=branch%3Adev", body: undefined,
    })),
    { method: "DELETE", path: target + "?scope=branch%3Adev", body: undefined },
    { method: "PUT", path: "/v1/agents/support/triggers/approval?scope=branch%3Adev", body: { mode: "ask" } },
  ]);
});

test("project trigger list uses one read and forwards the failing filter and cursor", async () => {
  const item = { agent: "support", kind: "trigger", status: "pending", id: "example", nextAt: null };
  const page = { items: [item], nextCursor: "next&scope=preview" };
  const { requests } = await service(() => ({ body: page }));
  const stdout = output();
  await main(["triggers"]);
  expect(stdout()).toContain("support  trigger example  pending");
  expect(stdout()).toContain("Next cursor next&scope=preview");
  const jsonStart = stdout().length;
  await main(["triggers", "--failing", "--cursor", page.nextCursor, "--json"]);
  expect(JSON.parse(stdout().slice(jsonStart))).toEqual(page);
  await expect(main(["triggers", "support", "--failing"])).rejects.toThrow(/Unknown triggers flag/);
  expect(requests).toEqual([
    { method: "GET", path: "/v1/triggers", body: undefined },
    { method: "GET", path: "/v1/triggers?cursor=next%26scope%3Dpreview&filter=failing", body: undefined },
  ]);
});

test("trigger list forwards filters and prints the complete JSON page", async () => {
  const capBlock = { reason: "project_cap", resetsAt: Date.parse("2027-01-01T00:00:00.000Z") };
  const page = { approval: "ask", summary: {}, items: [
    { kind: "trigger", id: "check", owner: "u:fixture/a", scope: "production", status: "armed", checkStatus: "deferred", capBlock },
  ], nextCursor: "next" };
  const { requests } = await service(() => ({ body: page }));
  const stdout = output();
  await main(["triggers", "support", "--owner", "u:fixture/a", "--status", "armed", "--scope", "production", "--json"]);
  expect(JSON.parse(stdout())).toEqual(page);
  expect(requests).toEqual([{ method: "GET", path: "/v1/agents/support/triggers?scope=production&status=armed&owner=u%3Afixture%2Fa", body: undefined }]);
  await main(["triggers", "support"]);
  expect(stdout()).toContain('trigger check  armed  owner "u:fixture/a"  scope production  project cap resets at 2027-01-01T00:00:00.000Z');
});

test("trigger detail and logs retain the cap reason and epoch milliseconds in both output modes", async () => {
  const capBlock = { reason: "user_cap", resetsAt: Date.parse("2026-12-11T00:00:00.000Z") };
  const detail = { id: "check", status: "armed", checkStatus: "deferred", capBlock };
  const log = { at: "2026-12-10T12:00:00.000Z", status: "deferred", capBlock };
  const logs = { items: [log], nextCursor: null };
  await service(path => ({ body: path.includes("/logs?") ? logs : detail }));
  const stdout = output();
  const address = ["support", "check", "--owner", "u:fixture", "--scope", "branch:dev"];
  await main(["triggers", "show", ...address]);
  expect(JSON.parse(stdout())).toEqual(detail);
  await main(["triggers", "logs", ...address]);
  expect(stdout()).toContain(JSON.stringify(log));
  const start = stdout().length;
  await main(["triggers", "logs", ...address, "--json"]);
  expect(JSON.parse(stdout().slice(start))).toEqual(logs);
});

test.each([
  { reason: "turn_incomplete", log: { status: "turn_incomplete" },
    why: "The turn failed or was interrupted. It won't retry.", logWords: "Turn failed or interrupted" },
  { reason: "receiver_unavailable", log: { status: "refused", reason: "receiver_unavailable" },
    why: "The service couldn't deliver the trigger.", logWords: "The service couldn't deliver the trigger." },
])("trigger commands describe $reason in plain language and retain the wire values with --json", async ({ reason, log, why, logWords }) => {
  const agent = "synthetic-agent";
  const id = "synthetic-trigger";
  const owner = "u:synthetic-owner";
  const detail = { kind: "trigger", id, owner, scope: "production", status: "failed", reason };
  const page = { approval: "auto", items: [detail], nextCursor: null };
  const logs = { items: [{ at: "2031-04-05T12:00:00.000Z", wakeId: "synthetic-wake", ...log }], nextCursor: null };
  await service(path => ({ body: path.endsWith("/logs") ? logs : path.endsWith("/triggers") ? page : detail }));
  const stdout = output();
  const address = [agent, id, "--owner", owner];

  for (const [args, words, json] of [
    [[agent], why, page], [["show", ...address], why, detail], [["logs", ...address], logWords, logs],
  ] as const) {
    const start = stdout().length;
    await main(["triggers", ...args]);
    expect(stdout().slice(start)).toContain(words);
    expect(stdout().slice(start)).not.toContain(reason);
    const jsonStart = stdout().length;
    await main(["triggers", ...args, "--json"]);
    expect(JSON.parse(stdout().slice(jsonStart))).toEqual(json);
  }
});

test("human trigger failure output omits unknown reasons and diagnostic text", async () => {
  const diagnostic = "synthetic private diagnostic";
  const detail = { id: "synthetic-trigger", status: "failed", reason: diagnostic, message: diagnostic };
  const page = { approval: "auto", items: [{ kind: "trigger", ...detail }], nextCursor: null };
  const logs = { items: [{ status: "refused", reason: diagnostic, message: diagnostic }], nextCursor: null };
  await service(path => ({ body: path.endsWith("/logs") ? logs : path.endsWith("/triggers") ? page : detail }));
  const stdout = output();
  const address = ["synthetic-agent", "synthetic-trigger", "--owner", "u:synthetic-owner"];

  await main(["triggers", "synthetic-agent"]);
  await main(["triggers", "show", ...address]);
  await main(["triggers", "logs", ...address]);
  expect(stdout()).not.toContain(diagnostic);
});

test("trigger force requires an owner and sends one request when project write is denied", async () => {
  const { requests } = await service(() => ({ status: 403, body: { error: { message: "Project write required." } } }));
  await expect(main(["triggers", "run", "support", "check", "--fire"])).rejects.toThrow(/owner/);
  await expect(main(["triggers", "show", "support", "check", "--owner", "u:fixture", "--fire"])).rejects.toThrow(/Unknown triggers flag/);
  expect(requests).toHaveLength(0);
  await expect(main(["triggers", "run", "support", "check", "--owner", "u:fixture", "--fire"])).rejects.toThrow(/Project write required/);
  expect(requests).toHaveLength(1);
});

test("trigger writes use the saved terminal login and its selected project", async () => {
  await mkdir(join(home, ".config/littledb"), { recursive: true });
  await writeFile(join(home, ".config/littledb/config.json"), JSON.stringify({
    url: "https://control.fixture.invalid", key: "ldbm_terminal_fixture",
    agentsUrl: null, project: { slug: "fixture" }, scopes: ["read", "deploy"],
  }));
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected network request"))
    .mockResolvedValueOnce(Response.json({ status: "queued", runId: "run_fixture" }, { status: 202 }));
  const stdout = output();
  await main(["triggers", "run", "support", "check", "--owner", "u:fixture", "--scope", "branch:dev", "--fire", "--json"]);
  expect(JSON.parse(stdout())).toEqual({ status: "queued", runId: "run_fixture" });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(
    "https://control.fixture.invalid/v1/agents/support/triggers/u%3Afixture/check/run?scope=branch%3Adev",
    expect.objectContaining({
      method: "POST", body: JSON.stringify({ fire: true }),
      headers: expect.objectContaining({ authorization: "Bearer ldbm_terminal_fixture", "x-littledb-project": "fixture" }),
    }),
  );
});

test("trigger scope defaults only when absent and rejects conflicting or empty flags before sending", async () => {
  const page = { approval: "ask", summary: {}, items: [], nextCursor: null };
  const { requests } = await service(() => ({ body: page }));
  output();
  await expect(main(["triggers", "support", "--scope="])).rejects.toThrow(/Invalid trigger scope/);
  await expect(main(["triggers", "support", "--scope", "production", "--scope=branch:dev"])).rejects.toThrow(/Choose one trigger scope/);
  await expect(main(["triggers", "approval", "support", "ask", "--scope", "branch:outside/dev"])).rejects.toThrow(/Invalid trigger scope/);
  expect(requests).toHaveLength(0);
  await main(["triggers", "support", "--json"]);
  await main(["triggers", "approval", "support", "ask", "--json"]);
  expect(requests).toEqual([
    { method: "GET", path: "/v1/agents/support/triggers", body: undefined },
    { method: "PUT", path: "/v1/agents/support/triggers/approval", body: { mode: "ask" } },
  ]);
});

test("built organization and project commands use the saved origin, keep scope and print only selected fields", async () => {
  const createdAt = "2026-01-01T00:00:00.000Z";
  const organization = { id: "org1", slug: "sample", name: "Sample" };
  const project = { id: "prj_sample", slug: "sandbox", name: "Sandbox", createdAt };
  const keys = [{ id: "mkey_fixture", scopes: ["read"], status: "active", createdAt, expiresAt: null, lastUsedAt: null, revokedAt: null }];
  const events = [{ at: createdAt, action: "project_created", targetType: "project" }];
  const extra = { key: "ldbm_synthetic_private", hash: "private", prefix: "private", terminal: { device: "private" },
    email: "private@example.test", data: { private: true }, targetId: "private", actor: "private", settings: { private: true } };
  const cases = [
    { args: ["orgs", "create", "Sample", "--slug", "sample"], method: "POST", path: "/v1/org",
      body: { name: "Sample", slug: "sample" }, reply: { organization, project }, output: { organization, project: { id: project.id, name: project.name, slug: project.slug } } },
    { args: ["orgs", "rename", "Sample"], method: "PATCH", path: "/v1/org", body: { name: "Sample" }, reply: { organization } },
    { args: ["projects"], path: "/v1/org/projects", reply: { projects: [{ ...project, ...extra }] }, output: { projects: [project] } },
    { args: ["projects", "create", "Sandbox", "--slug", "sandbox"], method: "POST", path: "/v1/org/projects",
      body: { name: "Sandbox", slug: "sandbox" }, reply: { project } },
    { args: ["projects", "show", "--project", "sandbox"], path: "/v1/settings?projectOnly=true", selected: "sandbox",
      reply: { project: { ...project, role: "owner", ...extra } }, output: { project: { ...project, role: "owner" } } },
    { args: ["projects", "members"], path: "/v1/members", selected: "signed-in",
      reply: { members: [{ role: "member", count: 3, ...extra }] }, output: { members: [{ role: "member", count: 3 }] } },
    { args: ["projects", "rename", "Sandbox"], method: "PATCH", path: "/v1/settings", selected: "signed-in",
      body: { name: "Sandbox" }, reply: { ok: true, ...extra }, output: { ok: true } },
    { args: ["keys", "list"], path: "/v1/org/management-keys", reply: { keys: [{ ...keys[0], ...extra, name: "private" }] }, output: { keys } },
    { args: ["audit", "--limit", "1"], path: "/v1/org/audit?limit=1",
      reply: { events: [{ ...events[0], ...extra }], nextCursor: "YQ" }, output: { events, nextCursor: "YQ" } },
    { args: ["audit", "--project", "sandbox", "--cursor", "YQ"], path: "/v1/audit?history=true&cursor=YQ", selected: "sandbox",
      reply: { events, nextCursor: null } },
  ];
  const headers: IncomingHttpHeaders[] = [];
  const { url, requests } = await service((_path, _body, _method, h) => {
    headers.push(h);
    return { body: cases[headers.length - 1]?.reply };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, { LITTLEDB_MANAGEMENT_KEY: "ldbm_unused_fixture" });
  for (const [index, row] of cases.entries()) {
    const { stdout, stderr } = await cli(...row.args, "--json");
    expect(stderr).toBe("");
    expect(JSON.parse(stdout)).toEqual(row.output ?? row.reply);
    expect(requests[index]).toEqual({ path: row.path, method: row.method ?? "GET", body: row.body });
    expect(headers[index]?.authorization).toBe("Bearer ldbm_terminal_fixture");
    expect(headers[index]?.["x-littledb-project"]).toBe(row.selected);
  }
  expect(requests).toHaveLength(cases.length);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.runIf(process.platform !== "win32")("a reader that closes the pipe early ends the CLI without a stack trace", async () => {
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
  const { stderr } = await promisify(execFile)("sh", ["-c", '("$0" "$1" --help; echo "exit $?" >&2) | true', process.execPath, cli],
    { env: { HOME: home, PATH: process.env.PATH } });
  expect(stderr).toBe("exit 141\n");
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("administration help and invalid or out-of-scope operations do not contact a service", async () => {
  const { url, requests } = await service(() => ({ body: {} }));
  const stdout = output();
  await main(["help"]);
  for (const command of ["projects", "orgs", "keys", "audit"]) {
    await main([command, "--help"]);
    expect(stdout()).toContain(`Usage: littledb ${command}`);
  }
  await expect(main(["keys", "list"])).rejects.toThrow("login");
  await saveParityLogin(url);
  for (const args of [
    ["keys", "create"], ["keys", "revoke", "fixture"], ["projects", "delete", "fixture"], ["orgs", "create", " "],
    ["orgs", "rename", "Fixture", "--slug", "new"], ["projects", "create", "Fixture"], ["projects", "show", "--project", "../other"],
    ["projects", "rename", "Fixture", "--policy", "{}"], ["audit", "--project"], ["audit", "--limit", "101"],
    ["audit", "--cursor", "invalid&cursor"], ["audit", "--project", "one", "--project", "two"],
  ]) await expect(main(args)).rejects.toThrow("Usage:");
  vi.stubEnv("LITTLEDB_URL", "https://elsewhere.invalid");
  await expect(main(["orgs", "rename", "Fixture"])).rejects.toThrow("different LittleDB origin");
  expect(requests).toEqual([]);
});

test("admin commands hide unexpected key fields and response errors, and surface the next audit cursor", async () => {
  const responses = [
    { body: { events: [{ at: "2026-01-01T00:00:00.000Z", action: "setup", targetType: null, actor: "private" }], nextCursor: "YQ" } },
    { body: { keys: [{ id: "ldbm_terminal_fixture" }] } },
    { status: 403, body: { error: { message: "private" } } },
    { status: 307, body: { error: "private" } },
  ];
  const { url } = await service(() => responses.shift()!);
  await saveParityLogin(url);
  const stdout = output();
  await main(["audit"]);
  expect(stdout()).toContain("Next page with --cursor YQ");
  expect(stdout()).not.toContain("private");
  await expect(main(["keys", "list", "--json"])).rejects.toThrow(/^LittleDB returned an invalid response\.$/);
  await expect(main(["keys", "list", "--verbose"])).rejects.toThrow(/^LittleDB API returned HTTP 403\. The saved sign-in lacks permission for this request\.$/);
  await expect(main(["projects", "list"])).rejects.toThrow("Redirects are disabled.");
});

test("review propose and proposal preserve the brief and pair titles in risk order", async () => {
  const brief = {
    problem: "Refunds start too early",
    counts: [{ label: "Late deliveries", failing: 2, of: 3 }, { label: "On time", failing: 0, of: 5 }],
    risk: "Some returns may need manual checks",
  };
  const proposal = { id: "prp_fixture", status: "open", brief };
  const input = { subject: "harness:desk", title: "Use delivery dates", changes: { system: "Fixture" }, brief };
  const review = { summary: "Check exceptions", risks: ["Missing dates", "Extra checks"], riskTitles: ["Timing", "Workload"] };
  const { requests } = await service((_path, _body, method) => ({
    body: { proposal: method === "POST" ? proposal : { ...proposal, review, evidence: ["private quote"] }, candidate: "private candidate" },
  }));
  const path = join(home, "proposal.json");
  await writeFile(path, JSON.stringify(input));
  const stdout = output();
  await main(["review", "propose", path, "--run", "rvw_fixture"]);
  await main(["review", "proposal", "prp_fixture"]);
  expect(requests).toEqual([
    { method: "POST", path: "/v1/review/proposals", body: { ...input, reviewRunId: "rvw_fixture" } },
    { method: "GET", path: "/v1/proposals/prp_fixture", body: undefined },
  ]);
  for (const line of [brief.problem, "Late deliveries 2 of 3", "On time 0 of 5", brief.risk]) {
    expect(stdout().split(line)).toHaveLength(3);
  }
  expect(stdout()).toContain("Timing: Missing dates\n- Workload: Extra checks");
  expect(stdout()).not.toContain("private");
});

test("legacy proposals print risks without guessed titles or extra reads", async () => {
  const { requests } = await service(() => ({
    body: { proposal: { id: "prp_old", title: "Older proposal", status: "passed", review: { summary: "Watch", risks: ["A concern"] } } },
  }));
  const stdout = output();
  await main(["review", "proposal", "prp_old"]);
  expect(stdout()).toBe("prp_old · Older proposal · passed\nReview: Watch\n- A concern\n");
  expect(requests).toHaveLength(1);
});

test("review rejects malformed files and paths before a request", async () => {
  const { requests } = await service(() => ({ body: {} }));
  const path = join(home, "bad.json");
  await writeFile(path, "private malformed payload");
  await expect(main(["review", "propose", path])).rejects.toThrow("Could not read the proposal file as JSON.");
  await expect(main(["review", "proposal", "../traces"])).rejects.toThrow("Invalid proposal id");
  expect(requests).toEqual([]);
});

test("the built CLI reuses proposal detail without printing unrelated content and scopes queue and review reads", async () => {
  const page = {
    comments: [{ id: "comment", author: "Tester", body: "Check the color.", createdAt: "2026-01-01", secret: "never-print" }],
    memberOf: { id: "bundle", title: "Colors", status: "evaluating" }, bundle: null,
    proposal: { gateReport: { gates: [{ id: "combining" }] } }, candidate: { instructions: "never-print" },
  };
  const { url, requests } = await service(path => ({ body: path.includes("proposals") ? page : { items: [] } }));
  await saveParityLogin(url);
  const cli = contextCli(url, {});
  const comments = await cli("proposals", "comments", "proposal");
  expect(JSON.parse(comments.stdout)).toEqual({ comments: [{
    id: "comment", author: "Tester", body: "Check the color.", createdAt: "2026-01-01",
  }] });
  const membership = await cli("queue", "--proposal", "proposal");
  expect(JSON.parse(membership.stdout)).toEqual({ bundle: null, memberOf: page.memberOf, combining: true });
  output();
  await main(["queue", "--subject", "harness:desk"]);
  await main(["reviews", "coverage"]);
  await main(["reviews", "traces", "--subject", "harness:desk", "--score-name", "match", "--min-score", "0",
    "--since-hours", "8", "--feedback", "negative", "--limit", "4", "--offset", "0"]);
  expect(requests.map(r => r.path)).toEqual([
    "/v1/proposals/proposal", "/v1/proposals/proposal", "/v1/queue?subject=harness%3Adesk", "/v1/reviews/coverage",
    "/v1/review/traces?subject=harness%3Adesk&scoreName=match&minScore=0&sinceHours=8&feedback=negative&limit=4&offset=0",
  ]);
  expect(requests.every(r => r.method === "GET")).toBe(true);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("terminal drafts, annotations and installation commands target only their scoped endpoints", async () => {
  const { url, requests } = await service((path, body, method, headers) => {
    fixtureProject(headers, "fixture");
    if (path.endsWith("/flags")) return { body: { id: "scr_hf_a", anchor: null, ...body, secret: "never-print" } };
    if (path.endsWith("/installation")) return { body: { installation: { installationId: "inst4", hash: "demo", config: {}, secret: "never-print" } } };
    return { body: method === "DELETE" ? { ok: true } : { items: [] } };
  });
  await saveParityLogin(url);
  const stdout = output();
  const selection = { quote: "blue", path: "text" };
  await main(["guardrails", "draft", "Keep blue.", "--subject", "harness:desk", "--project", "fixture"]);
  await main(["traces", "flag", "t:1", "--span", "s", "--comment", "Check color.", "--expected", "green",
    "--selection", JSON.stringify(selection), "--project", "fixture"]);
  await main(["installations", "show", "harness:desk", "--project", "fixture"]);
  await main(["installations", "revoke", "harness:desk", "inst4", "--project", "fixture"]);
  expect(stdout()).not.toMatch(/never-print|Check color/);
  expect(requests).toEqual([
    { method: "POST", path: "/v1/guardrails/compile", body: { text: "Keep blue.", subject: "harness:desk" } },
    { method: "POST", path: "/v1/traces/t%3A1/flags", body: { spanId: "s", comment: "Check color.", expected: "green", selection } },
    { method: "GET", path: "/v1/subjects/harness%3Adesk/installation", body: undefined },
    { method: "DELETE", path: "/v1/subjects/harness%3Adesk/installations/inst4", body: undefined },
  ]);
});

test("locks one path of an agent's folder once, and lists the project's rules", async () => {
  const desk = "harness:desk", path = "agent/settings.json#contextPolicy";
  const held = { id: "grd_1", subject: desk, status: "active", checks: { protect: { files: [path] } } };
  let guardrails: unknown[] = [{ ...held, id: "grd_0", subject: null }, { ...held, id: "grd_2", status: "off" }];
  const { url, requests } = await service((_path, _body, method) => method === "POST" ? { status: 201, body: { guardrail: held } } : { body: { guardrails } });
  await saveParityLogin(url);
  const stdout = output();
  await main(["guardrails", "lock", path, "--subject", desk]);
  expect(JSON.parse(stdout())).toEqual({ id: "grd_1" });
  guardrails = [held];
  await main(["guardrails", "lock", path, "--subject", desk]);
  await main(["guardrails", "lock", "agent/skills/"]);
  await main(["guardrails", "list", "--subject", desk]);
  await expect(main(["guardrails", "lock", "prompt.md"])).rejects.toThrow("such as agent/prompt.md");
  await expect(main(["guardrails", "lock"])).rejects.toThrow("Usage");
  const read = { method: "GET", path: "/v1/guardrails?runs=false", body: undefined };
  const lock = (file: string) => ({ method: "POST", path: "/v1/guardrails",
    body: { text: `${file}: never changed by LittleDB.`, checks: { protect: { files: [file] } }, status: "active" } });
  expect(requests).toEqual([
    read, { ...lock(path), body: { ...lock(path).body, subject: desk } }, read, read, lock("agent/skills/"),
    { ...read, path: "/v1/guardrails?runs=false&subject=harness%3Adesk" },
  ]);
});

test("access allows what a proposal's code asks for, and says why something is refused", async () => {
  const allowed = [{ id: "acc_1", text: "reach api.maps.example with the secret MAPS_KEY", secret: "MAPS_KEY" }];
  let refused = false;
  const { url, requests } = await service((_path, _body, method) => refused ? { status: 409, body: { error: { code: "conflict", message: "Version 7 is live and uses it. Make another version live first." } } }
    : { body: method === "GET" ? { allowed, asked: [] } : method === "PUT" ? { configured: true, allowed, started: ["prp_1"] } : { configured: true, ok: true } });
  await saveParityLogin(url);
  const stdout = output(), stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  await main(["access", "allow", "desk", "--proposal", "prp_1"]);
  expect(JSON.parse(stdout())).toEqual({ allowed, started: ["prp_1"] });
  expect(stderr.mock.calls.join("")).toContain("Code that LittleDB changes in desk may reach api.maps.example with the secret MAPS_KEY.");
  const access = [{ kind: "site", host: "api.maps.example", auth: { bearer: "MAPS_KEY" } }];
  await main(["access", "allow", "desk", "--access", JSON.stringify(access)]);
  await main(["access", "show", "desk"]);
  await main(["access", "remove", "desk", "acc_1"]);
  const path = "/v1/agents/desk/access";
  expect(requests).toEqual([
    { method: "PUT", path, body: { proposalId: "prp_1" } }, { method: "PUT", path, body: { access } },
    { method: "GET", path, body: undefined }, { method: "DELETE", path: `${path}/acc_1`, body: undefined },
  ]);
  refused = true;
  await expect(main(["access", "remove", "desk", "acc_1"])).rejects.toThrow("Version 7 is live and uses it.");
  for (const wrong of [["allow", "desk"], ["allow", "desk", "--proposal", "prp_1", "--access", "[]"], ["remove", "desk"]]) await expect(main(["access", ...wrong])).rejects.toThrow("Usage");
  await expect(main(["access", "allow", "desk", "--access", "maps"])).rejects.toThrow("--access");
});

test("the built CLI creates an agent and saves stored knowledge with the supplied version", async () => {
  const { url, requests } = await service((path, _body, _method, headers) => {
    fixtureProject(headers, "signed-in");
    return { body: path.endsWith("knowledge") ? { versionId: "ver2", number: 2, data: "never-print" }
      : { agent: { id: "agt1", name: "desk", subject: { id: "sub1", slug: "desk" }, debug: "never-print" }, tracing: "never-print" } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url, {});
  const files = [{ path: "red.txt", bytes: 3, sha256: "a".repeat(64), type: "text/plain", text: null }];
  await writeFile(join(home, "notes"), "Synthetic instructions.");
  await writeFile(join(home, "files"), JSON.stringify(files));
  const create = await cli("agents", "create", "desk", "--instructions", "@" + join(home, "notes"), "--model", "demo/model");
  const save = await cli("agents", "knowledge", "desk", "--files", "@" + join(home, "files"), "--expected-version", "ver1");
  expect(create.stdout + save.stdout).not.toMatch(/never-print|Synthetic instructions/);
  expect(JSON.parse(save.stdout)).toEqual({ versionId: "ver2", number: 2 });
  expect(requests).toEqual([
    { method: "POST", path: "/v1/agents", body: { name: "desk", model: "demo/model", instructions: "Synthetic instructions." } },
    { method: "PUT", path: "/v1/agents/desk/knowledge", body: { expectedVersionId: "ver1", files } },
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("test-user pins the selected connection and deployment, never retries or emits a mismatched token", async () => {
  const path = "/v1/agents/desk";
  const agent = { name: "desk", productionConnection: "lc_stable", production: { id: "dep1" },
    branches: [{ name: "preview", connection: "lc_preview", deployment: { id: "dep2" } }] };
  const signed = { user: "u:littledb-test:fixture", token: "lut4.Zml4dHVyZQ." + "x".repeat(64),
    expiresAt: new Date(Date.now() + 60_000).toISOString(), chatId: "try-memory:" + crypto.randomUUID() };
  const { url, requests } = await service((route, body, _method, headers) => {
    fixtureProject(headers, "target");
    if (route === path) return { body: { agent } };
    return { body: { ...signed, connection: body.connection, memoryEnv: body.connection === "lc_preview" ? "qa" : "production", extra: "never-print" } };
  });
  await saveParityLogin(url);
  vi.stubEnv("LITTLEDB_AGENTS_URL", "https://unused.fixture.invalid");
  const stdout = output();
  const args = ["test-user", "desk", "--memory-env", "qa", "--project", "target"];
  await main([...args, "--branch", "preview", "--groups", '{"team":"fiction"}', "--name", "Tester"]);
  expect(JSON.parse(stdout())).toEqual({ ...signed, connection: "lc_preview", memoryEnv: "qa" });
  const before = stdout();
  await expect(main(args)).rejects.toThrow("unexpected response");
  await expect(main([...args, "--branch", "absent"])).rejects.toThrow("No matching deployment");
  expect(stdout()).toBe(before);
  expect(requests.map(r => r.path)).toEqual([path, path + "/test-user", path, path + "/test-user", path]);
  expect(requests[1]?.body).toEqual({
    memoryEnv: "qa", connection: "lc_preview", expectedDeploymentId: "dep2", keys: { team: "fiction" }, name: "Tester",
  });
  expect(requests[3]?.body).toEqual({ memoryEnv: "qa", connection: "lc_stable", expectedDeploymentId: "dep1" });
});

test("organization memory requests follow cursors on the saved organization and expose no decision command", async () => {
  const row = { id: "req1", sourceProjectId: "project", partId: "part1", part: "general", requestedAt: 1, projectId: null,
    change: { kind: "save", title: "Colors", text: "Blue" }, requester: { kind: "reviewer", reviewId: "rev1" }, baseRevisionId: null };
  const { url, requests } = await service((path, _body, _method, headers) => {
    expect(headers.authorization).toBe("Bearer ldbm_terminal_fixture");
    expect(headers["x-littledb-project"]).toBeUndefined();
    return { body: path.includes("?") ? { items: [{ ...row, extra: "never-print" }], nextCursor: null } : { items: [], nextCursor: "next" } };
  });
  await saveParityLogin(url);
  const stdout = output();
  await main(["org", "memory", "requests", "--json"]);
  expect(JSON.parse(stdout())).toEqual({ items: [row] });
  await expect(main(["org", "memory", "requests", "--project", "other"])).rejects.toThrow();
  await expect(main(["org", "memory", "requests", "approve"])).rejects.toThrow();
  expect(requests.map(r => r.path)).toEqual(["/v1/org/memory/requests", "/v1/org/memory/requests?cursor=next"]);
});

test("malformed authoring commands, unsafe paths and origin changes fail before a request", async () => {
  const { url, requests } = await service(() => ({ body: {} }));
  await saveParityLogin(url);
  for (const args of [
    ["queue"], ["queue", "--subject", "desk", "--proposal", "p"], ["proposals", "comments", ".."],
    ["reviews", "traces", "--run-id", "x"], ["guardrails", "draft", "x"],
    ["traces", "flag", "a", "--span", "b", "--comment", "private", "--selection", '{"quote":"x","owner":1}'],
    ["installations", "register", "desk"], ["installations", "revoke", "desk"], ["installations", "show", "../x"],
    ["agents", "create", "desk", "--instructions", "text", "--model", "m", "--tool", "x"],
    ["agents", "knowledge", "desk", "--files", "[]"], ["agents", "knowledge", "desk", "--files", "[{}]", "--expected-version", "v"],
    ["test-user", "desk", "--memory-env", "production"], ["test-user", "desk", "--memory-env"],
    ["test-user", "desk", "--memory-env", "qa", "--memory-env", "other"],
    ["test-user", "desk", "--memory-env", "qa", "--url", url],
  ]) await expect(main(args)).rejects.toThrow();
  vi.stubEnv("LITTLEDB_URL", "https://other.fixture.invalid");
  await expect(main(["reviews", "coverage"])).rejects.toThrow("different LittleDB origin");
  expect(requests).toEqual([]);
});

test("a rejected write omits service diagnostics and never retries", async () => {
  const { url, requests } = await service(() => ({ status: 409, body: { error: { message: "never-print-private-input" } } }));
  await saveParityLogin(url);
  const stdout = output();
  await expect(main(["agents", "knowledge", "desk", "--files", "[]", "--expected-version", "stale"])).rejects.toThrow(
    /^LittleDB returned HTTP 409\. Reload the current version or deployment before retrying\.$/);
  expect(stdout()).toBe("");
  expect(requests).toHaveLength(1);
});

test("the built gates CLI uses one saved project, redacts the sign-in and previews without a write", async () => {
  const gate = { key: "example", name: "Speed", group: "cost", kind: "max", limit: 1.2, unit: "x",
    does: "Compare speed.", setting: "gates.maxLatencyRatio", source: { type: "policy" }, mode: "stops",
    set_by: "people", agent: null, own: [] };
  const policyVersion = "f".repeat(64);
  const { url, requests } = await service((path, _body, method, headers) => {
    fixtureProject(headers, "fixture-project");
    if (path === "/v1/gates") return { body: { gates: [gate], agents: [], nextCursor: null, changes: [
      { title: "Shorten the reply", version: 4, agent: "harness:desk", at: gate.key, by_hand: false, state: "stopped",
        results: [{ key: gate.key, detail: "Stored ratio", verdict: "fail", measure: { kind: "max", value: 1.4 } }] },
      { title: "Earlier reply", version: 3, agent: "harness:desk", at: null, by_hand: false, state: "waiting",
        results: [{ key: gate.key, detail: "ldbm_terminal_fixture", verdict: "insufficient" }] },
    ] } };
    if (method === "GET") return { body: { settings: {}, effectivePolicy: {}, policyVersion } };
    return { status: 409, body: { error: { message: "Policy changed." } } };
  });
  await saveParityLogin(url);
  const cli = contextCli(url);
  const project = ["--project", "fixture-project"];
  expect((await cli("help")).stdout).toContain("gates show <gate>");
  expect((await cli("gates", "--help")).stdout).toContain("--use-shared");
  expect(requests).toHaveLength(0);
  const show = await cli("gates", "show", gate.name, ...project);
  expect(show.stdout).toContain("Didn't pass · 1.4×");
  expect(show.stdout).toContain("Not enough data yet · [redacted]");
  expect(show.stdout).not.toContain("ldbm_terminal_fixture");
  const set = ["gates", "set", gate.key, "1.4", ...project];
  expect((await cli(...set, "--dry-run")).stdout).toContain("Shorten the reply");
  expect(requests.every(r => r.method === "GET")).toBe(true);
  await expect(cli(...set)).rejects.toMatchObject({ stderr: expect.stringContaining("LittleDB 409: Policy changed.") });
  expect(requests.filter(r => r.method === "PATCH")).toEqual([{ path: "/v1/settings", method: "PATCH",
    body: { policy: { gates: { maxLatencyRatio: 1.4 } }, expectedPolicyVersion: policyVersion } }]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
