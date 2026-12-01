import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, generateHarness, localHost } from "@little-stack/harness";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { littleDBFromEnv, runTraceId, type MemoryStoreReceipt } from "./index.js";
import { testLittleDB } from "./testing.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};

type Desk = { userId: string; name: string; bankId: string; role: "officer" | "underwriter" };
const dana: Desk = { userId: "u_dana", name: "Dana", bankId: "bank_17", role: "underwriter" };
const carol: Desk = { userId: "u_carol", name: "Carol", bankId: "bank_17", role: "officer" };

/** What the agent does for each message: write a rule, write a preference, read a rule, or just answer. */
const WRITES: Record<string, { tool: string; input: Record<string, string> } | undefined> = {
  TEACH: { tool: "write_file", input: { path: "/persistent/org/lending-rules/rules/self-employed.md", content: "---\ndescription: Refer self-employed applicants under 12 months.\n---\n" } },
  PREFER: { tool: "write_file", input: { path: "/persistent/me/style.md", content: "---\ndescription: Short answers, numbers first.\n---\n" } },
  READ: { tool: "read_file", input: { path: "/persistent/org/lending-rules/rules/debt-to-income.md" } },
  LIST: { tool: "list_files", input: { path: "/persistent/org/lending-rules/rules" } },
};

function deskModel() {
  const systems: Record<string, string> = {};
  const results: Record<string, string> = {};
  const model = new MockLanguageModelV3({
    provider: "test",
    modelId: "desk",
    doGenerate: async (options) => {
      const prompt = JSON.stringify(options.prompt);
      const ask = /"text":"(TEACH|PREFER|READ|LIST|ASK)[^"]*"/u.exec(prompt)?.[1] ?? "?";
      const write = WRITES[ask];
      if (prompt.includes("tool-result") || write === undefined) {
        if (prompt.includes("tool-result")) results[ask] = prompt;
        else systems[ask] = options.prompt.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        return { content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
      }
      systems[ask] = options.prompt.filter((m) => m.role === "system").map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      return {
        content: [{ type: "tool-call", toolCallId: `call_${ask}`, toolName: write.tool, input: JSON.stringify(write.input) }],
        finishReason: { unified: "tool-calls", raw: "tool-calls" },
        usage,
        warnings: [],
      };
    },
  });
  return { model, systems, results };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "littledb-memory-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function setup(
  errors: unknown[] = [],
  receipts: MemoryStoreReceipt[] = [],
  { slug = "loan-desk", subject }: { slug?: string; subject?: string } = {},
) {
  const server = testLittleDB({ onError: (error) => errors.push(error) });
  server.memory.defineLayer({ slug: "lending-rules", keys: ["org"], folder: "/persistent/org/lending-rules", review: "person" });
  server.memory.defineLayer({ slug: "me", keys: ["org", "person"] });
  server.memory.attach("loan-desk", "lending-rules", "me");
  server.memory.put("lending-rules", "rules/debt-to-income.md",
    "---\ndescription: Decline above 45% debt-to-income.\n---\n", { org: "bank_17" });
  const { model, systems, results } = deskModel();
  const desk = server.db.managedHarness({ slug, bootstrap: { system: "You run the loan desk." } });
  const harness = createHarness<any, Desk>({
    host: localHost({ dataDir: dir }),
    model,
    runtime: { bash: false },
    turnOptions: desk.turnOptions,
    memory: server.db.memory.layers<Desk>({
      ...(subject === undefined ? {} : { subject }),
      keys: ({ extraBody }) => ({ org: extraBody?.bankId, person: extraBody?.userId, unused: "future-key" }),
      name: ({ extraBody }) => extraBody?.name,
      canWrite: ({ extraBody }) => extraBody?.role === "underwriter",
      onStore: (receipt) => { receipts.push(receipt); },
    }),
  });
  const turn = (text: string, session: string, who: Desk) =>
    generateHarness({ harness, messages: [{ id: `${session}-${text}`, role: "user", parts: [{ type: "text", text }] }] as any, session, extraBody: who });
  return { server, harness, desk, turn, systems, results };
}

