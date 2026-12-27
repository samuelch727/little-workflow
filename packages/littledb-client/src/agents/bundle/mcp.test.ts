import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../../test/cli-bundle-timeout.js";
import { ManifestMcpError, manifestMcpDiagnostic, parseManifestMcp } from "../protocol.js";
import { bundleAgent } from "./index.js";

it("inspects MCP configuration in an agent folder without resolving auth or using transport", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".fixture-mcp-manifest-"));
  try {
    await writeFile(join(directory, "agent.ts"), `
      import { createHarness, localHost } from "@little-stack/harness";
      const fetch = async () => { throw new Error("MCP transport must remain idle"); };
      export default createHarness({
        host: localHost({ dataDir: ${JSON.stringify(directory)} }), model: {} as never,
        mcp: {
          auth: () => { throw new Error("MCP resolver must remain idle"); },
          servers: [
            { id: "public", description: "Public tools", transport: { type: "http", url: "https://public.example.test/mcp?query=synthetic-query-value#fragment", fetch } },
            { id: "tasks", description: "Task tools", transport: { type: "http", url: "https://tasks.example.test/mcp", headers: { authorization: "Bearer synthetic-header-value" }, fetch }, auth: { agent: { bearer: "FIXTURE_TASKS_TOKEN" } },
              tools: { effects: { list_tasks: "read", close_task: "write" }, include: ["list_tasks", "close_task"] } },
            { id: "reports", description: "Report tools", transport: { type: "http", url: "https://reports.example.test/mcp", fetch }, auth: { agent: { header: "X-API-Key", secret: "FIXTURE_REPORTS_KEY" } }, tools: { trustToolAnnotations: true } },
            { id: "profile", description: "Profile tools", transport: { type: "sse", url: "https://profile.example.test/sse", fetch }, auth: { user: "oauth", scopes: ["profile.read"] } },
            { id: "orders", description: "Order tools", transport: { type: "http", url: "https://orders.example.test/mcp", fetch }, auth: { param: { bearer: "orderAccess" } } },
            { id: "inventory", description: "Inventory tools", transport: { type: "sse", url: "https://inventory.example.test/sse", fetch }, auth: { param: { header: "X-Tenant", name: "tenant" } } },
            { id: "stdio", description: "Local tools", transport: { type: "stdio", command: "fixture-must-not-start" } },
          ],
        },
      });
    `);
    const { manifest, warnings } = await bundleAgent(directory);
    expect(manifest.mcp).toEqual([
      { id: "public", description: "Public tools", transport: "http", url: "https://public.example.test/mcp", auth: { mode: "none" } },
      { id: "tasks", description: "Task tools", transport: "http", url: "https://tasks.example.test/mcp", auth: { mode: "agent", header: "authorization", scheme: "bearer", secret: "FIXTURE_TASKS_TOKEN" },
        tools: { effects: { list_tasks: "read", close_task: "write" } } },
      { id: "reports", description: "Report tools", transport: "http", url: "https://reports.example.test/mcp", auth: { mode: "agent", header: "x-api-key", secret: "FIXTURE_REPORTS_KEY" },
        tools: { trustToolAnnotations: true } },
      { id: "profile", description: "Profile tools", transport: "sse", url: "https://profile.example.test/sse", auth: { mode: "user", scopes: ["profile.read"] } },
      { id: "orders", description: "Order tools", transport: "http", url: "https://orders.example.test/mcp", auth: { mode: "param", header: "authorization", scheme: "bearer", name: "orderAccess" } },
      { id: "inventory", description: "Inventory tools", transport: "sse", url: "https://inventory.example.test/sse", auth: { mode: "param", header: "x-tenant", name: "tenant" } },
    ]);
    expect(parseManifestMcp(manifest.mcp)).toEqual(manifest.mcp);
    expect(warnings).toContain("stdio MCP servers do not run in a managed agent.");
    expect(JSON.stringify([manifest, warnings])).not.toMatch(/synthetic-(query|header)-value|query=|#fragment|MCP (resolver|transport) must remain idle/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

it("bundles a shared key without a resolver, as a managed agent declares it", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".fixture-mcp-shared-key-"));
  try {
    await writeFile(join(directory, "agent.ts"), `
      import { createHarness, virtualHost } from "@little-stack/harness";
      export default createHarness({
        host: virtualHost(),
        mcp: { servers: [{ id: "courier", description: "Courier tools", transport: { type: "http", url: "https://courier.example.test/mcp" }, auth: { agent: { bearer: "FIXTURE_COURIER_TOKEN" } } }] },
      });
    `);
    const { manifest } = await bundleAgent(directory);
    expect(manifest.mcp).toEqual([{ id: "courier", description: "Courier tools", transport: "http", url: "https://courier.example.test/mcp",
      auth: { mode: "agent", header: "authorization", scheme: "bearer", secret: "FIXTURE_COURIER_TOKEN" } }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

it("reads old manifests and refuses unknown modes and URL userinfo without echoing them", () => {
  expect(parseManifestMcp(undefined)).toEqual([]);
  const base = { id: "tasks", description: "Task tools", transport: "http", url: "https://tasks.example.test/mcp" };
  expect(() => parseManifestMcp([{ ...base, auth: { mode: "synthetic-unknown-mode" } }])).toThrow("mcp[0] has an unknown MCP auth mode.");
  expect(() => parseManifestMcp([{ ...base, url: "https://synthetic-user:synthetic-pass@tasks.example.test/mcp", auth: { mode: "none" } }])).toThrow("mcp[0] URL cannot contain userinfo.");
  expect(() => parseManifestMcp([{ ...base, auth: { mode: "none" }, tools: { effects: { list: "maybe" } } }])).toThrow("mcp[0] tool effects must be");
});

it("keeps the parser's diagnostic when its Error.message changes", () => {
  expect.assertions(3);
  const entry = { id: "catalog", description: "Public catalog", transport: "http", url: "https://catalog.example.test/mcp", auth: { mode: "none" } };
  try {
    parseManifestMcp([entry, { ...entry, id: "reports", description: "" }]);
  } catch (error) {
    if (!(error instanceof ManifestMcpError)) throw error;
    expect(error.message).toBe("mcp[1] needs a description.");
    error.message = "Updated fixture message";
    expect(manifestMcpDiagnostic(error)).toBe("mcp[1] needs a description.");
    expect(manifestMcpDiagnostic(new ManifestMcpError("Unrelated fixture message"))).toBeUndefined();
  }
});

it.each([
  {
    scenario: "a manifest parser failure",
    servers: `servers: [
      { id: "catalog", description: "Public catalog", transport: { type: "http", url: "https://catalog.example.test/mcp" } },
      { id: "reports", description: "", transport: { type: "sse", url: "https://reports.example.test/sse" } },
    ]`,
    message: "agent.ts's \`mcp\` config: mcp[1] needs a description.",
  },
  {
    scenario: "an unrelated developer exception",
    servers: `get servers() {
      throw Object.assign(new Error("Unrelated fixture message"), { name: "ManifestMcpError" });
    }`,
    message: "agent.ts's \`mcp\` config must declare valid MCP servers, HTTP or SSE URLs, and sign-in modes.",
  },
])("reports $scenario safely when inspecting MCP config", async ({ servers, message }) => {
  const directory = await mkdtemp(join(process.cwd(), ".fixture-mcp-manifest-"));
  try {
    await writeFile(join(directory, "agent.ts"), `export default { config: { mcp: { ${servers} } } };`);
    await expect(bundleAgent(directory)).rejects.toMatchObject({ message });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
