import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../../test/cli-bundle-timeout.js";
import { parseNetworkSpec, parseSandboxSpec } from "../protocol.js";
import { bundleAgent } from "./index.js";

const agent = (directory: string, declared = "") => `
  import { createHarness, localHost } from "@little-stack/harness";
  export default createHarness({ host: localHost({ dataDir: ${JSON.stringify(directory)} }), model: {} as never });
  ${declared}
`;

it("puts the declared hosts in the manifest", async () => {
  const directory = await mkdtemp(join(process.cwd(), ".fixture-network-manifest-"));
  try {
    await writeFile(join(directory, "agent.ts"), agent(directory));
    expect((await bundleAgent(directory)).manifest).not.toHaveProperty("network");
    await writeFile(join(directory, "agent.ts"), agent(directory, `export const network = { hosts: [
      "API.weather.example",
      { host: "api.search.example", auth: { header: "X-Api-Key", secret: "SEARCH_KEY" }, readOnly: true },
      { host: "api.orders.example", readOnly: false },
    ] };`));
    const { manifest, bundle } = await bundleAgent(directory);
    expect(manifest.network).toEqual({ hosts: [
      { host: "api.weather.example" },
      { host: "api.search.example", auth: { header: "x-api-key", secret: "SEARCH_KEY" }, readOnly: true },
      { host: "api.orders.example" },
    ] });
    expect(parseNetworkSpec(manifest.network)).toEqual(manifest.network);

    await writeFile(join(directory, "agent.ts"), agent(directory, `export const network = { hosts: ["*.weather.example"] };`));
    await expect(bundleAgent(directory)).rejects.toThrow("agent.ts's `network` export: hosts[0] must be one exact host name");
    await writeFile(join(directory, "agent.ts"), agent(directory, `export const network = { hosts: [] }; throw new Error("needs a database");`));
    await expect(bundleAgent(directory)).rejects.toThrow("agent.ts's `network` export needs the folder to load: needs a database");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

it("says what is wrong with a declared host", () => {
  expect(parseNetworkSpec({})).toEqual({ hosts: [] });
  expect(() => parseNetworkSpec({ hosts: [], internet: true })).toThrow("it has \"internet\", which it doesn't know: it takes hosts.");
  expect(() => parseNetworkSpec({ hosts: ["https://api.example.com/v1"] })).toThrow("hosts[0] must be a host name such as");
  expect(() => parseNetworkSpec({ hosts: ["api.example.com", { host: "API.example.com" }] })).toThrow("hosts names api.example.com twice.");
  expect(() => parseNetworkSpec({ hosts: [{ host: "api.example.com", readOnly: "yes" }] })).toThrow("hosts[0].readOnly must be true or false.");
  expect(parseSandboxSpec({ hosts: [{ host: "*.example.com", readOnly: true }] }).hosts).toEqual([{ host: "*.example.com", readOnly: true }]);
});
