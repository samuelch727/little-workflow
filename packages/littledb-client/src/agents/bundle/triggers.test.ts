import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../../test/cli-bundle-timeout.js";
import { manifestTriggers } from "../protocol.js";
import { bundleAgent } from "./index.js";

it("keeps trigger checks pinned in the bundle and puts only metadata in the manifest", async () => {
  const dir = await mkdtemp(join(process.cwd(), ".fixture-trigger-bundle-"));
  try {
    await mkdir(join(dir, "triggers"));
    await mkdir(join(dir, "checks"));
    await writeFile(join(dir, "agent.ts"), `
      import { createHarness, virtualHost } from "@little-stack/harness";
      export default createHarness({ host: virtualHost(), model: {} as never });
    `);
    const old = await bundleAgent(dir);
    expect(old.manifest).not.toHaveProperty("triggers");
    expect(manifestTriggers(old.manifest)).toEqual([]);
    await writeFile(join(dir, "triggers", "inventory.ts"), `
      import { defineTrigger, at, script } from "@little-stack/harness";
      export default defineTrigger({
        when: at("2027-01-01T09:00:00Z"),
        check: script("checks/stock.ts", { fixtureInput: true }),
        then: { prompt: "Review synthetic inventory." },
      });
    `);
    const helper = join(dir, "checks", "threshold.ts");
    await writeFile(helper, "export const threshold = 3;");
    await writeFile(join(dir, "checks", "stock.ts"), 'import { threshold } from "./threshold"; export default () => ({ fire: threshold < 5 });');
    const first = await bundleAgent(dir);
    const meta = manifestTriggers(first.manifest);
    expect(meta).toEqual([{
      id: "inventory", when: { kind: "at", at: "2027-01-01T09:00:00Z" }, then: "turn",
      fire: "every", once: true, check: { kind: "script", snapshot: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
    }]);
    expect(JSON.stringify(meta)).not.toContain("fixtureInput");
    expect(JSON.stringify(meta)).not.toContain("Review synthetic inventory");
    expect(first.bundle).toContain("Review synthetic inventory");
    expect(first.inputs).toContain(helper);
    await writeFile(helper, "export const threshold = 6;");
    const second = await bundleAgent(dir);
    expect(manifestTriggers(second.manifest)[0]?.check?.snapshot).not.toEqual(meta[0]?.check?.snapshot);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
