import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { bundleAgent } from "@little-stack/littledb/agents/bundle";
import { main } from "@little-stack/littledb/agents/cli";

const folder = fileURLToPath(new URL("../agents/desk/", import.meta.url));

test("deploy dry-run bundles the managed desk and excludes check material and practice traffic", async () => {
  await main(["deploy", folder, "--dry-run"]);
  const result = await bundleAgent(folder);
  assert.equal(result.manifest.managed, true);
  assert.deepEqual(result.manifest.tools.map(tool => tool.name).sort(), [
    "exchange_item", "hand_over", "list_orders", "lookup_order", "read_policy", "refund_order", "update_address",
  ]);
  assert(!Object.keys(result.manifest.files).some(file => /^(evals|cases|guardrails|practice)\//i.test(file)));
  assert(!result.bundle.includes("desk-cases.jsonl"));
  assert(!result.bundle.includes("request-30"));
  assert(result.bundle.includes("Pebble Bikes support policy"));
});

test("checks apply dry-run validates every file with read-only synthetic replies", async (t) => {
  const previous = { LITTLEDB_URL: process.env.LITTLEDB_URL, LITTLEDB_API_KEY: process.env.LITTLEDB_API_KEY };
  for (const [key, value] of Object.entries({ LITTLEDB_URL: "https://pebble-checks.invalid", LITTLEDB_API_KEY: "ldb_synthetic" })) {
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const responses = new Map([
    ["/v1/settings", { project: { id: "prj_fixture", slug: "pebble-fixture" } }],
    ["/v1/evaluators", { evaluators: [] }],
    ["/v1/datasets", { datasets: [] }],
    ["/v1/guardrails", { guardrails: [] }],
  ]);
  const seen = new Set<string>();
  t.mock.method(globalThis, "fetch", async (request: string | URL | Request, init?: RequestInit) => {
    const url = new URL(request instanceof Request ? request.url : request);
    assert.equal(url.origin, "https://pebble-checks.invalid");
    assert.equal(init?.method, "GET");
    const result = responses.get(url.pathname);
    assert(result, url.pathname);
    seen.add(url.pathname);
    return Response.json(result);
  });
  await main(["checks", "apply", folder, "--dry-run", "--guardrails"]);
  assert.deepEqual(seen, new Set(responses.keys()));
});
