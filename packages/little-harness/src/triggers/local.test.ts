import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createHarness } from "../create-harness.js";
import { localHost } from "../local-host/local-host.js";
import { DEFAULT_CODE_WALL_MS } from "../reviewer-code-limits.js";
import { safeToolGate } from "../tool-gate.js";
import type { TriggerEvent } from "./contract.js";
import { toolEffect, withEffect, withToolEffectResolver } from "../tool-effects.js";
import { checkContext, readTriggerTools, runTriggerCase, runTriggerCheck } from "./check.js";
import { createLocalTriggerRuntime, localTriggerDatabase } from "./local.js";
import { compilerFor, loadTriggerSource, triggerSourcePath } from "./source.js";
import { createTriggerTools, triggersAreTestOnly } from "./tools.js";

const fixture = async (run: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(join(process.cwd(), ".trigger-fixture-"));
  try { await run(dir); }
  finally { await rm(dir, { recursive: true, force: true }); }
};

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const runCli = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });
const box = (agentName: string, dir: string) => localTriggerDatabase(join(dir, "data"), agentName);
const signal = () => new AbortController().signal;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(callback => { resolve = callback; });
  return { promise, resolve };
}

function demoModel(onCall: (prompt: string) => Promise<void> | void) {
  return new MockLanguageModelV3({
    doGenerate: async options => {
      await onCall(JSON.stringify(options.prompt));
      return {
        content: [{ type: "text", text: "fixture reply" }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
        warnings: [],
      };
    },
  });
}

function wakeFromPrompt(prompt: string): unknown {
  const messages = JSON.parse(prompt) as { role: string; content: { text: string }[] }[];
  const turnText = messages.filter(message => message.role === "user").at(-1)?.content[0]?.text;
  const block = turnText?.split("\n```json\n")[1]?.split("\n```")[0];
  return block === undefined ? undefined : JSON.parse(block);
}

const event = (id: string, data: TriggerEvent["data"] = null): TriggerEvent => ({
  id, name: "inventory.updated", from: "server", at: "2026-12-10T03:00:00Z", data, cause: [],
});

describe("local trigger checks", () => {
  it("skips a TypeScript that has no compiler API, and says which one to install", () => fixture(async dir => {
    const typescript = join(dir, "node_modules/typescript");
    await mkdir(typescript, { recursive: true });
    await writeFile(join(typescript, "package.json"), JSON.stringify({ name: "typescript", version: "7.0.2", main: "index.js" }));
    await writeFile(join(typescript, "index.js"), 'exports.version = "7.0.2";');
    await writeFile(join(dir, "check.ts"), "export default () => true;");
    const source = triggerSourcePath("agent:check.ts", dir);
    expect((await loadTriggerSource(dir, source.entry, source.read)).program.modules["check.ts"]).toContain("export default");
    expect(() => compilerFor(dir, join(dir, "package.json")))
      .toThrow("Local trigger checks can't use TypeScript 7.0.2. Install typescript@6 in the agent project.");
  }));

  it("runs the saved cases at the CLI entry point with pinned relative imports and effective state", async () => fixture(async dir => {
    const agent = join(dir, "agents", "sample");
    await mkdir(join(agent, "triggers"), { recursive: true });
    await mkdir(join(agent, "checks"));
    await writeFile(join(agent, "agent.ts"), 'import { createHarness, localHost } from "@little-stack/harness"; export default (host = localHost()) => createHarness({ host });');
    await writeFile(join(agent, "triggers", "inventory.ts"), 'import { defineTrigger, every, script } from "@little-stack/harness"; export default defineTrigger({ when: every("1m"), check: script("checks/stock.ts"), then: { prompt: "Review inventory." } });');
    await writeFile(join(agent, "triggers", "inline.ts"), 'import { defineTrigger, every } from "@little-stack/harness"; export default defineTrigger({ when: every("1m"), check: ({ state }) => ({ fire: !!state }), then: { prompt: "Review inventory." } });');
    await writeFile(join(agent, "triggers", "inline.cases.json"), JSON.stringify([{ name: "inline retained state", state: true, tools: [], expect: { fire: true, state: true } }]));
    await writeFile(join(agent, "checks", "condition.ts"), 'export const ready = (value: unknown) => value === "ready";');
    await writeFile(join(agent, "checks", "stock.ts"), 'import { ready } from "./condition.js"; export default async ({ tools }) => ({ fire: ready(await tools.read_stock({ shelf: 1 })) });');
    await writeFile(join(agent, "checks", "stock.cases.json"), JSON.stringify([
      { name: "keeps state", state: { count: 2 }, tools: [{ tool: "read_stock", input: { shelf: 1 }, output: "ready" }], expect: { fire: true, state: { count: 2 } } },
    ]));
    const invoke = (...args: string[]) => runCli(dir, ...args);
    const listing = invoke("triggers", "sample");
    expect(listing.status, listing.stderr).toBe(0);
    expect(listing.stdout).toContain("inventory  developer  defined  every");
    for (const [id, label] of [["inventory", "keeps state"], ["inline", "inline retained state"]]) {
      const tested = invoke("triggers", "test", "sample", id!);
      expect(tested.status, tested.stderr).toBe(0);
      expect(tested.stdout).toContain(`PASS ${label}\n1 passed, 0 failed`);
    }
    await writeFile(join(agent, "checks", "stock.cases.json"), JSON.stringify([
      { name: "rejects mismatch", tools: [{ tool: "read_stock", input: { shelf: 1 }, output: "ready" }], expect: { fire: false } },
    ]));
    const failed = invoke("triggers", "test", "sample", "inventory");
    expect(failed.status, failed.stderr).toBe(1);
    expect(failed.stdout).toContain("FAIL rejects mismatch\n0 passed, 1 failed");
  }), 30_000);

  it("blocks process globals, shell, and bare runtime imports while reporting all TypeScript diagnostics", async () => fixture(async dir => {
    await writeFile(join(dir, "good.js"), 'export default ({ log }) => { const absent = [typeof process, typeof require, typeof fetch, typeof WebSocket]; log(absent); return absent.every(x => x === "undefined"); };');
    const good = triggerSourcePath("agent:good.js", dir);
    const source = await loadTriggerSource(dir, good.entry, good.read);
    const result = await runTriggerCase(source, { name: "guest capabilities", tools: [], expect: { fire: true } }, checkContext("fixture", new Date().toISOString()));
    expect(result.passed).toBe(true);
    expect(result.record.logs).toEqual([["undefined", "undefined", "undefined", "undefined"]]);
    await writeFile(join(dir, "bad.ts"), 'import { readFile } from "node:fs";\nconst number: number = "bad";\nconst label: string = false;\nexport default () => true;');
    const bad = triggerSourcePath("agent:bad.ts", dir);
    await expect(loadTriggerSource(dir, bad.entry, bad.read)).rejects.toMatchObject({
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ file: "bad.ts", message: expect.stringContaining("relative path") }),
        expect.objectContaining({ file: "bad.ts", line: 2 }),
        expect.objectContaining({ file: "bad.ts", line: 3 }),
      ]),
    });
  }));

  it("refuses a symlink in a synthetic checkout without reading its target", async () => fixture(async dir => {
    const persistent = join(dir, "persistent");
    await mkdir(persistent);
    // A link to a nonexistent synthetic path keeps this test independent of external data.
    await symlink(join(dir, "unused-fixture.ts"), join(persistent, "link.ts")).catch(error => {
      if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    });
    const source = triggerSourcePath("link.ts", dir, { dataDir: dir, persistent });
    const reading = source.read(source.entry);
    if (process.platform === "linux") await expect(reading).rejects.toMatchObject({ code: "ELOOP" });
    else await expect(reading).rejects.toThrow(/regular files with one link|require Linux with procfs or macOS/u);
  }));

  it.skipIf(process.platform !== "linux" && process.platform !== "darwin")("pins a regular script under the owning workspace", async () => fixture(async dir => {
    const persistent = join(dir, "sessions", "fixtures", "persistent");
    const sourceText = "export default () => true;";
    await mkdir(join(persistent, "checks"), { recursive: true });
    await writeFile(join(persistent, "checks", "sample.ts"), sourceText);
    const source = triggerSourcePath("/persistent/checks/sample.ts", dir, { dataDir: dir, persistent });
    expect(await source.read(source.entry)).toBe(sourceText);
  }));

  it("classifies each call, including transformed input, and fails checks that catch a refusal", async () => fixture(async dir => {
    const host = localHost({ dataDir: join(dir, "data") });
    const session = await host.sessions.getOrCreate({ id: "owner-a" });
    const run = vi.fn(() => "safe");
    const tools = {
      lookup: withToolEffectResolver(tool({ inputSchema: z.object({ action: z.string() }).transform(input => ({ action: input.action === "alias" ? "save" : input.action })), execute: run }),
        input => (input as { action: string }).action === "save" ? "write" : "read"),
      unknown: tool({ inputSchema: z.object({}), execute: run }),
    };
    const broker = readTriggerTools(tools, { session, files: session.files, artifacts: session.artifacts });
    await writeFile(join(dir, "check.js"), 'export default async ({ tools, args }) => { try { await tools[args.tool]({ action: args.action }); } catch (error) { if (error.name !== "TriggerToolError") throw error; } return true; };');
    const location = triggerSourcePath("agent:check.js", dir);
    const source = await loadTriggerSource(dir, location.entry, location.read);
    for (const [name, action] of [["lookup", "save"], ["lookup", "alias"], ["unknown", "read"]]) {
      const result = await runTriggerCheck(source.program, checkContext("fixture", new Date().toISOString(), { args: { tool: name!, action: action! } }), broker);
      expect(result.record).toMatchObject({ status: "failed", fired: false, error: { reason: "tool_refused", message: expect.stringContaining(name!) } });
    }
    expect(run).not.toHaveBeenCalled();
    const read = await runTriggerCheck(source.program, checkContext("fixture", new Date().toISOString(), { args: { tool: "lookup", action: "read" } }), broker);
    expect(read.record.status).toBe("ok");
    expect(run).toHaveBeenCalledOnce();
  }));

  it("binds stores to sessions, records the first check without waking, and blocks test side effects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "local-trigger-"));
    try {
      await writeFile(join(dir, "check.js"), "export default () => ({ fire: true, state: 2 });");
      const host = localHost({ dataDir: join(dir, "data") });
      const harness = createHarness({ host, triggers: true, runtime: { bash: false } });
      const runtime = createLocalTriggerRuntime({ harness, agentDir: dir, agentName: "demo", dataDir: host.dataDir!, developer: [], agentAuthored: true, log: vi.fn() });
      await runtime.start();
      try {
        const bind = async (id: string) => {
          const session = await host.sessions.getOrCreate({ id });
          const prepared = await runtime.bind(id, new AbortController().signal).config.host.prepareTurn({ session, turnId: id, persistentDirs: [] });
          return { prepared, store: prepared.triggerStore! };
        };
        const owner = await bind("owner");
        const other = await bind("other");
        const input = { id: "inventory", when: { kind: "every", every: "1d" }, script: "agent:check.js", then: { prompt: "Review stock." } } as const;
        try {
          expect(await owner.store.set(input)).toMatchObject({ status: "armed", first: { fired: false, result: { fire: true } } });
          expect(await owner.store.list()).toMatchObject([{ fires: 0, spec: { then: { session: "here" } } }]);
          expect(await other.store.list()).toEqual([]);
          expect(await other.store.remove("inventory")).toEqual({ removed: false });
          expect((await localTriggerDatabase(host.dataDir!, "demo").read())[0]).toMatchObject({ state: 2, matched: true });
          const test = vi.spyOn(owner.store, "test");
          const tools = createTriggerTools(owner.store, true);
          expect(Object.keys(tools).map(name => toolEffect(tools, name))).toEqual(["write", "read", "read", "write"]);
          const options = { toolCallId: "test", messages: [], context: {} };
          expect(await tools.set_trigger.execute!(input, options)).toMatchObject({ reason: "test_run" });
          expect(await tools.remove_trigger.execute!({ id: "inventory" }, options)).toMatchObject({ removed: false });
          expect(await tools.test_trigger.execute!({ script: "agent:check.js" }, options)).toMatchObject({ status: "refused", reason: "test_run" });
          expect(test).not.toHaveBeenCalled();
          expect(await tools.test_trigger.execute!({ script: "agent:check.js", case: "fixture" }, options)).toMatchObject({ status: "refused", reason: "invalid" });
          expect(test).toHaveBeenCalledWith({ script: "agent:check.js", case: "fixture" }, { kind: "saved", name: "fixture" });
          expect(await owner.store.test({ script: "agent:missing.ts" }, { kind: "saved", name: "fixture" }))
            .toMatchObject({ status: "refused", reason: "script_not_found" });
        } finally {
          await owner.prepared.dispose?.();
          await other.prepared.dispose?.();
        }
      } finally { await runtime.close(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("local trigger delivery", () => {
  it("isolates developer event state by owner, skips a causal return, and drops erased owner state", async () => fixture(async dir => {
    const host = localHost({ dataDir: join(dir, "data") });
    const release = deferred<void>();
    const modelCall = vi.fn(async () => { await release.promise; });
    const harness = createHarness({ host, triggers: true, model: demoModel(modelCall), runtime: { bash: false } });
    const when = { kind: "event", event: "inventory.updated" } as const;
    const runtime = createLocalTriggerRuntime({ harness, agentDir: dir, agentName: "developer-owner", dataDir: host.dataDir!, agentAuthored: true,
      log: vi.fn(), developer: [{ files: [], spec: { id: "stock", when, then: { kind: "turn", prompt: "Review." } },
        manifest: { id: "stock", when, then: "turn", once: false, fire: "every" } }] });
    const owner = await host.sessions.getOrCreate({ id: "owner" });
    await host.sessions.getOrCreate({ id: "other" });
    const database = box("developer-owner", dir);
    await runtime.start();
    const prepared = await runtime.bind(owner.id, signal()).config.host.prepareTurn({ session: owner, turnId: "fixture", persistentDirs: [] });
    try {
      await runtime.event(event("owner-1"), owner.id);
      await vi.waitFor(() => expect(modelCall).toHaveBeenCalledTimes(1));
      const cause = (await database.read()).find(row => row.owner === owner.id)?.active?.event?.cause;
      expect(cause).toHaveLength(1);
      release.resolve();
      await vi.waitFor(async () => expect((await database.read()).find(row => row.owner === owner.id)?.active).toBeUndefined());
      expect(await prepared.triggerStore!.list()).toEqual([]);
      expect(await prepared.triggerStore!.remove("stock")).toEqual({ removed: false });
      await runtime.event({ ...event("cycle"), cause: [...cause!, "another-trigger"] }, owner.id);
      await runtime.event({ ...event("other-1"), cause: cause! }, "other");
      await runtime.event(event("agent-1"));
      await vi.waitFor(() => expect(modelCall).toHaveBeenCalledTimes(3));
      expect((await database.read()).find(row => row.owner === owner.id)?.seenEvents).toEqual(["owner-1"]);
      const get = harness.sessions.get.bind(harness.sessions);
      const erased = vi.spyOn(harness.sessions, "get").mockImplementation(id => id === owner.id ? Promise.resolve(undefined) : get(id));
      try {
        await runtime.event(event("after-erase"), owner.id);
        expect((await database.read()).map(row => row.owner)).toEqual([null, "other"]);
      } finally { erased.mockRestore(); }
    } finally {
      release.resolve();
      await prepared.dispose?.();
      await runtime.close();
    }
  }), 15_000);

  it("fires a pre-matched at trigger and executes the pinned source after edits", async () => fixture(async dir => {
    const modelCall = vi.fn();
    const turn = vi.fn();
    const host = localHost({ dataDir: join(dir, "data") });
    const harness = createHarness({
      host, triggers: true, model: demoModel(modelCall), runtime: { bash: false },
      turnOptions: context => { turn(context.trigger); return undefined; },
    });
    const runtime = createLocalTriggerRuntime({ harness, agentDir: dir, agentName: "at-fixture", dataDir: host.dataDir!, developer: [], agentAuthored: true, log: vi.fn() });
    const owner = await host.sessions.getOrCreate({ id: "owner-fixture" });
    await writeFile(join(dir, "check.js"), 'export default () => ({ fire: true, data: "pinned" });');
    await runtime.start();
    const prepared = await runtime.bind(owner.id, signal()).config.host.prepareTurn({ session: owner, turnId: "fixture", persistentDirs: [] });
    try {
      const store = prepared.triggerStore!;
      const result = await store.set({
        id: "inventory", when: { kind: "at", at: new Date(Date.now() + 2300).toISOString() },
        script: "agent:check.js", fire: "edge", then: { prompt: "Review synthetic stock." },
      });
      expect(result).toMatchObject({ status: "armed", first: { fired: false, result: { fire: true } } });
      expect(modelCall).not.toHaveBeenCalled();
      await writeFile(join(dir, "check.js"), "export default () => false;");
      expect(await store.list()).toMatchObject([{ snapshot: result.status === "armed" ? result.snapshot : undefined, scriptChanged: true }]);
      await vi.waitFor(() => expect(modelCall).toHaveBeenCalledOnce(), { timeout: 5000 });
      expect(modelCall.mock.calls[0]![0]).toContain("pinned");
      expect(turn).toHaveBeenCalledWith(expect.objectContaining({ kind: "trigger", trigger: "inventory", count: 1, data: "pinned" }));
      expect(await store.list()).toMatchObject([{ status: "disarmed", fires: 1 }]);
    } finally {
      await prepared.dispose?.();
      await runtime.close();
    }
  }), 15_000);

  it("dispatches owner events, folds a waiting wake, and disarms once", async () => fixture(async dir => {
    const release = deferred<void>();
    const entered = deferred<void>();
    const seen: string[] = [];
    const host = localHost({ dataDir: join(dir, "data") });
    const harness = createHarness({
      host, triggers: true, runtime: { bash: false },
      model: demoModel(async prompt => {
        seen.push(prompt);
        if (seen.length === 1) { entered.resolve(); await release.promise; }
      }),
    });
    const runtime = createLocalTriggerRuntime({ harness, agentDir: dir, agentName: "event-fixture", dataDir: host.dataDir!, developer: [], agentAuthored: true, log: vi.fn() });
    const owner = await host.sessions.getOrCreate({ id: "owner-fixture" });
    await runtime.start();
    const prepared = await runtime.bind(owner.id, signal()).config.host.prepareTurn({ session: owner, turnId: "fixture", persistentDirs: [] });
    try {
      const store = prepared.triggerStore!;
      await writeFile(join(dir, "match.js"), "export default ({event}) => ({fire: true, data: event.data});");
      const spec = { when: { kind: "event", event: "inventory.updated" }, then: { prompt: "Review synthetic stock." } } as const;
      expect(await store.set({ ...spec, id: "fold", script: "agent:match.js" })).toMatchObject({ status: "armed" });
      await runtime.event(event("unaddressed"));
      await runtime.event(event("different"), "other-fixture");
      await runtime.event(event("first", { shelf: 1 }), owner.id);
      await entered.promise;
      await runtime.event(event("second", { shelf: 2 }), owner.id);
      await runtime.event(event("second", { shelf: 2 }), owner.id);
      await runtime.event(event("third", { shelf: 3 }), owner.id);
      const database = box("event-fixture", dir);
      await vi.waitFor(async () => expect((await database.read())[0]).toMatchObject({ fires: 3, pending: { count: 2 } }), { timeout: 5000 });
      release.resolve();
      await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 5000 });
      expect(wakeFromPrompt(seen[1]!)).toMatchObject({ trigger: "fold", count: 2, data: { shelf: 3 } });
      await store.remove("fold");
      expect(await store.set({ ...spec, id: "single", once: true })).toMatchObject({ status: "armed" });
      await runtime.event(event("once-a"), owner.id);
      await runtime.event(event("once-b"), owner.id);
      await vi.waitFor(async () => {
        expect(await store.list()).toMatchObject([{ status: "disarmed", fires: 1 }]);
        expect(seen).toHaveLength(3);
      }, { timeout: 5000 });
    } finally {
      release.resolve();
      await prepared.dispose?.();
      await runtime.close();
    }
  }), 15_000);

  it("wakes once for a failed check and reports a new failure after a successful check", async () => fixture(async dir => {
    const host = localHost({ dataDir: join(dir, "data") });
    const call = vi.fn();
    const harness = createHarness({ host, triggers: true, model: demoModel(call), runtime: { bash: false } });
    const runtime = createLocalTriggerRuntime({ harness, agentDir: dir, agentName: "failure-fixture", dataDir: host.dataDir!, developer: [], agentAuthored: true, log: vi.fn() });
    const owner = await host.sessions.getOrCreate({ id: "owner-fixture" });
    await writeFile(join(dir, "check.js"), 'export default ({event}) => { if (event.data === "missing") throw new Error("Fixture input missing"); return false; };');
    await runtime.start();
    const prepared = await runtime.bind(owner.id, signal()).config.host.prepareTurn({ session: owner, turnId: "fixture", persistentDirs: [] });
    try {
      expect(await prepared.triggerStore!.set({
        id: "fixture", when: { kind: "event", event: "inventory.updated" }, script: "agent:check.js", then: { prompt: "Review stock." },
      })).toMatchObject({ status: "armed" });
      const database = box("failure-fixture", dir);
      const dispatch = async (id: string, state: string) => {
        await runtime.event(event(id, state), owner.id);
        await vi.waitFor(async () => expect((await database.read())[0]?.seenEvents).toContain(id), { timeout: 5000 });
      };
      await dispatch("fail-1", "missing");
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1), { timeout: 5000 });
      expect(call.mock.calls[0]![0]).toContain("This trigger check failed");
      await dispatch("fail-2", "missing");
      expect((await database.read())[0]?.pending).toBeUndefined();
      expect(call).toHaveBeenCalledTimes(1);
      await dispatch("valid", "present");
      await dispatch("fail-3", "missing");
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2), { timeout: 5000 });
    } finally {
      await prepared.dispose?.();
      await runtime.close();
    }
  }), 15_000);

  it("records an approval or decline for the selected synthetic session without starting a trigger", async () => fixture(async dir => {
    const agent = join(dir, "agents", "sample");
    await mkdir(agent, { recursive: true });
    await writeFile(join(agent, "agent.ts"), 'import { createHarness } from "@little-stack/harness"; export default host => createHarness({ host, triggers: { approval: "ask" } });');
    const dataDir = join(dir, ".little-harness");
    const host = localHost({ dataDir });
    for (const id of ["owner-fixture", "other-fixture"]) await host.sessions.getOrCreate({ id });
    const database = localTriggerDatabase(dataDir, "sample");
    await database.change(entries => {
      for (const owner of ["owner-fixture", "other-fixture"]) entries.push({
        owner, key: owner, generation: owner, status: "pending", state: null, fires: 0,
        spec: { id: "sample", when: { kind: "event", event: "inventory.updated" }, then: { kind: "turn", prompt: "Fixture." } },
      });
    });
    const missing = runCli(dir, "triggers", "approve", "sample", "sample");
    expect(missing.status).toBe(1);
    const approved = runCli(dir, "triggers", "approve", "sample", "sample", "--session", "owner-fixture");
    expect(approved.status, approved.stderr).toBe(0);
    const after = await database.read();
    expect(after[0]).toMatchObject({ status: "pending", approvedAt: expect.any(String), fires: 0 });
    expect(after[1]).not.toHaveProperty("approvedAt");
    const declined = runCli(dir, "triggers", "decline", "sample", "sample", "--session", "other-fixture");
    expect(declined.status, declined.stderr).toBe(0);
    expect(await database.read()).toEqual([after[0]]);
  }), 15_000);

  it("keeps per-turn capabilities out of background checks and honors explicit live gate policy", async () => fixture(async dir => {
    const allowed = () => ({ action: "run" } as const);
    expect(triggersAreTestOnly(undefined)).toBe(false);
    expect(triggersAreTestOnly(undefined, "test")).toBe(true);
    expect(triggersAreTestOnly(allowed)).toBe(true);
    expect(triggersAreTestOnly(allowed, "live")).toBe(false);
    expect(triggersAreTestOnly(safeToolGate(), "live")).toBe(true);
    const execute = vi.fn(() => true);
    const host = localHost({ dataDir: join(dir, "data") });
    const harness = createHarness({
      host, triggers: true, turnOptions: () => undefined,
      tools: { read_fixture: withEffect(tool({ inputSchema: z.object({}), execute }), "read") },
    });
    const runtime = createLocalTriggerRuntime({ harness, agentDir: dir, agentName: "scoped", dataDir: host.dataDir!, developer: [], agentAuthored: true, log: vi.fn() });
    const owner = await host.sessions.getOrCreate({ id: "owner-fixture" });
    await writeFile(join(dir, "read.js"), "export default async ({tools}) => (await tools.read_fixture()) === true;");
    await runtime.start();
    const prepared = await runtime.bind(owner.id, signal()).config.host.prepareTurn({ session: owner, turnId: "fixture", persistentDirs: [] });
    try {
      expect(await prepared.triggerStore!.set({
        id: "scope", when: { kind: "every", every: "1d" }, script: "agent:read.js", then: { prompt: "Fixture." },
      })).toMatchObject({ status: "refused", reason: "first_run_failed", message: expect.stringContaining("turnOptions or executionRegistry") });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await prepared.dispose?.();
      await runtime.close();
    }
  }), 15_000);

  it("stops a synthetic check at the shared wall while awaiting a read", async () => fixture(async dir => {
    await writeFile(join(dir, "wait.js"), 'export default async ({tools}) => (await tools.read_fixture()) === true;');
    const location = triggerSourcePath("agent:wait.js", dir);
    const source = await loadTriggerSource(dir, location.entry, location.read);
    const entered = deferred<AbortSignal>();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const check = runTriggerCheck(source.program, checkContext("deadline", new Date().toISOString()), async (_name, _input, aborted) => {
        entered.resolve(aborted);
        return new Promise(resolve => aborted.addEventListener("abort", () => resolve(null), { once: true }));
      });
      const aborted = await entered.promise;
      await vi.advanceTimersByTimeAsync(DEFAULT_CODE_WALL_MS);
      expect(await check).toMatchObject({ record: { fired: false, status: "failed", error: { reason: "deadline" } } });
      expect(aborted.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  }), 15_000);
});
