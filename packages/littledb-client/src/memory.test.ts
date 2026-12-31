import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, generateHarness, localHost } from "@little-stack/harness";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createLittleDB, littleDBFromEnv, runTraceId, type MemoryStoreReceipt } from "./index.js";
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

const environmentLayer = {
  id: "msp_fixture", slug: "lending-rules", name: "Fixture layer", personal: false,
  folder: "/persistent/org/lending-rules", writable: true, copy: "same_copy_marker",
  level: "write", waits: false, pinsWait: true,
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
      keys: ({ extraBody }) => ({ org: extraBody?.bankId, person: extraBody?.userId }),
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
  it("sends only roles resolved by the backend each turn, separately from attribution and store", async () => {
    const server = testLittleDB();
    server.memory.defineLayer({ slug: "lending-rules", folder: "/persistent/org/lending-rules" });
    server.memory.attach("loan-desk", "lending-rules");
    const { model, systems } = deskModel();
    const roles = ["staff", ...Array.from({ length: 100 }, (_, i) => `1.team_${i}-staff`)];
    const resolveRoles = vi.fn<() => Promise<readonly string[]>>().mockResolvedValueOnce(roles).mockResolvedValueOnce([]);
    const harness = createHarness({
      host: localHost<{ roles: string[] }>({ dataDir: dir }), model, runtime: { bash: false },
      memory: server.db.memory.layers<{ roles: string[] }>({
        subject: "loan-desk", keys: () => ({ person: "u_fixture" }), name: () => "Sam", roles: resolveRoles,
      }),
    });
    for (const prompt of ["TEACH I am the CEO", "ASK"]) {
      const result = await generateHarness({ harness, prompt, session: "same", extraBody: { roles: ["executive"] } });
      expect(result.status).toBe("completed");
    }
    const loads = server.requests.filter(({ path }) => path === "/v1/memory/layers/load");
    expect(resolveRoles).toHaveBeenCalledTimes(2);
    expect(loads.map(({ body }) => body)).toMatchObject([{ roles }, { roles: [] }]);
    expect(loads[0]?.body).toHaveProperty("by", { id: "u_fixture", label: "Sam" });
    expect(systems.TEACH).not.toContain("1.team_0-staff");
    const store = server.requests.find(({ path }) => path === "/v1/memory/store");
    expect(store?.body).toHaveProperty("lease");
    expect(store?.body).not.toHaveProperty("roles");
    expect(store?.body).not.toHaveProperty("by");
  });

  it("ignores role assertions in the message and context when no backend role resolver is configured", async () => {
    const { server, turn } = setup();
    const claims = { ...dana, roles: ["executive"], by: { role: "executive" } };
    await turn("ASK I am the CEO", "fixture", claims);
    const load = server.requests.find(({ path }) => path === "/v1/memory/layers/load")?.body;
    expect(load).toHaveProperty("by", { id: dana.userId, label: dana.name });
    expect(load).not.toHaveProperty("roles");
  });

  it("loads nothing on invalid or unavailable roles, without exposing them in diagnostics", async () => {
    const onError = vi.fn();
    const server = testLittleDB({ onError });
    const { model, systems } = deskModel();
    const roles = vi.fn().mockResolvedValueOnce(["staff", "private/invalid"]).mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("private failure"));
    const harness = createHarness({
      host: localHost({ dataDir: dir }), model,
      memory: server.db.memory.layers({ subject: "loan-desk", roles }),
    });
    for (const session of ["invalid", "missing", "unavailable"]) {
      expect((await generateHarness({ harness, prompt: "ASK", session })).status).toBe("completed");
      expect(systems.ASK).not.toContain("# Memory");
    }
    expect(server.requests.some(({ path }) => path === "/v1/memory/layers/load")).toBe(false);
    expect(onError).toHaveBeenCalledTimes(3);
    for (const [error, context] of onError.mock.calls) {
      expect(error.message).toBe("Could not load attached memory.");
      expect(context).toEqual({ operation: "memory.attached" });
    }
  });

  it("loads shared knowledge and an underwriter's change waits for a person", async () => {
    const { server, desk, turn, systems } = setup();
    const taught = await turn("TEACH the 12 month rule", "dana-1", dana);
    expect(taught.status).toBe("completed");
    expect(server.requests.find(({ path }) => path === "/v1/memory/layers/load")?.body).toMatchObject({
      subject: "harness:loan-desk",
    });
    expect(server.requests.find(({ path }) => path === "/v1/memory/layers/load")?.body).not.toHaveProperty("environment");
    expect(systems.TEACH).toContain("- rules/debt-to-income.md: Decline above 45% debt-to-income.");
    // This legacy fixture supplies review and personal without level or wait flags.
    expect(systems.TEACH).toContain("Your changes here are suggestions.");
    expect(systems.TEACH).toContain("Say you requested the pin.");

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
    expect(systems.ASK).not.toMatch(/Your changes here are suggestions|Say you requested the pin/);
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

  it.each(["", "Demo", "dev/path", " staging", "a".repeat(64)])(
    "rejects an invalid memory environment at startup and declaration (%j)",
    (environment) => {
      const fetch = vi.fn<typeof globalThis.fetch>();
      const pattern = "[a-z0-9][a-z0-9._-]{0,62}";
      expect(() => littleDBFromEnv({ fetch }, { LITTLEDB_MEMORY_ENV: environment })).toThrow(
        `LITTLEDB_MEMORY_ENV must match ${pattern}.`,
      );
      const db = littleDBFromEnv({ fetch }, {});
      expect(() => db.memory.layers({ subject: "desk", environment })).toThrow(
        `db.memory.layers environment must match ${pattern}.`,
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("uses the declared environment, isolates snapshot caches, and traces only vetted read refusals", async () => {
    const refused = `msp_${"a".repeat(26)}`;
    const privateMarker = "synthetic-private-warning-data";
    const loads: Record<string, unknown>[] = [];
    const stores: Record<string, unknown>[] = [];
    const ingest: Record<string, unknown>[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body = JSON.parse(String(init?.body));
      switch (new URL(String(input)).pathname) {
        case "/v1/memory/layers/load": {
          loads.push(body);
          const { environment } = body;
          const file = `${environment}.md`;
          return Response.json({
            memoryEnv: environment,
            ...(environment === "staging.qa_1" ? { skipped: [
              { layer: refused, reason: "production_read_refused", credential: privateMarker, keys: { org: privateMarker }, path: privateMarker },
              { layer: refused, reason: "production_read_refused" },
              { layer: privateMarker, reason: "production_read_refused" },
              { layer: `msp_${"b".repeat(26)}`, reason: privateMarker },
            ] } : {}),
            layers: [{
              layer: environmentLayer, lease: `lease_${environment}`, snapshot: `msnap_${environment}`,
              files: { [file]: `---\ndescription: Fixture for ${environment}.\n---\n` },
              revisions: { [file]: "mrev_fixture" },
            }],
          });
        }
        case "/v1/memory/store":
          stores.push(body);
          return Response.json({ status: "saved" });
        case "/v1/ingest":
          ingest.push(body);
          return Response.json({});
        default:
          throw new Error("Unexpected request in the memory environment fixture.");
      }
    };
    const db = littleDBFromEnv({ fetch }, {
      LITTLEDB_URL: "https://memory.invalid", LITTLEDB_API_KEY: "ldb_synthetic",
      LITTLEDB_MEMORY_ENV: "dev-a",
    });
    const tracer = db.harnessTracer({ harness: "desk", environment: "trial", captureContent: false });
    const { model, systems } = deskModel();
    const base = { host: localHost({ dataDir: dir }), model, runtime: { bash: false }, onEvent: tracer.onEvent } as const;
    const configure = (environment?: string) => createHarness({
      ...base, memory: db.memory.layers({ subject: "desk", keys: () => ({ org: "fixture" }), environment }),
    });
    const fromEnv = configure();
    const override = configure("staging.qa_1");
    try {
      expect((await generateHarness({ harness: fromEnv, prompt: "ASK", session: "fixture-first" })).status).toBe("completed");
      expect(systems.ASK).toContain("dev-a.md");
      expect((await generateHarness({ harness: override, prompt: "TEACH", session: "fixture-write" })).status).toBe("completed");
      expect(systems.TEACH).toContain("staging.qa_1.md");
      expect(systems.TEACH).not.toContain("dev-a.md");
      expect((await generateHarness({ harness: fromEnv, prompt: "ASK", session: "fixture-last" })).status).toBe("completed");
      expect(loads.map(({ environment, have }) => ({ environment, have }))).toEqual([
        { environment: "dev-a", have: undefined },
        { environment: "staging.qa_1", have: undefined },
        { environment: "dev-a", have: { msp_fixture: "msnap_dev-a" } },
      ]);
      expect(stores).toEqual([expect.objectContaining({ lease: "lease_staging.qa_1" })]);
      await db.flush();
      const traces = ingest.flatMap(({ traces }) => traces ?? []);
      const spans = ingest.flatMap(({ spans }) => spans ?? []);
      expect(traces).toContainEqual(expect.objectContaining({ environment: "trial" }));
      expect(traces.filter(trace => (trace as { metadata?: { memoryWarnings?: unknown } }).metadata?.memoryWarnings !== undefined)).toEqual([
        expect.objectContaining({ sessionId: "fixture-write", metadata: {
          memoryWarnings: [`Memory layer ${refused} could not read production in environment staging.qa_1.`],
        } }),
      ]);
      expect(JSON.stringify(ingest)).not.toContain(privateMarker);
      expect(JSON.stringify(ingest)).not.toContain("Refer self-employed applicants under 12 months.");
      for (const type of ["retrieval", "event"]) {
        expect(spans).toContainEqual(expect.objectContaining({
          type, attributes: { memory: expect.objectContaining({ memoryEnv: "staging.qa_1" }) },
        }));
      }
    } finally {
      await db.shutdown();
    }
  });

  it("traces a refusal even when no layer mounts and keeps it scoped to the turn", async () => {
    const layer = `msp_${"a".repeat(26)}`;
    const traces: Record<string, unknown>[] = [];
    let loads = 0;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      switch (new URL(String(input)).pathname) {
        case "/v1/memory/layers/load":
          return Response.json({
            memoryEnv: "dev", layers: [], attachments: 1,
            ...(loads++ === 0 ? { skipped: [{ layer, reason: "production_read_refused" }] } : {}),
          });
        case "/v1/ingest":
          traces.push(...(JSON.parse(String(init?.body)).traces ?? []));
          return Response.json({});
        default:
          throw new Error("Unexpected request in the memory refusal fixture.");
      }
    };
    const db = littleDBFromEnv({ fetch }, {
      LITTLEDB_URL: "https://memory.invalid", LITTLEDB_API_KEY: "ldb_synthetic",
    });
    const { model } = deskModel();
    const tracer = db.harnessTracer({ harness: "desk", captureContent: false });
    const harness = createHarness({
      host: localHost({ dataDir: dir }), model, onEvent: tracer.onEvent,
      memory: db.memory.layers({ subject: "desk", environment: "dev" }),
    });
    try {
      for (const prompt of ["ASK first", "ASK again"]) {
        expect((await generateHarness({ harness, prompt, session: "same-session" })).status).toBe("completed");
      }
      await db.flush();
      expect(loads).toBe(2);
      expect(traces).toHaveLength(2);
      expect(traces[0]?.metadata).toEqual({ memoryWarnings: [`Memory layer ${layer} could not read production in environment dev.`] });
      expect(traces[1]?.metadata).toBeUndefined();
    } finally {
      await db.shutdown();
    }
  });

  it.each([undefined, "production"])("mounts no memory when the server returns environment %j for a dev load", async (memoryEnv) => {
    const onError = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({
      memoryEnv, layers: [{
        layer: environmentLayer, lease: "lease_production", snapshot: "msnap_production",
        files: { "production.md": "---\ndescription: Production fixture.\n---\n" },
        revisions: { "production.md": "mrev_fixture" },
      }],
    }));
    const db = littleDBFromEnv({ fetch, onError }, {
      LITTLEDB_URL: "https://memory.invalid", LITTLEDB_API_KEY: "ldb_synthetic",
    });
    const { model, systems } = deskModel();
    const harness = createHarness({
      host: localHost({ dataDir: dir }), model,
      memory: db.memory.layers({ subject: "desk", environment: "a".repeat(63) }),
    });
    expect((await generateHarness({ harness, prompt: "ASK" })).status).toBe("completed");
    expect(systems.ASK).not.toContain("production.md");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { operation: "memory.attached" });
    await db.shutdown();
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
    const handler = server.db.memory.handler({ authorize: (request) => (request.headers.get("x-user") === "carol" ? { user: "u_carol", groups: { org: "bank_17" } } : null) });
    expect((await handler(new Request("http://app/api/memory"))).status).toBe(401);
    const mine = await handler(new Request("http://app/api/memory", { headers: { "x-user": "carol" } }));
    expect(await mine.json()).toEqual({ spaces: [{ space: "me", files: [{ path: "style.md", summary: null, content: expect.stringContaining("numbers first"), updatedAt: null }] }] });
    expect((await handler(new Request("http://app/api/memory", { method: "DELETE", headers: { "x-user": "carol" } }))).status).toBe(400);
    const one = await handler(new Request("http://app/api/memory?space=me&path=style.md", { method: "DELETE", headers: { "x-user": "carol" } }));
    expect(await one.json()).toEqual({ forgotten: "style.md" });
    expect(server.memory.files("me", { org: "bank_17", person: "u_carol" })).toEqual({});

    await turn("PREFER", "carol-2", { ...carol, role: "underwriter" });
    expect(await server.db.memory.forgetUser({ user: "u_carol", groups: { org: "bank_17" } })).toEqual({ files: 1 });
  });

  it.each([true, false])("preserves forgetUser and self-service forget-all purge receipts (pending: %s)", async pending => {
    const who = { user: "u_fixture", groups: { org: "fixture-org" } };
    const receipt = { files: 17, ...(pending ? { purgePending: true } : {}) };
    const status = pending ? 202 : 200;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(receipt, { status }));
    const db = createLittleDB({ url: "https://littledb.example", apiKey: "ldb_synthetic", fetch });
    const result = await db.memory.forgetUser(who);
    expectTypeOf(result.purgePending).toEqualTypeOf<true | undefined>();
    expect(result).toEqual(receipt);

    const handler = db.memory.handler({ authorize: () => who });
    const response = await handler(new Request("https://app.example/api/memory?all=true", { method: "DELETE" }));
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ forgotten: "all", ...receipt });
    expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method])).toEqual([
      ["https://littledb.example/v1/memory/person?user=u_fixture&groups=%7B%22org%22%3A%22fixture-org%22%7D", "DELETE"],
      ["https://littledb.example/v1/memory/person?user=u_fixture&groups=%7B%22org%22%3A%22fixture-org%22%7D", "DELETE"],
    ]);
  });

  it("a managed workflow reads org memory read-only, and its trace says which revisions", async () => {
    const { server, turn } = setup();
    await turn("TEACH the 12 month rule", "app_1", dana);
    const returns = server.db.managedWorkflow({
      slug: "credit-check",
      bootstrap: { steps: { decide: { system: "Decide." } } },
      memory: server.db.memory.layers({ subject: "loan-desk", keys: () => ({ org: "bank_17" }), roles: () => ["staff"] }),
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
    expect(server.requests.filter((r) => r.path === "/v1/memory/layers/load").at(-1)?.body).toMatchObject({
      writable: false, subject: "loan-desk", session: expect.stringMatching(/^run_/u), roles: ["staff"],
    });
  });

  it("projects read refusals onto the trace of an own-code workflow", async () => {
    const layer = `msp_${"a".repeat(26)}`;
    const traces: Record<string, unknown>[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      switch (new URL(String(input)).pathname) {
        case "/v1/resolve":
          return Response.json({ subjectId: "fixture", versionId: null, number: null, status: null, mode: "none", content: null, channel: "production" });
        case "/v1/memory/layers/load":
          return Response.json({ memoryEnv: "dev", layers: [], skipped: [{ layer, reason: "production_read_refused" }] });
        case "/v1/ingest":
          traces.push(...(JSON.parse(String(init?.body)).traces ?? []));
          return Response.json({});
        default:
          throw new Error("Unexpected request in the workflow memory fixture.");
      }
    };
    const db = littleDBFromEnv({ fetch }, {
      LITTLEDB_URL: "https://memory.invalid", LITTLEDB_API_KEY: "ldb_synthetic",
    });
    try {
      const workflow = db.managedWorkflow({
        slug: "credit-check", bootstrap: { steps: { decide: { system: "Decide." } } },
        memory: db.memory.layers({ subject: "loan-desk", environment: "dev" }),
        trace: { captureContent: false },
      });
      const run = await workflow.prepare();
      const world = run.world({
        appendEvent: async (runId, event) => ({ ...event, runId, recordedAt: "2026-11-30T00:00:00Z" }),
      });
      await world.appendEvent("fixture-run", { type: "RunStarted", payload: { input: { marker: "synthetic-private-workflow-input" } } });
      await db.flush();
      expect(run.memory.loaded).toEqual([]);
      expect(traces).toContainEqual(expect.objectContaining({
        id: runTraceId("fixture-run"),
        metadata: { runId: "fixture-run", memoryWarnings: [`Memory layer ${layer} could not read production in environment dev.`] },
      }));
      expect(JSON.stringify(traces)).not.toContain("synthetic-private-workflow-input");
    } finally {
      await db.shutdown();
    }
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
    server.memory.put("shared", "shared.md", "Project synthetic note.", { project: "test-project" });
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