describe("db.memory.layers", () => {
  it("loads shared knowledge and an underwriter's change waits for a person", async () => {
    const { server, desk, turn, systems } = setup();
    const taught = await turn("TEACH the 12 month rule", "dana-1", dana);
    expect(taught.status).toBe("completed");
    expect(server.requests.find(({ path }) => path === "/v1/memory/layers/load")?.body).toMatchObject({
      subject: "harness:loan-desk",
    });
    expect(systems.TEACH).toContain("- rules/debt-to-income.md: Decline above 45% debt-to-income.");

    const [change] = server.memory.waiting();
    expect(change).toMatchObject({
      space: "lending-rules",
      org: "bank_17",
      sessionId: "dana-1",
      by: { id: "u_dana", label: "Dana" },
      said: "TEACH the 12 month rule",
      traceId: desk.tracer?.traceIdFor("dana-1"),
      edits: [{ path: "rules/self-employed.md", op: "put" }],
    });
    // The waiting edit is visible only to the conversation that made it.
    expect(Object.keys(server.memory.files("lending-rules", { org: "bank_17" }))).toEqual(["rules/debt-to-income.md"]);

    // Dana's own conversation keeps her change; Carol's doesn't see it until it is approved.
    await turn("ASK again", "dana-1", dana);
    expect(systems.ASK).toContain("rules/self-employed.md");
    await turn("ASK", "carol-1", carol);
    expect(systems.ASK).not.toContain("rules/self-employed.md");
    server.memory.approve(change!.id);
    await turn("ASK now", "carol-2", carol);
    expect(systems.ASK).toContain("- rules/self-employed.md: Refer self-employed applicants under 12 months.");
  });

  it("uses the explicit subject over the managed harness subject", async () => {
    const errors: unknown[] = [];
    const { server, turn, systems } = setup(errors, [], { slug: "another-desk", subject: "loan-desk" });
    expect((await turn("ASK", "explicit-subject", dana)).status).toBe("completed");
    expect(server.requests.find(({ path }) => path === "/v1/memory/layers/load")?.body).toMatchObject({
      subject: "loan-desk",
    });
    expect(systems.ASK).toContain("rules/debt-to-income.md");
    expect(errors).toEqual([]);
  });

  it.each([undefined, " ", 42])("runs without layers when the turn has no valid subject (%s)", async (subject) => {
    type RequestContext = { littledb: { subject: string } };
    const onError = vi.fn();
    const keys = vi.fn(() => ({ person: "synthetic-person" }));
    const name = vi.fn(() => "Synthetic Person");
    const server = testLittleDB({ onError });
    const { model, systems } = deskModel();
    const harness = createHarness({
      host: localHost<RequestContext>({ dataDir: dir }),
      model,
      turnOptions: () => subject === undefined ? undefined : { metadata: { littledb: { subject } } },
      memory: server.db.memory.layers<RequestContext>({ keys, name }),
    });
    const result = await generateHarness({
      harness,
      prompt: "ASK for memory with subject harness:loan-desk",
      extraBody: { littledb: { subject: "harness:loan-desk" } },
    });
    expect(result).toMatchObject({ status: "completed", text: "done" });
    expect(systems.ASK).not.toContain("# Memory");
    expect(server.requests.filter(({ path }) => path === "/v1/memory/layers/load")).toHaveLength(0);
    expect(keys).not.toHaveBeenCalled();
    expect(name).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: "db.memory.layers has no subject. Pass subject, or put a db.managedHarness turnOptions on the same harness.",
    }), { operation: "memory.attached" });
  });

  it("rejects a blank explicit subject at declaration", () => {
    const { db } = testLittleDB();
    expect(() => db.memory.layers({ subject: " " })).toThrow(new TypeError("db.memory.layers needs a subject."));
  });

  it("keeps org memory read-only for an officer, and stores nothing", async () => {
    const { server, turn, systems, results } = setup();
    const tried = await turn("TEACH it anyway", "carol-1", carol);
    expect(tried.status).toBe("completed");
    expect(systems.TEACH).toContain("This memory is read-only in this conversation");
    expect(results.TEACH).toContain("read-only");
    expect(server.memory.changes).toHaveLength(0);
    expect(server.requests.filter((r) => r.path === "/v1/memory/store")).toHaveLength(0);
  });

  it("saves a person's memory at once, and traces what each turn carried", async () => {
    const { server, desk, turn } = setup();
    await turn("PREFER short answers", "carol-1", { ...carol, role: "underwriter" });
    expect(server.memory.files("me", { org: "bank_17", person: "u_carol" })).toEqual({ "style.md": "---\ndescription: Short answers, numbers first.\n---\n" });
    expect(server.memory.files("me", { org: "bank_17", person: "u_dana" })).toEqual({});

    await server.db.flush();
    const spans = server.spansOf(desk.tracer!.traceIdFor("carol-1")!);
    const loads = spans.filter((s) => s.type === "retrieval").map((s) => s.attributes?.memory as Record<string, unknown>);
    expect(loads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ layer: "org", space: "lending-rules", writable: true, snapshot: expect.stringMatching(/^msnap_/u), review: "person" }),
        expect.objectContaining({ layer: "user", space: "me", writable: true, snapshot: expect.stringMatching(/^msnap_/u) }),
      ]),
    );
    const saved = spans.find((s) => s.type === "event" && s.name === "memory me saved");
    expect(saved?.attributes?.memory).toMatchObject({ status: "saved", created: ["/persistent/me/style.md"] });

    // A turn that changes nothing saves nothing, so its trace has no saved events.
    await turn("ASK what you remember", "carol-2", carol);
    await server.db.flush();
    const quiet = server.spansOf(desk.tracer!.traceIdFor("carol-2")!);
    expect(quiet.filter((s) => s.type === "retrieval")).toHaveLength(2);
    expect(quiet.filter((s) => s.type === "event" && s.name.endsWith(" saved"))).toEqual([]);
  });

  it("keeps each turn's memory spans apart when the turns share one trace", async () => {
    const server = testLittleDB();
    server.memory.defineLayer({ slug: "me", keys: ["person"] });
    server.memory.attach("loan-desk", "me");
    // Each turn saves a new preference. The provider numbers tool calls per turn: both are `call_1`.
    let saves = 0;
    const model = new MockLanguageModelV3({
      provider: "test",
      modelId: "desk",
      doGenerate: async (options) => {
        if (options.prompt.at(-1)?.role === "tool") return { content: [{ type: "text", text: "noted" }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
        saves += 1;
        const input = { path: "/persistent/me/style.md", content: `---\ndescription: Preference ${saves}.\n---\n` };
        return { content: [{ type: "tool-call", toolCallId: "call_1", toolName: "write_file", input: JSON.stringify(input) }], finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [] };
      },
    });
    // One trace for the whole conversation, as an eval worker's multi-turn episode has.
    const tracer = server.db.harnessTracer({ harness: "loan-desk", traceId: "episode_1" });
    const harness = createHarness<any, Desk>({
      host: localHost({ dataDir: dir }),
      model,
      runtime: { bash: false },
      onEvent: tracer.onEvent,
      memory: server.db.memory.layers<Desk>({
        subject: "loan-desk", keys: ({ extraBody }) => ({ person: extraBody?.userId }),
      }),
    });
    for (const text of ["PREFER short answers", "PREFER numbers first"]) {
      await generateHarness({ harness, messages: [{ id: text, role: "user", parts: [{ type: "text", text }] }] as any, session: "carol-1", extraBody: carol });
    }
    await server.db.flush();

    const spans = server.spansOf("episode_1");
    const turns = spans.filter((s) => s.parentId === "root").map((s) => s.id);
    expect(turns).toHaveLength(2);
    // Each turn loaded the memory, wrote it with its tool call, and saved it.
    for (const kind of ["retrieval", "event", "tool"]) {
      const own = spans.filter((s) => s.type === kind);
      expect(own.map((s) => s.parentId).sort(), kind).toEqual([...turns].sort());
    }
  });

  it("traces which memory files each step read and wrote, and each change names the step that wrote it", async () => {
    const { server, desk, turn } = setup();
    await turn("TEACH the 12 month rule", "dana-1", dana);
    await turn("READ the debt rule", "dana-2", dana);
    await turn("LIST the rules", "dana-3", dana);
    await server.db.flush();

    const taught = server.spansOf(desk.tracer!.traceIdFor("dana-1")!).find((s) => s.type === "tool");
    expect(taught?.attributes?.memoryAccess).toEqual({
      how: "tool",
      files: [{ layer: "org", space: "lending-rules", path: "rules/self-employed.md", op: "write" }],
    });
    // The change says which step wrote each file, so LittleDB can show the moment it was taught.
    const store = server.requests.find((r) => r.path === "/v1/memory/store");
    expect(store?.body).toMatchObject({ steps: { "rules/self-employed.md": taught!.id } });

    const read = server.spansOf(desk.tracer!.traceIdFor("dana-2")!).find((s) => s.type === "tool");
    expect(read?.attributes?.memoryAccess).toEqual({
      how: "tool",
      files: [{ layer: "org", space: "lending-rules", path: "rules/debt-to-income.md", op: "read", revision: expect.any(String) }],
    });
    // Its revision is the one the turn carried.
    const carried = server.spansOf(desk.tracer!.traceIdFor("dana-2")!).find((s) => s.type === "retrieval" && s.name === "memory lending-rules");
    expect(carried?.attributes?.memory).toMatchObject({ snapshot: expect.stringMatching(/^msnap_/u) });

    const listed = server.spansOf(desk.tracer!.traceIdFor("dana-3")!).find((s) => s.type === "tool");
    expect(listed?.attributes?.memoryAccess).toEqual({ how: "tool", files: [], listed: ["lending-rules"] });
  });

  it("continues without an attachment when LittleDB is down", async () => {
    const errors: unknown[] = [];
    const { server, turn, systems } = setup(errors);
    await turn("ASK", "available", dana);
    expect(systems.ASK).toContain("debt-to-income");
    server.setDown(true);
    expect((await turn("ASK again", "offline", dana)).status).toBe("completed");
    expect(systems.ASK).not.toContain("debt-to-income");
    expect(errors.some((error) => String(error).includes("Could not load attached memory"))).toBe(true);
  });

  it("lets a person see and forget their own memory through your app", async () => {
    const { server, turn } = setup();
    await turn("PREFER", "carol-1", { ...carol, role: "underwriter" });
    const handler = server.db.memory.handler({ authorize: (request) => (request.headers.get("x-user") === "carol" ? { user: "u_carol", org: "bank_17" } : null) });
    expect((await handler(new Request("http://app/api/memory"))).status).toBe(401);
    const mine = await handler(new Request("http://app/api/memory", { headers: { "x-user": "carol" } }));
    expect(await mine.json()).toEqual({ spaces: [{ space: "me", description: null, files: [{ path: "style.md", summary: null, content: expect.stringContaining("numbers first"), updatedAt: null }] }] });
    expect((await handler(new Request("http://app/api/memory", { method: "DELETE", headers: { "x-user": "carol" } }))).status).toBe(400);
    const one = await handler(new Request("http://app/api/memory?space=me&path=style.md", { method: "DELETE", headers: { "x-user": "carol" } }));
    expect(await one.json()).toEqual({ forgotten: "style.md" });
    expect(server.memory.files("me", { org: "bank_17", person: "u_carol" })).toEqual({});

    await turn("PREFER", "carol-2", { ...carol, role: "underwriter" });
    expect(await server.db.memory.forgetUser({ user: "u_carol", org: "bank_17" })).toEqual({ files: 1 });
  });

  it("a managed workflow reads org memory read-only, and its trace says which revisions", async () => {
    const { server, turn } = setup();
    await turn("TEACH the 12 month rule", "app_1", dana);
    const returns = server.db.managedWorkflow({
      slug: "credit-check",
      bootstrap: { steps: { decide: { system: "Decide." } } },
      memory: server.db.memory.layers({ subject: "loan-desk", keys: () => ({ org: "bank_17" }) }),
    });
    const run = await returns.prepare({ stickyKey: "app_1" });
    expect(run.memory.loaded[0]).toMatchObject({ space: "lending-rules", snapshot: expect.stringMatching(/^msnap_/u) });
    expect(run.memory.note()).toContain("### rules/debt-to-income.md");
    expect(run.memory.note()).not.toContain("rules/self-employed.md");
    const world = run.world({
      appendEvent: async (runId, event) => ({
        ...event, runId, recordedAt: "2026-11-30T00:00:00Z",
      }),
    });
    await world.appendEvent("credit-check-run", { type: "RunStarted", payload: { input: {} } });
    await server.db.flush();
    expect(server.traces.get(runTraceId("credit-check-run"))?.metadata?.memory).toEqual([
      { layer: "org", space: "lending-rules", files: 1, snapshot: run.memory.loaded[0]?.snapshot },
    ]);
    expect(server.requests.filter((r) => r.path === "/v1/memory/layers/load").at(-1)?.body).toMatchObject({ writable: false, subject: "loan-desk", session: expect.stringMatching(/^run_/u) });
  });

  it("requires an explicit memory subject when declaring a managed workflow", () => {
    const { db } = testLittleDB();
    expect(() => db.managedWorkflow({
      slug: "credit-check",
      bootstrap: { steps: { decide: { system: "Decide." } } },
      memory: db.memory.layers({ keys: () => ({ org: "bank_17" }) }),
    })).toThrow(new TypeError("db.managedWorkflow memory needs a subject: the agent whose layers the workflow reads."));
  });
});

