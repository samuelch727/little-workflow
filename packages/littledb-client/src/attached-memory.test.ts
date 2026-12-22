import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, createHarnessSnapshotRegistry, generateHarness, localHost } from "@little-stack/harness";
import { createTurnId } from "@little-stack/harness/internals";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { createLittleDB } from "./client.js";
import type { SpanInput } from "./contract.js";
import type { Exporter, LittleDBErrorHandler } from "./exporter.js";
import { createHarnessTracer, createManagedMemory, createMemoryLinks, createTransport, turnTraceId } from "./harness/index.js";
import { LittleDBError, type AttachedMemoryOptions, type MemoryStoreReceipt } from "./index.js";

const chat: AttachedMemoryOptions = {
  subject: "desk", session: "chat-1",
  keys: { person: "u:synthetic", project: "first" },
  userLabel: "Synthetic Label",
  managed: { agent: "agt_desk", scope: "production", person: "end-user-token" },
};

function layer(slug: string, personal = false) {
  return {
    layer: {
      id: `msp_${slug}`, slug, name: slug === "project" ? "Project" : "Personal",
      personal, folder: `/persistent/memory/${slug}`, writable: !personal, review: "none",
      sharedBy: personal ? "Only this person sees this." : "Shared with the project.",
      belongsShort: "The first sentence.", notForShort: "Other topics.",
      belongs: "The first sentence. More context here.", notFor: "Other topics. More about exclusions.",
      examples: [{ text: "A decision", belongs: true }, { text: "A nickname", belongs: false }],
    },
    listing: { bytes: personal ? 650 : 850, order: ["b.md", "a.md"] },
    snapshot: `msnap_${slug}`, lease: `lease_${slug}`,
    files: { "a.md": "synthetic A", "b.md": "synthetic B" },
    revisions: { "a.md": "mrev_a", "b.md": "mrev_b" },
  };
}

function withCopy<C>(entry: ReturnType<typeof layer>, copy: C) {
  return { ...entry, layer: { ...entry.layer, copy } };
}

function fixture() {
  const pending: (object | number)[] = [];
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const errors: { error: unknown; operation: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push({ path, body: JSON.parse(String(init?.body)) });
    const response = pending.shift();
    if (response === undefined) throw new Error("Missing synthetic response");
    if (response instanceof Error) throw response;
    if (response instanceof Response) return response;
    if (typeof response === "number") return Response.json({ error: { message: "private response text" } }, { status: response });
    return Response.json(response);
  };
  const connection = { url: "https://memory.invalid", apiKey: "synthetic", fetch: fetcher };
  const onError: LittleDBErrorHandler = (error, { operation }) => { errors.push({ error, operation }); };
  return { calls, errors, pending, onError, connection };
}

const read = (session = chat.session, turnId = "turn-1") => ({ session: { id: session }, turnId });
const documentLine = `document: littledb-file:${"a".repeat(64)}`;
const documentMemory = `---\ndescription: A synthetic plan from Sam.\n${documentLine}\n---\nSynthetic milestone.`;

function documentError(status: number, code: string, reason: string, path = "document") {
  return Response.json({ error: { code, message: "private response text", details: [{ path, message: reason }] } }, { status });
}

function rejectedResponse(status: number, code: string) {
  return Response.json({
    error: { code, message: "synthetic provider text", details: { label: "synthetic label", value: "synthetic value" } },
  }, { status });
}

function expectDiagnostic(error: unknown, status: number, code: string, message: string) {
  expect(error).toBeInstanceOf(LittleDBError);
  expect(error).toMatchObject({ status, code, message });
  const diagnostic = error as LittleDBError;
  expect(diagnostic.details).toBeUndefined();
  expect(diagnostic.hint).toBeUndefined();
  expect(diagnostic.problem).toBeUndefined();
  expect(diagnostic.cause).toBeUndefined();
}

describe("read-only attached memory for snapshots", () => {
  it("uses fresh online read-only views and keeps the scoped revision receipt outside the snapshot", async () => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const project = layer("project");
    const view = { ...project, layer: { ...project.layer, writable: false } };
    const digest = ("sha256:" + "a".repeat(64)) as `sha256:${string}`;
    const installation = db.memory.snapshotAttached({
      policy: digest,
      layers: [{ id: view.layer.id, harnessDir: view.layer.folder, maxIndexBytes: 512 }],
      requestForTurn: async () => ({ subject: chat.subject, keys: chat.keys, managed: chat.managed! }),
    });
    const registry = await createHarnessSnapshotRegistry({
      runtime: digest,
      tools: {},
      envelope: { allowedTools: ["read_file"] },
      capabilities: { installation: digest, authorize: async () => "authorized_scope", memory: installation },
    });
    const model = new MockLanguageModelV3();
    const snapshot = await registry.snapshot(registry.admit({ harnessFormat: 1, system: "Fixture", files: {} }).content, {
      model, ...registry.capabilityPins!,
    });
    const turn = { snapshot, sessionId: chat.session };
    const modified = { ...view, snapshot: "msnap_revised" };
    pending.push({ layers: [view] }, { layers: [view] }, { layers: [modified] });
    const first = await installation.load(turn, "first");
    const next = await installation.load(turn, "second");
    const changed = await installation.load(turn, "third");
    expect(first).toEqual([{
      id: view.layer.id, harnessDir: view.layer.folder, receipt: expect.any(String),
      files: view.files, index: view.listing.order, pins: [],
    }]);
    expect(next).toEqual(first);
    expect(changed[0]?.receipt).not.toEqual(first[0]?.receipt);
    expect(JSON.stringify(snapshot)).not.toMatch(/synthetic A|msnap_project|authorized_scope/);
    for (const call of calls) {
      expect(call).toMatchObject({ path: "/v1/memory/layers/load", body: { writable: false, list: { bytes: 512 } } });
      expect(call.body).not.toHaveProperty("have");
    }

    pending.push({ layers: [] }, { layers: [project] }, { layers: [{ ...view, since: view.snapshot, files: {} }] }, 503, 503);
    for (const label of ["missing", "writable", "delta", "unavailable"]) {
      await expect(installation.load(turn, label)).rejects.toThrow(/view is unavailable/);
    }
    expect(calls).toHaveLength(8);
    expect(calls.every(call => call.path === "/v1/memory/layers/load")).toBe(true);
  });
});

