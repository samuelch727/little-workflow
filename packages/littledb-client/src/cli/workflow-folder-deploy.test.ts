import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";
import { workflowBranchGraphUrl } from "./workflow-folder-deploy.js";
import { main } from "./main.js";

afterEach(() => vi.unstubAllGlobals());

test("deploys a workflow folder through the cell with a bundle and ignores plan.json", async () => {
  const folder = await mkdtemp(fileURLToPath(new URL("../../.workflow-deploy-", import.meta.url)));
  const fetch = vi.fn<typeof globalThis.fetch>(async () =>
    Response.json({
      versionId: "ver_fixture", planningRunId: "run_plan_fixture",
      graphPath: "/org/fixture/workflows/fixture/branches/dev?versionId=ver_fixture",
    }, { status: 202 }),
  );
  vi.stubGlobal("fetch", fetch);
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await writeFile(join(folder, "workflow.ts"), `
      import { defineWorkflow } from "@little-stack/workflow";
      export default defineWorkflow({ id: "fixture", description: "Synthetic workflow", input: {},
        output: { type: "string" }, model: "synthetic/model" });
      export const hosted = { limits: { maxSteps: 2, maxUsd: 0 }, planningInput: null };
    `);
    await writeFile(join(folder, "plan.json"), "not a plan, and never sent on deploy");
    const args = ["deploy", folder, "--name", "fixture", "--branch", "dev",
      "--url", "https://workflow.invalid", "--key", "ldbm_fixture", "--project", "fixture"];
    await main([...args, "--dry-run"]);
    expect(fetch).not.toHaveBeenCalled();

    await main(args);
    expect(fetch).toHaveBeenCalledOnce();
    expect(stdout.mock.calls.flat().join("")).toContain(
      "https://workflow.invalid/org/fixture/workflows/fixture/branches/dev?versionId=ver_fixture",
    );
    const [url, request] = fetch.mock.calls[0]!;
    expect(url).toBe("https://workflow.invalid/v1/workflows/fixture/branches/dev");
    expect(request).toMatchObject({ method: "PUT", redirect: "error" });
    const { name, bundle } = JSON.parse(String(request?.body)) as { name: string; bundle: string };
    expect(name).toBe("fixture");
    expect(bundle).toContain("Synthetic workflow");
    expect(bundle).not.toContain("never sent on deploy");
    expect(bundle).not.toContain("ldbm_fixture");
  } finally {
    stdout.mockRestore();
    await rm(folder, { recursive: true, force: true });
  }
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("accepts only a graph URL on the cell for the deployed version", () => {
  const origin = "https://workflow.invalid";
  const graph = (path: string) => workflowBranchGraphUrl(origin, path, "fixture", "dev", "ver_fixture");
  const path = "/workflows/fixture/branches/dev?versionId=ver_fixture";
  expect(graph(path + "&project=prj_fixture")).toBe(origin + path + "&project=prj_fixture");
  expect(graph("//elsewhere.invalid" + path)).toBeUndefined();
  expect(graph("//[")).toBeUndefined();
  expect(graph(path.replace("ver_fixture", "ver_other"))).toBeUndefined();
  expect(graph(path.replace("branches/dev", "branches/other"))).toBeUndefined();
  expect(graph(path + "&token=synthetic")).toBeUndefined();
});
