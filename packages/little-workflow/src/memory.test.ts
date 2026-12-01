import { mkdtemp, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localWorld } from "./authoring.js";
import {
  ensureMemoryMounts,
  workflowMemoryMounts,
} from "./memory.js";

const world = localWorld({ dataDir: "/tmp/little-workflow-memory-test" });

describe("ensureMemoryMounts", () => {
  it("creates backing directories for rw and ro mounts so bash can access them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lw-mem-"));
    const mounts = [
      { storeId: "a", mountPath: "/mnt/memory/workflow/", backingPath: join(dir, "rw-store"), mode: "rw" as const },
      { storeId: "b", mountPath: "/mnt/memory/org/", backingPath: join(dir, "ro-store"), mode: "ro" as const },
    ];
    await ensureMemoryMounts(mounts);
    expect((await stat(mounts[0].backingPath)).isDirectory()).toBe(true);
    expect((await stat(mounts[1].backingPath)).isDirectory()).toBe(true);
  });
});

describe("memory mounts", () => {
  it("defaults workflow memory rw and org memory ro", () => {
    expect(workflowMemoryMounts({ world, workflowId: "candidate-review" })).toEqual([
      {
        storeId: "workflow:candidate-review",
        mountPath: "/mnt/memory/workflow/",
        backingPath: "/tmp/little-workflow-memory-test/memory/workflows/candidate-review",
        mode: "rw",
      },
      {
        storeId: "org",
        mountPath: "/mnt/memory/org/",
        backingPath: "/tmp/little-workflow-memory-test/memory/org",
        mode: "ro",
      },
    ]);
  });

  it("omits stores configured as none", () => {
    expect(
      workflowMemoryMounts({
        world,
        workflowId: "candidate-review",
        memory: { workflow: "none", org: "none" },
      }),
    ).toEqual([]);
  });

  it("mounts attached workflow stores read-only under peer-workflows", () => {
    expect(
      workflowMemoryMounts({
        world,
        workflowId: "candidate-scoring",
        memory: {
          attach: [
            { id: "Candidate Review", mode: "ro" },
            { id: "candidate.profile/enrich", mode: "ro" },
          ],
        },
      }),
    ).toContainEqual({
      storeId: "workflow:candidate-review",
      mountPath: "/mnt/memory/peer-workflows/candidate-review/",
      backingPath: "/tmp/little-workflow-memory-test/memory/workflows/candidate-review",
      mode: "ro",
    });
    expect(
      workflowMemoryMounts({
        world,
        workflowId: "candidate-scoring",
        memory: {
          attach: [
            { id: "Candidate Review", mode: "ro" },
            { id: "candidate.profile/enrich", mode: "ro" },
          ],
        },
      }),
    ).toContainEqual({
      storeId: "workflow:candidate-profile-enrich",
      mountPath: "/mnt/memory/peer-workflows/candidate-profile-enrich/",
      backingPath: "/tmp/little-workflow-memory-test/memory/workflows/candidate-profile-enrich",
      mode: "ro",
    });
  });

  it("rejects attached workflow memory key collisions", () => {
    expect(() =>
      workflowMemoryMounts({
        world,
        workflowId: "candidate-scoring",
        memory: {
          attach: [
            { id: "candidate.review", mode: "ro" },
            { id: "candidate/review", mode: "ro" },
          ],
        },
      }),
    ).toThrow(/Duplicate attached workflow memory key/u);
  });

});