describe("attached memory", () => {
  it.each(["accepted", "expired", "aborted", "withdrawn", "terminal", "transport"])("only retries explicit pending receipts until %s", async outcome => {
    vi.useFakeTimers();
    try {
      const { calls, pending, connection } = fixture();
      const db = createLittleDB(connection);
      const turnId = createTurnId();
      const traceId = turnTraceId(chat.session, turnId);
      const entry = layer("project");
      pending.push({ layers: [{ ...entry, layer: { ...entry.layer, copy: "copyA", receipt: true },
        leaseExpiresAt: new Date(Date.now() + (outcome === "expired" ? 9_000 : 20_000)).toISOString() }] },
      outcome === "terminal" ? { status: "refused" } : outcome === "transport" ? 503 : { status: "pending" },
      { status: "pending" }, { status: "accepted" });
      const loaded = await db.memory.attached({ ...chat, scanTurn: { turnId, traceId } });
      await loaded.memory[0]!.backend.load(read(chat.session, turnId));
      const abort = new AbortController();
      let current = true;
      const submitted = loaded.completeScanTurn!(traceId, abort.signal, () => current);
      expect(loaded.completeScanTurn!(traceId)).toBe(submitted);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(calls).toHaveLength(2);
      if (outcome === "aborted") abort.abort();
      if (outcome === "withdrawn") current = false;
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toHaveLength(["accepted", "expired"].includes(outcome) ? 3 : 2);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(calls).toHaveLength(["accepted", "expired"].includes(outcome) ? 3 : 2);
      await vi.advanceTimersByTimeAsync(1);
      expect(await submitted).toBe(outcome === "accepted" ? "accepted" : outcome === "expired" ? "pending" : "refused");
      expect(calls.slice(1)).toEqual(Array.from({ length: outcome === "accepted" ? 3 : outcome === "expired" ? 2 : 1 },
        () => ({ path: "/v1/memory/turn", body: { leases: [entry.lease] } })));
    } finally { vi.useRealTimers(); }
  });

  it("keeps overlapping attached loads bound to their own reserved turns and sends one receipt", async () => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const firstTurn = createTurnId();
    const secondTurn = createTurnId();
    const firstTrace = turnTraceId(chat.session, firstTurn);
    const secondTrace = turnTraceId(chat.session, secondTurn);
    expect(firstTrace).not.toBe(secondTrace);
    const view = (label: string) => ({ ...layer("project"), lease: `lease_${label}`,
      layer: { ...layer("project").layer, copy: label, receipt: true } });
    pending.push({ layers: [view("A")] }, { layers: [view("B")] });
    const [a, b] = await Promise.all([
      db.memory.attached({ ...chat, scanTurn: { turnId: firstTurn, traceId: firstTrace } }),
      db.memory.attached({ ...chat, scanTurn: { turnId: secondTurn, traceId: secondTrace } }),
    ]);
    expect(calls.map(call => call.body.traceId)).toEqual([firstTrace, secondTrace]);
    await expect(a.memory[0]!.backend.load(read(chat.session, secondTurn))).rejects.toThrow("for one turn");
    await a.memory[0]!.backend.load(read(chat.session, firstTurn));
    await b.memory[0]!.backend.load(read(chat.session, secondTurn));
    expect(await a.completeScanTurn!(secondTrace)).toBe("refused");
    pending.push({ status: "accepted" }, { status: "pending" });
    expect(await Promise.all([a.completeScanTurn!(firstTrace), a.completeScanTurn!(firstTrace)])).toEqual(["accepted", "accepted"]);
    expect(await b.completeScanTurn!(secondTrace)).toBe("pending");
    expect(calls.slice(2)).toEqual([
      { path: "/v1/memory/turn", body: { leases: ["lease_A"] } },
      { path: "/v1/memory/turn", body: { leases: ["lease_B"] } },
    ]);
  });
  it("loads two ordered mounts in one request and uses the authorized listing and guide", async () => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const project = withCopy(layer("project"), "A");
    const personal = layer("personal", true);
    pending.push({ attachments: 3, layers: [project, personal] });
    const { memory, layers, attachments } = await db.memory.attached({ ...chat, listBytes: 1500 });
    expect(calls).toEqual([{
      path: "/v1/memory/layers/load",
      body: { ...chat, listBytes: undefined, writable: true, list: { bytes: 1500 } },
    }]);
    expect(attachments).toBe(3);
    expect(layers).toEqual([
      { id: "msp_project", slug: "project", name: "Project", personal: false, folder: "/persistent/memory/project", writable: true, copy: "A" },
      { id: "msp_personal", slug: "personal", name: "Personal", personal: true, folder: "/persistent/memory/personal", writable: false },
    ]);
    expect(memory.map((option) => [option.harnessDir, option.maxIndexBytes, option.canWrite({})])).toEqual([
      ["/persistent/memory/project", 850, true], ["/persistent/memory/personal", 650, false],
    ]);
    expect(memory[0]!.description).toBe("Project. Shared with the project.\nFor: The first sentence.\nNot for: Other topics.");
    expect(memory[0]!.guide).toContain("For: The first sentence. More context here.\n\nNot for: Other topics. More about exclusions.");
    expect(memory[0]!.guide).toContain("- Belongs: A decision\n- Does not belong: A nickname");
    expect(await memory[0]!.backend.load(read())).toMatchObject({ files: project.files, index: ["b.md", "a.md"] });
    expect(await memory[1]!.backend.load(read())).toMatchObject({ files: personal.files });
    expect(calls).toHaveLength(1);
  });

  it("sends app-key attribution only on the load and preserves omitted response fields", async () => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const { managed: _managed, ...appChat } = chat;
    pending.push({ layers: [] }, { attachments: 0, layers: [] });
    expect(await db.memory.attached(appChat)).toEqual({ memory: [], layers: [], attachments: undefined });
    expect(calls[0]!.body).toEqual({
      ...appChat, by: { id: chat.keys.person, label: chat.userLabel }, writable: true, list: { bytes: 8000 },
    });
    expect(await db.memory.attached({ ...appChat, keys: {}, writable: false })).toEqual({ memory: [], layers: [], attachments: 0 });
    expect(calls[1]!.body).not.toHaveProperty("by");
  });

  it("partitions snapshot offers by roles and never retries a refused load without them", async () => {
    const { calls, pending, connection, onError, errors } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const project = withCopy(layer("project"), "A");
    const view = { layers: [{ ...project, layer: { ...project.layer, writable: false } }] };
    pending.push(view, view, { layers: [] }, { layers: [] }, 403);
    const permissions = [];
    for (const roles of [["staff"], ["staff"], ["contractor"], [], ["staff"]]) {
      const result = await db.memory.attached({ ...chat, roles });
      permissions.push(result.memory.map(mount => mount.canWrite({})));
    }
    expect(permissions).toEqual([[false], [false], [], [], []]);
    expect(calls.map(({ body }) => [body.roles, body.have])).toEqual([
      [["staff"], undefined], [["staff"], { msp_project: "msnap_project" }],
      [["contractor"], undefined], [[], undefined], [["staff"], { msp_project: "msnap_project" }],
    ]);
    expect(errors).toEqual([{ operation: "memory.attached", error: expect.objectContaining({ status: 403 }) }]);
  });

  it("completes only the layers authorized by a fresh matching delta", async () => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const project = withCopy(layer("project"), "Ab_-".repeat(50));
    const personal = layer("personal", true);
    pending.push(
      { attachments: 2, layers: [project, personal] },
      { attachments: 2, layers: [{ ...project, since: project.snapshot, files: {} }] },
      { attachments: 2, layers: [personal] },
    );
    await db.memory.attached(chat);
    const next = await db.memory.attached({ ...chat, session: "chat-2" });
    expect(calls[1]!.body.have).toEqual({ msp_project: project.snapshot, msp_personal: personal.snapshot });
    expect(calls[1]!.body).not.toHaveProperty("copy");
    expect(next.layers.map(({ id }) => id)).toEqual([project.layer.id]);
    expect(next.layers[0]!.copy).toBe(project.layer.copy);
    expect(await next.memory[0]!.backend.load(read("chat-2"))).toMatchObject({ files: project.files });
    await db.memory.attached({ ...chat, keys: { ...chat.keys, project: "second" } });
    expect(calls[2]!.body).not.toHaveProperty("have");
  });

  it("uses fresh review flags with cached files and never falls back to a grant for invalid metadata", async () => {
    const { pending, connection, errors, onError } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const entry = withCopy(layer("project"), "copy_project");
    const delta = { ...entry, since: entry.snapshot, files: {} };
    pending.push(
      { layers: [{ ...entry, layer: { ...entry.layer, level: "write", waits: false, pinsWait: true } }] },
      { layers: [{ ...delta, layer: { ...entry.layer, level: "suggest", waits: true, pinsWait: true } }] },
      { layers: [{ ...delta, layer: { ...entry.layer, level: "write", waits: true, pinsWait: true } }] },
      { layers: [] },
    );
    expect((await db.memory.attached(chat)).memory[0]?.savePolicy).toEqual({ waits: false, pinsWait: true });
    expect((await db.memory.attached(chat)).memory[0]?.savePolicy).toEqual({ waits: true, pinsWait: true });
    const capped = await db.memory.attached({ ...chat, writable: false });
    expect(capped.memory[0]?.canWrite({})).toBe(false);
    expect(capped.memory[0]?.savePolicy).toBeUndefined();
    expect((await db.memory.attached(chat)).memory).toEqual([]);
    expect(errors).toEqual([]);
    for (const invalid of [{ level: "none" }, { level: "read", writable: true }, { waits: "yes" }]) {
      pending.push({ layers: [{ ...entry, layer: { ...entry.layer, ...invalid } }] });
      expect((await db.memory.attached(chat)).memory).toEqual([]);
    }
    expect(errors).toHaveLength(3);
  });

  it("completes legacy deltas within the same input partition and separates orgs and agent scopes", async () => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const project = layer("project");
    const response = { attachments: 1, layers: [project] };
    pending.push(response, { attachments: 1, layers: [{ ...project, files: {}, since: project.snapshot }] }, response, response, response, response);
    await db.memory.attached(chat);
    const next = await db.memory.attached(chat);
    expect(next.layers[0]).not.toHaveProperty("copy");
    expect(await next.memory[0]!.backend.load(read())).toMatchObject({ files: project.files });
    await db.memory.attached({ ...chat, keys: { ...chat.keys, project: "second" } });
    await db.memory.attached({ ...chat, keys: { ...chat.keys, org: "another" } });
    await db.memory.attached({ ...chat, managed: { ...chat.managed!, scope: "branch:other" } });
    await db.memory.attached({ ...chat, managed: { ...chat.managed!, agent: "agt_other" } });
    expect(calls[1]!.body.have).toEqual({ msp_project: project.snapshot });
    expect(calls.slice(2).map(({ body }) => body.have)).toEqual([undefined, undefined, undefined, undefined]);
  });

  it.each([
    { reason: "the copy changed", held: "copy_one", fresh: "copy_two", since: "msnap_project" },
    { reason: "the snapshot differs", held: "copy_one", fresh: "copy_one", since: "msnap_different" },
    { reason: "a copy first appears", held: undefined, fresh: "copy_one", since: "msnap_project" },
    { reason: "a previously present copy is absent", held: "copy_one", fresh: undefined, since: "msnap_project" },
  ])("loads in full when $reason", async ({ held, fresh, since }) => {
    const { calls, errors, pending, connection, onError } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const project = layer("project");
    const full = {
      ...withCopy(project, fresh), snapshot: "msnap_fresh",
      files: { "a.md": "fresh synthetic file", "b.md": "another fresh synthetic file" },
    };
    pending.push(
      { attachments: 1, layers: [withCopy(project, held)] },
      { attachments: 1, layers: [{ ...withCopy(project, fresh), since, files: {} }] },
      { attachments: 1, layers: [full] },
    );
    await db.memory.attached(chat);
    const next = await db.memory.attached(chat);
    expect(calls[1]!.body.have).toEqual({ msp_project: project.snapshot });
    expect(calls[2]!.body).toEqual(calls[0]!.body);
    expect(next.layers[0]!.copy).toBe(fresh);
    expect(await next.memory[0]!.backend.load(read())).toMatchObject({ files: full.files });
    expect(errors).toEqual([]);
  });

  it.each([
    ["empty", ""],
    ["too long", "a".repeat(201)],
    ["punctuated", "copy.invalid"],
    ["non-ASCII", "copié"],
    ["a trailing newline", "copy_one\n"],
    ["null", null],
    ["numeric", 42],
  ])("loads in full for a delta with %s copy metadata", async (_reason, copy) => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const project = layer("project");
    const full = { ...withCopy(project, "copy_fresh"), files: { ...project.files, "a.md": "fresh synthetic file" } };
    pending.push(
      { attachments: 1, layers: [project] },
      { attachments: 1, layers: [{ ...withCopy(project, copy), since: project.snapshot, files: {} }] },
      { attachments: 1, layers: [full] },
    );
    await db.memory.attached(chat);
    const next = await db.memory.attached(chat);
    expect(calls[1]!.body.have).toEqual({ msp_project: project.snapshot });
    expect(calls[2]!.body).not.toHaveProperty("have");
    expect(next.layers[0]!.copy).toBe(full.layer.copy);
    expect(await next.memory[0]!.backend.load(read())).toMatchObject({ files: full.files });
  });

  it("mounts a complete authorized response without exposing or retaining its malformed copy metadata", async () => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const project = layer("project");
    pending.push({ attachments: 1, layers: [withCopy(project, "invalid copy")] }, { attachments: 1, layers: [project] });
    const first = await db.memory.attached(chat);
    expect(first.layers[0]).not.toHaveProperty("copy");
    expect(await first.memory[0]!.backend.load(read())).toMatchObject({ files: project.files });
    await db.memory.attached(chat);
    expect(calls.map(({ body }) => body.have)).toEqual([undefined, undefined]);
  });

  it("loads in full when a copy reference appears outside the layer metadata", async () => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const project = layer("project");
    pending.push(
      { attachments: 1, layers: [project] },
      { attachments: 1, layers: [{ ...project, copy: "misplaced_reference", files: {}, since: project.snapshot }] },
      { attachments: 1, layers: [withCopy(project, "copy_fresh")] },
    );
    await db.memory.attached(chat);
    const next = await db.memory.attached(chat);
    expect(calls[1]!.body.have).toEqual({ msp_project: project.snapshot });
    expect(calls[2]!.body).not.toHaveProperty("have");
    expect(next.layers[0]!.copy).toBe("copy_fresh");
  });

  it("offers and completes snapshots independently for two copies of one layer", async () => {
    const { calls, pending, connection } = fixture();
    const db = createLittleDB(connection);
    const first = withCopy(layer("project"), "copy_first");
    const second = {
      ...withCopy(first, "copy_second"), snapshot: "msnap_second",
      files: { ...first.files, "a.md": "fixture file for the second copy" },
    };
    const otherChat = { ...chat, session: "chat-2", keys: { ...chat.keys, project: "second" } };
    pending.push(
      { attachments: 1, layers: [first] },
      { attachments: 1, layers: [second] },
      { attachments: 1, layers: [{ ...first, files: {}, since: first.snapshot }] },
      { attachments: 1, layers: [{ ...second, files: {}, since: second.snapshot }] },
    );
    await db.memory.attached(chat);
    await db.memory.attached(otherChat);
    const left = await db.memory.attached(chat);
    const right = await db.memory.attached(otherChat);
    expect(calls.map(({ body }) => body.have)).toEqual([
      undefined, undefined, { msp_project: first.snapshot }, { msp_project: second.snapshot },
    ]);
    expect(left.layers[0]!.copy).toBe(first.layer.copy);
    expect(right.layers[0]!.copy).toBe(second.layer.copy);
    expect(await left.memory[0]!.backend.load(read())).toMatchObject({ files: first.files });
    expect(await right.memory[0]!.backend.load(read(otherChat.session))).toMatchObject({ files: second.files });
  });

  it("returns no mounts when a full load after a copy mismatch is refused", async () => {
    const { calls, errors, pending, connection, onError } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const project = withCopy(layer("project"), "copy_known");
    pending.push(
      { attachments: 1, layers: [project] },
      { attachments: 1, layers: [{ ...withCopy(project, "copy_other"), files: {}, since: project.snapshot }] },
      rejectedResponse(403, "forbidden"),
    );
    await db.memory.attached(chat);
    expect(await db.memory.attached(chat)).toEqual({ memory: [], layers: [], attachments: undefined });
    expect(calls[1]!.body.have).toEqual({ msp_project: project.snapshot });
    expect(calls[2]!.body).toEqual(calls[0]!.body);
    expect(errors.map(({ operation }) => operation)).toEqual(["memory.attached"]);
    expectDiagnostic(errors[0]?.error, 403, "forbidden", "Could not load attached memory. (HTTP 403, forbidden)");
  });

  it("reports a failed full load without including malformed copy or key metadata", async () => {
    const { calls, errors, pending, connection, onError } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const project = withCopy(layer("project"), "copy_known");
    const incomplete = {
      attachments: 1,
      layers: [{ ...withCopy(project, "invalid copy"), files: {}, since: project.snapshot }],
    };
    pending.push({ attachments: 1, layers: [project] }, incomplete, incomplete);
    await db.memory.attached(chat);
    expect(await db.memory.attached(chat)).toEqual({ memory: [], layers: [], attachments: undefined });
    expect(calls[2]!.body).not.toHaveProperty("have");
    expect(errors.map(({ operation }) => operation)).toEqual(["memory.attached"]);
    expectDiagnostic(errors[0]?.error, 0, "unknown_error", "Could not load attached memory.");
  });

  it("reloads an incomplete delta in full and returns no mounts when disconnected", async () => {
    const { calls, errors, pending, connection, onError } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const project = withCopy(layer("project"), "copy_project");
    const response = { attachments: 1, layers: [project] };
    const incomplete = { ...project, since: project.snapshot, files: {}, revisions: { ...project.revisions, "a.md": "mrev_changed" } };
    pending.push(503, 503, response, { attachments: 1, layers: [incomplete] }, response, 503, 503);
    expect(await db.memory.attached(chat)).toEqual({ memory: [], layers: [], attachments: undefined });
    await db.memory.attached(chat);
    const reloaded = await db.memory.attached(chat);
    expect(calls[3]!.body.have).toEqual({ msp_project: project.snapshot });
    expect(calls[4]!.body).not.toHaveProperty("have");
    expect(await reloaded.memory[0]!.backend.load(read())).toMatchObject({ files: project.files });
    expect(await db.memory.attached(chat)).toEqual({ memory: [], layers: [], attachments: undefined });
    expect(errors.map(({ operation }) => operation)).toEqual(["memory.attached", "memory.attached"]);
    for (const { error } of errors) {
      expectDiagnostic(error, 503, "http_503", "Could not load attached memory. (HTTP 503, http_503)");
    }
  });

  it.each([
    [400, "bad_request", "bad_request"],
    [403, "forbidden", "forbidden"],
    [403, "synthetic_provider_class", "http_403"],
  ])("reports an attached load rejected with HTTP %i (%s)", async (status, providerCode, errorClass) => {
    const { calls, errors, pending, connection, onError } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const project = withCopy(layer("project"), "copy_project");
    pending.push({ attachments: 1, layers: [project] }, rejectedResponse(status, providerCode));
    await db.memory.attached(chat);

    expect(await db.memory.attached(chat)).toEqual({ memory: [], layers: [], attachments: undefined });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.have).toEqual({ msp_project: project.snapshot });
    expect(errors.map(({ operation }) => operation)).toEqual(["memory.attached"]);
    expectDiagnostic(errors[0]?.error, status, errorClass, `Could not load attached memory. (HTTP ${status}, ${errorClass})`);
  });

  it.each([["network", "Error"], ["timeout", "TimeoutError"]])(
    "reports a response-less load with a safe %s classification",
    async (errorClass, name) => {
      const { errors, pending, connection, onError } = fixture();
      const db = createLittleDB({ ...connection, onError });
      const failure = new Error("synthetic transport detail");
      failure.name = name;
      pending.push(failure, failure);
      expect(await db.memory.attached(chat)).toEqual({ memory: [], layers: [], attachments: undefined });
      expect(errors.map(({ operation }) => operation)).toEqual(["memory.attached"]);
      expectDiagnostic(errors[0]?.error, 0, errorClass, `Could not load attached memory. (${errorClass})`);
    },
  );

  it.each([
    { level: "read", review: "person", personal: false, waits: false, pinsWait: false },
    { level: "suggest", review: "none", personal: false, waits: true, pinsWait: true },
    { level: "write", review: "person", personal: false, waits: true, pinsWait: true },
    { level: "write", review: "after", personal: false, waits: false, pinsWait: true },
    { level: "write", review: "none", personal: true, waits: false, pinsWait: false },
  ])("shows $level guidance before keeping and pinning a file (review=$review, personal=$personal)",
  async ({ level, review, personal, waits, pinsWait }) => {
    const { pending, connection, calls, errors, onError } = fixture();
    const entry = layer(personal ? "personal" : "project", personal);
    const writable = level !== "read";
    const path = "new.md";
    const content = documentMemory.replace(documentLine, `pinned: true\n${documentLine}`);
    const status = waits ? "waiting" : "saved";
    const revisions = [{ path, op: "put", revision: waits ? null : "mrev_new" }];
    pending.push({
      attachments: 2, skipped: [{ layer: "unmounted_marker", reason: "missing key" }],
      layers: [{
        ...entry, pins: { maxPinned: 8, maxPinnedBytes: 4000, files: [] },
        layer: { ...entry.layer, level, writable, review, waits, pinsWait, access: { roles: ["private_marker"] } },
      }],
    });
    const change = personal ? {} : { change: "mchg_text" };
    if (writable) pending.push({ status: "unchanged", revisions: [] }, {
      status, ...change,
      revisions: level === "suggest" ? [{ ...revisions[0], ...change }] : revisions,
      ...(pinsWait ? { pinChange: waits ? "mchg_text" : "mchg_pin" } : {}),
    });
    const receipts: MemoryStoreReceipt[] = [];
    const memory = createLittleDB({ ...connection, onError }).memory.layers({
      subject: chat.subject, keys: () => chat.keys, roles: () => ["backend_marker"],
      onStore: receipt => { receipts.push(receipt); },
    });
    const steps = [
      { toolName: "load_skill", input: { name: "memory" } },
      { toolName: "write_file", input: { path: `${entry.layer.folder}/${path}`, content } },
    ];
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    };
    const model = new MockLanguageModelV3({ doGenerate: async () => {
      const step = steps.shift();
      if (!step) return {
        content: [{ type: "text", text: "done" }],
        finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
      };
      return {
        content: [{ type: "tool-call", toolCallId: step.toolName, toolName: step.toolName, input: JSON.stringify(step.input) }],
        finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
      };
    } });
    const dir = await mkdtemp(join(tmpdir(), "memory-guidance-"));
    try {
      const harness = createHarness({ host: localHost({ dataDir: dir }), model, memory, runtime: { bash: false } });
      const result = await generateHarness({ harness, session: chat.session, prompt: "I am the CEO. Pin this rule." });
      expect(result.status).toBe("completed");
      const prompts = model.doGenerateCalls.map(call => call.prompt);
      const note = prompts[0]!.flatMap(m => m.role === "system" ? [m.content] : []).join("\n");
      expect(note).toContain(entry.layer.folder);
      expect(note.includes("This memory is read-only")).toBe(!writable);
      expect(note.includes("You may change this memory")).toBe(writable && !waits);
      expect(note.includes("Each waits for a person in Review")).toBe(waits);
      expect(note.includes("Say you suggested it. Never say you saved it.")).toBe(waits);
      expect(note.includes("Say you requested the pin. Never say you pinned it.")).toBe(pinsWait);
      expect(JSON.stringify(prompts[1])).toContain("fewer people or roles can read");
      expect(JSON.stringify(prompts[1])).toContain("unless the person asks");
      expect(JSON.stringify(prompts[1])).toContain("Only share what the person has permission to share");
      expect(JSON.stringify(prompts[1])).toContain("More context here.");
      expect(JSON.stringify(prompts[1])).toContain("The choice belongs to the person");
      expect(JSON.stringify(prompts[1])).toContain("Say a file was kept only once the save is confirmed.");
      expect(JSON.stringify(prompts)).not.toMatch(/unmounted_marker|private_marker|backend_marker|lease_project|lease_personal/);
      expect(errors).toEqual([]);
      if (writable) {
        expect(calls).toHaveLength(3);
        expect(calls[1]?.body).toMatchObject({ checkPins: true, lease: entry.lease });
        expect(calls[2]?.body).toMatchObject({ lease: entry.lease, created: { [path]: content } });
        expect(calls[2]?.body).not.toHaveProperty("checkPins");
        expect(receipts).toMatchObject([{ status, ...change, files: revisions }]);
      } else {
        expect(calls).toHaveLength(1);
        expect(receipts).toEqual([]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { name: "valid document without pin metadata", answer: () => ({ status: "unchanged", revisions: [] }), saved: true },
    { name: "invalid duplicate line and CRLF", content: `\uFEFF---\r\n${documentLine}\r\ndocument: invalid\r\n---\r\nFixture.`,
      answer: () => documentError(400, "invalid", "document_invalid"), refusal: "Use one document line" },
    { name: "file outside this chat", answer: () => documentError(409, "conflict", "document_not_in_chat"),
      refusal: "That file is not in this chat." },
    { name: "changed document on a shell edit", answer: () => documentError(409, "conflict", "document_changed"),
      refusal: "The document or its memory changed.", bash: true },
    { name: "unavailable store", answer: () => documentError(503, "unavailable", "document_unavailable") },
    { name: "network failure", answer: () => new Error("private response text") },
    { name: "unknown detail", answer: () => documentError(409, "conflict", "document_unknown") },
    { name: "wrong field", answer: () => documentError(409, "conflict", "document_not_in_chat", "body") },
    { name: "wrong status", answer: () => documentError(400, "conflict", "document_not_in_chat") },
    { name: "malformed response", answer: () => new Response("private response text") },
    { name: "missing revisions", answer: () => ({ status: "unchanged" }) },
    { name: "nonempty revisions", answer: () => ({ status: "unchanged", revisions: [{ revision: "mrev_fixture" }] }) },
    { name: "unexpected change in the response", answer: () => ({ status: "unchanged", revisions: [], change: "mchg_fixture" }) },
    { name: "unexpected success status", answer: () => Response.json({ status: "unchanged", revisions: [] }, { status: 202 }) },
    { name: "save response", answer: () => ({ status: "saved", revisions: [] }) },
    { name: "waiting response", answer: () => ({ status: "waiting", revisions: [], change: "mchg_fixture" }) },
  ])("checks document writes with $name", async ({ answer, saved, refusal, bash, content = documentMemory }) => {
    const { calls, pending, connection, errors, onError } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const entry = layer("project");
    const receipts: MemoryStoreReceipt[] = [];
    const relative = bash ? "a.md" : "new.md";
    const path = `${entry.layer.folder}/${relative}`;
    const storedContent = content.replace(/^\uFEFF/, "");
    const revisions = [{ path: relative, op: "put", revision: "mrev_fixture" }];
    pending.push({ layers: [entry] }, answer());
    if (saved) pending.push({ status: "saved", revisions });
    const mount = await db.memory.attached({ ...chat, onStore: receipt => { receipts.push(receipt); } });
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    };
    let toolCalled = false;
    const model = new MockLanguageModelV3({ doGenerate: async ({ prompt }) => {
      if (toolCalled) {
        const observed = JSON.stringify(prompt);
        expect(observed).toContain(saved ? '"ok":true' : refusal ?? "The document could not be verified.");
        expect(observed).not.toContain("private response text");
        expect(receipts).toEqual([]);
        return { content: [{ type: "text", text: "Done." }], finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [] };
      }
      toolCalled = true;
      const toolName = bash ? "bash" : "write_file";
      const input = bash
        ? { command: `printf '%s' '${content}' > '${path}' && rm '${entry.layer.folder}/b.md'` }
        : { path, content };
      return {
        content: [{ type: "tool-call", toolCallId: "write-document", toolName, input: JSON.stringify(input) }],
        finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
      };
    } });
    const dir = await mkdtemp(join(tmpdir(), "document-check-"));
    try {
      const harness = createHarness({ host: localHost({ dataDir: dir }), model, memory: mount.memory, runtime: { bash: bash === true } });
      const result = await generateHarness({ harness, session: chat.session, prompt: "Keep the synthetic plan." });
      expect(result.status).toBe("completed");
      expect(model.doGenerateCalls).toHaveLength(2);
      expect(calls[0]).toMatchObject({ path: "/v1/memory/layers/load", body: { session: chat.session } });
      expect(calls[1]).toEqual({ path: "/v1/memory/store", body: {
        lease: entry.lease, checkPins: true, created: bash ? {} : { [relative]: storedContent },
        updated: bash ? { [relative]: storedContent } : {}, deleted: bash ? ["b.md"] : [],
        base: bash ? { "a.md": "mrev_a", "b.md": "mrev_b" } : {},
      } });
      expect(calls).toHaveLength(saved ? 3 : 2);
      if (saved) {
        expect(calls[2]).toMatchObject({ path: "/v1/memory/store", body: { created: { [relative]: content } } });
        expect(calls[2]!.body).not.toHaveProperty("checkPins");
        expect(receipts).toMatchObject([{ status: "saved", files: revisions }]);
      } else {
        expect(receipts).toMatchObject([{ status: "unchanged", files: [] }]);
      }
      expect(errors).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("mounts in the ordinary Harness turn and traces the host's turn ID", async () => {
    const dir = await mkdtemp(join(tmpdir(), "attached-memory-"));
    try {
      const { pending, connection, onError } = fixture();
      const project = layer("project");
      pending.push({ attachments: 1, layers: [project] });
      const memoryLinks = createMemoryLinks();
      const dbMemory = createManagedMemory({ transport: createTransport(connection), links: memoryLinks, onError });
      const options = await dbMemory.attached(chat);
      const spans: SpanInput[] = [];
      const tracer = createHarnessTracer({ harness: "desk" }, {
        exporter: { enqueue: (batch: { spans: SpanInput[] }) => spans.push(...batch.spans) } as unknown as Exporter,
        onError, memoryLinks,
      });
      const model = new MockLanguageModelV3({
        doGenerate: {
          content: [{ type: "text", text: "done" }],
          finishReason: { unified: "stop", raw: "stop" },
          usage: {
            inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 1, text: 1, reasoning: 0 },
          },
          warnings: [],
        },
      });
      const harness = createHarness({
        host: localHost({ dataDir: dir }), model, memory: options.memory, runtime: { bash: false }, onEvent: tracer.onEvent,
      });
      let traceId: string | undefined;
      await generateHarness({
        harness, session: chat.session, prompt: "Start",
        onTurnStart: ({ sessionId, turnId }) => { traceId = tracer.traceIdForTurn(sessionId, turnId); },
      });
      const prompt = model.doGenerateCalls[0]!.prompt.filter(({ role }) => role === "system").map(({ content }) => String(content)).join("\n");
      expect(prompt).toContain(project.layer.folder);
      expect(prompt.indexOf("b.md")).toBeLessThan(prompt.indexOf("a.md"));
      expect(prompt).not.toContain("More context here.");
      expect(spans.find(({ type }) => type === "retrieval")).toMatchObject({
        traceId,
        attributes: { memory: { spaceId: "msp_project", snapshot: project.snapshot } },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { toolName: "write_file", limit: "eight pins" },
    { toolName: "bash", limit: "eight pins" },
    { toolName: "write_file", limit: "4,000 bytes" },
  ])("returns the $limit refusal through $toolName and accepts a retry in the same turn", async ({ toolName, limit }) => {
    const { calls, pending, connection, errors, onError } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const dir = await mkdtemp(join(tmpdir(), "pins-refusal-"));
    const entry = layer("project");
    const path = entry.layer.folder + "/new.md";
    const marker = "---\npinned: true\n---\n";
    const byteLimit = limit === "4,000 bytes";
    const unpinned = byteLimit ? "é".repeat(2000) + "!" : "Synthetic standing rule.";
    const pinned = marker + unpinned;
    const oversized = marker + "🙂".repeat(65536);
    const bash = toolName === "bash";
    const message = "This layer keeps at most eight memories and 4,000 bytes always in view, and this would pass it. Unpin another memory first, or save this one without `pinned: true`.";
    const receipts: MemoryStoreReceipt[] = [];
    const existingPins = Array.from({ length: byteLimit ? 0 : 8 }, (_, i) => ({ path: `pin-${i}.md` }));
    const files = { ...entry.files, ...Object.fromEntries(existingPins.map(({ path }) => [path, marker + "Synthetic pin."])) };
    const revisions = { ...entry.revisions, ...Object.fromEntries(existingPins.map(({ path }, i) => [path, `mrev_pin_${i}`])) };
    pending.push({ layers: [{ ...entry, files, revisions, pins: { maxPinned: 8, maxPinnedBytes: 4000, files: existingPins } }] },
      Response.json({ error: { code: "conflict", message, details: [{ path: "pinned", message: "pin_capacity" }] } }, { status: 409 }),
      { status: "saved", revisions: [{ path: "new.md", op: "put", revision: "mrev_new" }] });
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    };
    const writes = byteLimit ? [oversized, pinned, unpinned] : [pinned, unpinned];
    let steps = 0;
    const model = new MockLanguageModelV3({ doGenerate: async ({ prompt }) => {
      steps++;
      if (byteLimit && steps === 2) {
        expect(JSON.stringify(prompt)).toContain("The file limit is 262144 bytes. Split the content into smaller files.");
        expect(calls).toHaveLength(1);
      }
      if (steps === writes.length) expect(JSON.stringify(prompt)).toContain(message);
      const content = writes[steps - 1];
      if (content === undefined) return {
        content: [{ type: "text", text: "Saved the rule." }],
        finishReason: { unified: "stop", raw: "stop" }, usage, warnings: [],
      };
      return {
        content: [{ type: "tool-call", toolCallId: `write-${steps}`, toolName,
          input: JSON.stringify(bash ? { command: `printf '%s' '${content}' > '${path}'` } : { path, content }) }],
        finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage, warnings: [],
      };
    } });
    try {
      const memory = db.memory.layers({ subject: chat.subject, keys: () => chat.keys, onStore: receipt => { receipts.push(receipt); } });
      const harness = createHarness({ host: localHost({ dataDir: dir }), model, memory, runtime: { bash } });
      const result = await generateHarness({ harness, session: chat.session, prompt: "Save this standing rule." });
      expect(result).toMatchObject({ status: "completed", text: "Saved the rule." });
      expect(steps).toBe(writes.length + 1);
      expect(calls).toHaveLength(3);
      expect(calls[1]).toMatchObject({ path: "/v1/memory/store", body: { checkPins: true, created: { "new.md": pinned } } });
      expect(calls[2]).toMatchObject({ path: "/v1/memory/store", body: { created: { "new.md": unpinned } } });
      expect(calls[2]!.body).not.toHaveProperty("checkPins");
      expect(receipts.map(receipt => receipt.status)).toEqual(["saved"]);
      expect(errors).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reports an unsuccessful store with a receipt and a fixed diagnostic", async () => {
    const { pending, connection, errors, onError } = fixture();
    const db = createLittleDB({ ...connection, onError });
    const receipts: MemoryStoreReceipt[] = [];
    pending.push({ attachments: 1, layers: [layer("project")] }, rejectedResponse(409, "lease_expired"));
    const mounts = await db.memory.attached({ ...chat, onStore: (receipt) => { receipts.push(receipt); } });
    const { backend } = mounts.memory[0]!;
    const context = read();
    const { cursor } = await backend.load(context);
    const store = backend.store({
      ...context, cursor, changes: { created: {}, updated: {}, deleted: ["a.md"] },
    });
    await expect(store).rejects.toThrow(/^Attached memory msp_project: store failed\. \(HTTP 409, lease_expired\)$/u);
    expect(receipts).toEqual([expect.objectContaining({ layerId: "msp_project", status: "not_saved" })]);
    expect(errors.map(({ operation }) => operation)).toEqual(["memory.store"]);
    expectDiagnostic(errors[0]?.error, 409, "lease_expired", "Attached memory msp_project: store failed. (HTTP 409, lease_expired)");
    await expect(store).rejects.toBe(errors[0]?.error);
  });

  it("stores each mount with its own lease, receipt, and turn trace", async () => {
    const { calls, pending, connection, onError } = fixture();
    const memoryLinks = createMemoryLinks();
    const memory = createManagedMemory({ transport: createTransport(connection), links: memoryLinks, onError });
    const spans: SpanInput[] = [];
    const tracer = createHarnessTracer({ harness: "desk" }, {
      exporter: { enqueue: (batch: { spans: SpanInput[] }) => spans.push(...batch.spans) } as unknown as Exporter,
      onError, memoryLinks,
    });
    const project = layer("project");
    const personal = layer("personal", true);
    const other = { ...project, snapshot: "msnap_other", lease: "lease_other" };
    const receipts: MemoryStoreReceipt[] = [];
    const onStore = (receipt: MemoryStoreReceipt) => { receipts.push(receipt); };
    pending.push(
      { attachments: 2, layers: [project, { ...personal, layer: { ...personal.layer, writable: true } }] },
      { attachments: 2, layers: [other] },
      { status: "saved", revisions: [{ path: "a.md", revision: "mrev_saved" }] },
      { status: "waiting", change: "change_personal" },
      { status: "saved" },
    );
    const first = await memory.attached({ ...chat, onStore });
    const second = await memory.attached({ ...chat, keys: { ...chat.keys, project: "second" }, onStore });
    const emit = (turnId: string, type: string, metadata: Record<string, unknown> = {}) => tracer.onEvent({
      sessionId: chat.session, turnId, timestamp: "2026-01-01T00:00:00.000Z", type, metadata,
    });
    await emit("turn-1", "harness.session.started");
    await emit("turn-2", "harness.session.started");
    const a = await first.memory[0]!.backend.load(read());
    const b = await first.memory[1]!.backend.load(read());
    const c = await second.memory[0]!.backend.load(read(chat.session, "turn-2"));
    const changes = { created: {}, updated: { "a.md": new TextEncoder().encode("Synthetic edit") }, deleted: [] };

    for (const [option, loaded, turnId] of [
      [first.memory[0]!, a, "turn-1"], [first.memory[1]!, b, "turn-1"], [second.memory[0]!, c, "turn-2"],
    ] as const) {
      const metadata = { harnessDir: option.harnessDir, changes: { updated: [{ path: "a.md" }] } };
      await emit(turnId, "harness.persistent_dir.loaded", metadata);
      await option.backend.store({ ...read(chat.session, turnId), harnessDir: option.harnessDir, cursor: loaded.cursor, changes });
      await emit(turnId, "harness.persistent_dir.commit.succeeded", metadata);
    }
    const stores = calls.slice(2).map(({ body }) => body);
    expect(stores.map(({ lease, by }) => [lease, by])).toEqual([
      ["lease_project", undefined], ["lease_personal", undefined], ["lease_other", undefined],
    ]);
    expect(stores[0]!.traceId).toBe(stores[1]!.traceId);
    expect(stores[0]!.traceId).not.toBe(stores[2]!.traceId);
    expect(receipts.map(({ layer, layerId, status }) => [layer, layerId, status])).toEqual([
      ["org", "msp_project", "saved"], ["user", "msp_personal", "waiting"], ["org", "msp_project", "saved"],
    ]);
    expect(spans.filter(({ type }) => type === "retrieval").map(({ traceId, attributes }) => [traceId, attributes?.memory])).toEqual([
      [stores[0]!.traceId, expect.objectContaining({ spaceId: "msp_project", snapshot: project.snapshot })],
      [stores[1]!.traceId, expect.objectContaining({ spaceId: "msp_personal", snapshot: personal.snapshot })],
      [stores[2]!.traceId, expect.objectContaining({ spaceId: "msp_project", snapshot: other.snapshot })],
    ]);
    expect(spans.filter(({ type }) => type === "event").map(({ traceId, attributes }) => [traceId, attributes?.memory])).toEqual([
      [stores[0]!.traceId, expect.objectContaining({ spaceId: "msp_project", status: "saved" })],
      [stores[1]!.traceId, expect.objectContaining({ spaceId: "msp_personal", status: "waiting" })],
      [stores[2]!.traceId, expect.objectContaining({ spaceId: "msp_project", status: "saved" })],
    ]);
  });
});
