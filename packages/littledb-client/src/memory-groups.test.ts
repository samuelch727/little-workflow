import { describe, expect, it, vi } from "vitest";
import { createLittleDB, type MemoryGroups } from "./index.js";
import { attachedCachePartition } from "./memory-groups.js";
import { testLittleDB } from "./testing.js";
import { sha256Hex } from "./util.js";

const user = "u:同名%";
const team = "sales";
const first = { team, customer: "台北:%3A&x=1" } satisfies MemoryGroups;
const second = { team, customer: "台北::&x=1" };
const note = { id: "mfile_1", path: "memo.md", summary: null, content: "first", updatedAt: "today", origin: null };
const origin = "https://memory.invalid";
const client = (fetch: typeof globalThis.fetch) => createLittleDB({ url: origin, apiKey: "ldb_fixture", fetch, onError: () => undefined });
const request = (query = "") => new Request("https://app.invalid/memory" + query, { method: query ? "DELETE" : "GET" });

describe("memory group boundaries", () => {
  it("opens the old org-only folder only for that exact selection, with no migration", () => {
    const scope = "synthetic";
    const org = "only:%25銀行";
    // The old partition was sha256([scope, sorted tuples including implicit org]).
    const old = (value: string) => sha256Hex(JSON.stringify([scope, [["org", value]]]));
    const folders = new Map([[old(org), { "memo.md": "legacy" }], [old("default"), { "memo.md": "ambiguous" }]]);
    const open = (groups: MemoryGroups) => folders.get(attachedCachePartition(scope, groups));
    expect(open({ org })).toEqual({ "memo.md": "legacy" });
    for (const groups of [{}, { org: "default" }, { org: "other" }, { customer: org }, { org, team }]) {
      expect(open(groups)).toBeUndefined();
    }
    expect([...folders.keys()]).toEqual([old(org), old("default")]);
  });

  it("never lists, opens or forgets another customer's copy of the same user and team", async () => {
    const { db, memory, requests } = testLittleDB();
    memory.defineKey("team");
    memory.defineLayer({ slug: "mine", keys: ["person", "team"] });
    memory.attach("desk", "mine");
    const keys = { ...first, person: user };
    const other = { ...second, person: user };
    memory.put("mine", "memo.md", "first", keys);
    memory.put("mine", "extra.md", "extra", keys);
    memory.put("mine", "memo.md", "second", other);
    const attached = await db.memory.attached({ subject: "desk", session: "chat", keys });
    const loaded = await attached.memory[0]!.backend.load({ session: { id: "chat" }, turnId: "turn" });
    expect(loaded.files).toEqual({ "memo.md": "first", "extra.md": "extra" });
    const handler = db.memory.handler({ authorize: () => ({ user, groups: first }) });
    const listed = await (await handler(request())).json();
    expect(listed.spaces[0].files.map((f: { content: string }) => f.content)).toEqual(["first", "extra"]);
    expect((await handler(request("?space=mine&path=memo.md"))).status).toBe(200);
    expect(memory.files("mine", keys)).toEqual({ "extra.md": "extra" });
    expect(await db.memory.forgetUser({ user, groups: { customer: first.customer, team } })).toEqual({ files: 1 });
    expect(memory.files("mine", keys)).toEqual({});
    expect(memory.files("mine", other)).toEqual({ "memo.md": "second" });
    expect(requests.filter(r => r.path.startsWith("/v1/memory/person")).map(r => {
      const params = new URL(r.path, origin).searchParams;
      expect(params.get("user")).toBe(user);
      return JSON.parse(params.get("groups")!);
    })).toEqual([first, first, first]);
  });

  it("encodes once, includes all layer values, and verifies both notes answers", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ groups: first, files: [note] }))
      .mockResolvedValueOnce(Response.json({ layers: [{ layer: { id: "one", name: "Personal" }, groups: first, agent: null, notes: [note] }] }))
      .mockResolvedValueOnce(Response.json({ revision: "mrev_1" }));
    const memory = client(fetch).memory.manage();
    expect(await memory.notes("one", { groups: first })).toMatchObject([{ content: "first" }]);
    expect(await memory.personNotes({ user, groups: first })).toMatchObject([{ groups: first, notes: [{ content: "first" }] }]);
    await memory.saveNote({ layer: "one", groups: first, path: "memo.md", content: "update" });
    const encoded = "%7B%22team%22%3A%22sales%22%2C%22customer%22%3A%22%E5%8F%B0%E5%8C%97%3A%253A%26x%3D1%22%7D";
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      origin + "/v1/memory/spaces/one/files?groups=" + encoded,
      origin + "/v1/memory/people/notes?user=u%3A%E5%90%8C%E5%90%8D%25&groups=" + encoded,
      origin + "/v1/memory/spaces/one/files",
    ]);
    expect(JSON.parse(String(fetch.mock.calls[2]![1]?.body))).toEqual({ groups: first, path: "memo.md", content: "update" });
  });

  it("takes the copy of a layer that needs fewer groups than the chat has, or has a group of its own", async () => {
    for (const groups of [{}, { customer: first.customer }, { ...first, region: "eu" }]) {
      const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ groups, files: [note] }))
        .mockResolvedValueOnce(Response.json({ layers: [{ groups, layer: { id: "one", name: "Mine" }, agent: null, notes: [note] }] }));
      const memory = client(fetch).memory.manage();
      expect(await memory.notes("one", { groups: first })).toHaveLength(1);
      expect(await memory.personNotes({ user, groups: first })).toMatchObject([{ groups }]);
    }
  });

  it("says that a person's memory is kept apart when the app forgets the groups", async () => {
    const message = "This person's memory is kept apart by groups. Say which with groups: customer=acme.";
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ error: { code: "bad_request", message } }, { status: 400 }));
    const db = client(fetch);
    await expect(db.memory.forgetUser({ user })).rejects.toThrow(message);
    const response = await db.memory.handler({ authorize: () => ({ user }) })(new Request("https://app.example.test/memory?all=true", { method: "DELETE" }));
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain("customer");
  });

  it.each([undefined, { team: "other" }, second, { ...first, customer: 7 }, [], null])(
    "does not release notes or retry when the copy is missing or another one (%j)", async groups => {
      const fetch = vi.fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json({ groups, files: [note] }))
        .mockResolvedValueOnce(Response.json({ layers: [{ groups, layer: { id: "one", name: "Mine" }, agent: null, notes: [note] }] }))
        .mockResolvedValueOnce(Response.json({ user, spaces: [{ space: { slug: "mine" }, copy: { user, groups }, files: [note] }] }));
      const db = client(fetch);
      const memory = db.memory.manage();
      await expect(memory.notes("one", { groups: first })).rejects.toMatchObject({ code: "unexpected_response" });
      await expect(memory.personNotes({ user, groups: first })).rejects.toMatchObject({ code: "unexpected_response" });
      const response = await db.memory.handler({ authorize: () => ({ user, groups: first }) })(request());
      expect(response.status).toBe(502);
      expect(await response.text()).not.toContain(note.content);
      expect(fetch).toHaveBeenCalledTimes(3);
    });

  it("rejects malformed or legacy selectors and ambiguous deletes before transport", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const db = client(fetch);
    const memory = db.memory.manage();
    for (const invalid of [
      { scope: "production" }, { person: user }, { org: "old" }, { keys: first }, { keyValues: first, groups: first }, { groups: null }, { groups: [] },
      { groups: { person: user } }, { groups: { agent: "a" } }, { groups: { org: "default" } },
      { groups: { team: "" } }, { groups: { team: undefined } }, { groups: { customer: 1 } },
      { groups: JSON.parse('{"__proto__":"leak"}') }, { groups: Object.create(first) },
      { groups: Object.defineProperty({}, "customer", { value: "hidden" }) },
    ]) {
      const bad = invalid as { groups: MemoryGroups };
      await expect(memory.notes("one", bad)).rejects.toThrow(TypeError);
      await expect(memory.saveNote({ layer: "one", path: "memo.md", content: "x", ...bad })).rejects.toThrow(TypeError);
      await expect(memory.personNotes({ user, ...bad })).rejects.toThrow(TypeError);
      await expect(db.memory.forgetUser({ user, ...bad })).rejects.toThrow(TypeError);
      const handler = db.memory.handler({ authorize: () => ({ user, ...bad }) });
      expect((await handler(request("?all=true"))).status).toBe(502);
    }
    const managed = { agent: "desk", user, groups: first };
    await expect(db.memory.forgetUser(managed)).rejects.toThrow(TypeError);
    await expect(memory.notes("one", managed)).rejects.toThrow(TypeError);
    const handler = db.memory.handler({ authorize: () => ({ user, groups: first }) });
    for (const q of ["org=old", "keys=old", "agent=desk", "scope=production", "groups={}", "path=one", "space=mine&path=one", "all=true"]) {
      expect((await handler(request("?all=true&" + q))).status).toBe(400);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not print a group value reflected as a missing name", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      error: { code: "bad_request", message: `Missing groups: ${team}.` },
    }, { status: 400 }));
    await expect(client(fetch).memory.manage().notes("one", { groups: first })).rejects.toThrow(/^LittleDB memory request failed \(HTTP 400\)\.$/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not leak a query or a refused note into errors or retry with a broader scope", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      error: { code: "bad_request", message: "Missing groups: customer=sensitive", details: { content: "secret" } },
    }, { status: 400 }));
    const error = await client(fetch).memory.manage().notes("one", { groups: first }).catch(e => e);
    expect(error).toMatchObject({ status: 400, code: "bad_request" });
    expect(error.message).not.toMatch(/sensitive|secret|%25|groups=/);
    expect(error.details).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