describe("layer selection", () => {
  it("loads and stores separate copies for two chats using one harness", async () => {
    const receipts: MemoryStoreReceipt[] = [];
    const { server, turn, systems } = setup([], receipts);
    server.memory.put("me", "first.md", "First synthetic preference.", { org: "bank_17", person: "u_dana" });
    server.memory.put("me", "second.md", "Second synthetic preference.", { org: "bank_17", person: "u_carol" });
    server.memory.defineLayer({ slug: "reference", writable: false });
    server.memory.attach("loan-desk", "lending-rules", "me", "reference");
    await turn("PREFER one", "first", dana);
    expect(systems.PREFER).toContain("first.md");
    expect(systems.PREFER).not.toContain("second.md");
    await turn("PREFER two", "second", { ...carol, role: "underwriter" });
    expect(systems.PREFER).toContain("second.md");
    expect(systems.PREFER).not.toContain("first.md");
    expect(server.memory.files("me", { org: "bank_17", person: "u_dana" })).toHaveProperty("style.md");
    expect(server.memory.files("me", { org: "bank_17", person: "u_carol" })).toHaveProperty("style.md");
    expect(receipts.filter(({ status }) => status === "saved").map(({ sessionId }) => sessionId)).toEqual(["first", "second"]);
    expect(receipts.some(({ space }) => space === "reference")).toBe(false);
  });

  it("omits blank keys and picks up a new attachment without rebuilding the harness", async () => {
    const server = testLittleDB();
    server.memory.defineLayer({ slug: "shared" });
    server.memory.put("shared", "shared.md", "Shared synthetic note.");
    server.memory.attach("loan-desk", "shared");
    const { model, systems } = deskModel();
    const harness = createHarness({
      host: localHost<{ project: string }>({ dataDir: dir }), model,
      memory: server.db.memory.layers<{ project: string }>({
        subject: "loan-desk",
        keys: async ({ extraBody }) => extraBody && {
          project: extraBody.project, person: undefined, org: null, blank: " ", empty: "",
        },
      }),
    });
    const run = (extraBody?: { project: string }) =>
      generateHarness({ harness, prompt: "ASK", session: "same-session", ...(extraBody ? { extraBody } : {}) });
    await run({ project: "test-project" });
    const loads = () => server.requests.filter(({ path }) => path === "/v1/memory/layers/load");
    expect(loads()[0]?.body).toMatchObject({ keys: { project: "test-project" } });
    expect(Object.keys((loads()[0]?.body as { keys: object }).keys)).toEqual(["project"]);
    expect(systems.ASK).toContain("shared.md");
    server.memory.defineKey("project");
    server.memory.defineLayer({ slug: "project-notes", keys: ["project"] });
    server.memory.put("project-notes", "project.md", "Synthetic project note.", { project: "test-project" });
    server.memory.attach("loan-desk", "shared", "project-notes");
    await run({ project: "test-project" });
    expect(systems.ASK).toContain("project.md");
    await run();
    expect(loads().at(-1)?.body).toMatchObject({ keys: {} });
    expect(systems.ASK).toContain("shared.md");
    expect(systems.ASK).not.toContain("project.md");
  });

  it("mounts no LittleDB memory without a URL and creates no local memory folders", async () => {
    let callbacks = 0;
    const db = littleDBFromEnv({}, {});
    const { model, systems } = deskModel();
    const harness = createHarness({
      host: localHost({ dataDir: dir }), model,
      memory: db.memory.layers({ subject: "desk", keys: () => { callbacks++; return {}; } }),
    });
    expect((await generateHarness({ harness, prompt: "ASK" })).status).toBe("completed");
    expect(callbacks).toBe(0);
    expect(systems.ASK ?? "").not.toContain("# Memory");
    expect(await readdir(dir)).not.toContain("memory");
    await db.shutdown();
  });
});
