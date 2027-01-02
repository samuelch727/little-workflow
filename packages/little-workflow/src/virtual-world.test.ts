import { InMemoryFs, type IFileSystem } from "just-bash";
import { describe, expect, it } from "vitest";
import { virtualWorld } from "./world.js";

describe("virtual World publication", () => {
  it("exposes its filesystem and normalizes its POSIX data root", () => {
    const fs = new InMemoryFs();
    expect(virtualWorld({ fs })).toMatchObject({ kind: "virtual-world", dataDir: "/", files: fs });
    expect(virtualWorld({ fs, dataDir: "/one/../two///", maxConcurrentSteps: 3 }))
      .toMatchObject({ dataDir: "/two", files: fs, maxConcurrentSteps: 3 });
    expect(() => virtualWorld({} as never)).toThrow("requires a filesystem");
  });

  it.each(["before", "after"] as const)("handles a lost result %s filesystem publication", async phase => {
    const backing = new InMemoryFs();
    let interrupt = false;
    const fs: IFileSystem = new Proxy(backing, {
      get(target, property) {
        if (property === "mv") {
          return async (source: string, destination: string) => {
            if (interrupt && destination.endsWith("/0000000002.json")) {
              interrupt = false;
              if (phase === "after") await target.mv(source, destination);
              throw new Error("publication result lost");
            }
            await target.mv(source, destination);
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const world = virtualWorld({ fs, dataDir: "/runs" });
    await world.appendEvent("run_publication", { type: "RunStarted", payload: {} });
    const event = {
      type: "RunCompleted" as const,
      appendIdempotencyKey: "virtual-publication-receipt",
      canonicalRequestDigest: `sha256:${"a".repeat(64)}`,
      payload: { ok: true },
    };
    interrupt = true;
    await expect(world.appendEvent("run_publication", event)).rejects.toThrow("publication result lost");
    const published = await world.listEvents("run_publication");
    expect(published.map(entry => entry.sequence)).toEqual(phase === "before" ? [1] : [1, 2]);
    if (phase === "before") {
      expect(backing.getAllPaths().some(path => path.endsWith(".tmp"))).toBe(true);
    }

    // Reopening the same filesystem adds no persistence guarantee beyond it.
    const reopened = virtualWorld({ fs, dataDir: "/runs/./" });
    const retry = await reopened.appendEvent("run_publication", event);
    expect(retry.sequence).toBe(2);
    if (phase === "after") expect(retry).toEqual(published[1]);
    const next = await reopened.appendEvent("run_publication", { type: "RunCompleted", payload: { next: true } });
    expect(next.sequence).toBe(3);
    expect((await reopened.listEvents("run_publication")).map(entry => entry.sequence)).toEqual([1, 2, 3]);
  });

  it("reads each event of a long run once, and all of it again for somebody new", async () => {
    const backing = new InMemoryFs();
    const reads: string[] = [], lists: string[] = [];
    const counting = (target: IFileSystem): IFileSystem => new Proxy(target, {
      get(files, property) {
        if (property === "readFile") return (path: string) => { reads.push(path); return files.readFile(path); };
        if (property === "readdir") return (path: string) => { lists.push(path); return files.readdir(path); };
        const value = Reflect.get(files, property);
        return typeof value === "function" ? value.bind(files) : value;
      },
    });
    const world = virtualWorld({ fs: counting(backing), dataDir: "/runs" });
    const run = "run_long";
    await world.appendEvent(run, { type: "RunStarted", payload: { at: 1 } });
    for (let at = 2; at <= 50; at += 1) {
      await world.appendEvent(run, { type: "StepScheduled", payload: { at } });
      // A step that runs beside others reads at the same time as they do.
      const [one, other] = await Promise.all([world.listEvents(run), world.listEvents(run)]);
      expect(one.map(({ payload }) => payload.at)).toEqual(Array.from({ length: at }, (_, index) => index + 1));
      expect(other).toEqual(one);
    }
    expect(new Set(reads).size).toBe(50);
    expect(reads.length).toBeLessThanOrEqual(100);
    // The run's folder is listed when the run starts, not at each of its steps.
    expect(lists.length).toBeLessThanOrEqual(3);

    const reopened = virtualWorld({ fs: counting(backing), dataDir: "/runs" });
    expect(await reopened.listEvents(run)).toEqual(await world.listEvents(run));
    // What another one wrote is read too.
    await reopened.appendEvent(run, { type: "RunCompleted", payload: { at: 51 } });
    expect((await world.listEvents(run)).at(-1)).toMatchObject({ sequence: 51, type: "RunCompleted" });
    // And an event goes after what another one wrote, also before it is read.
    await reopened.appendEvent(run, { type: "RunCompleted", payload: { at: 52 } });
    expect(await world.appendEvent(run, { type: "RunCompleted", payload: { at: 53 } })).toMatchObject({ sequence: 53 });
  });
});
