import { describe, expect, it } from "vitest";
import { createLittleDB, littleDBFromEnv } from "./index.js";

type Call = { method: string; path: string; query: Record<string, string>; headers: Record<string, string>; body: unknown };

const file = (fields: Record<string, unknown> = {}) => ({
  id: "mfile_1", path: "handover.md", summary: "Check the coolant", content: "Check the coolant before nine.",
  updatedAt: "2026-12-24T03:00:00.000Z", origin: { kind: "agent", by: { id: "u:mei", label: "Mei" }, actorName: null, note: null }, ...fields,
});
const layer = (fields: Record<string, unknown> = {}) => ({ id: "msp_team", name: "Team", personal: false, keys: ["team"], state: "live", slug: "team", ...fields });

function fixture(answers: Record<string, unknown>) {
  const calls: Call[] = [];
  const db = createLittleDB({
    url: "https://littledb.example.test", apiKey: "ldb_fixture", onError: () => undefined,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname.replace("/v1/memory/", "");
      calls.push({
        method: init!.method!, path, query: Object.fromEntries(url.searchParams),
        headers: Object.fromEntries(new Headers(init!.headers)), body: init!.body ? JSON.parse(String(init!.body)) : undefined,
      });
      const answer = answers[path];
      return answer === undefined ? Response.json({ error: { code: "not_found", message: "Memory file not found." } }, { status: 404 }) : Response.json(answer);
    },
  });
  return { db, calls };
}

describe("db.memory.manage", () => {
  it("lists published layers and the copies that have notes", async () => {
    const { db, calls } = fixture({
      layers: { layers: [layer(), layer({ id: "msp_draft", state: "draft" })] },
      "layers/msp_team": { layer: layer() },
      "spaces/msp_team": { copies: [
        { user: null, groups: { team: "sales" }, files: 2, lastWriteAt: "2026-12-24T03:00:00.000Z" },
        { user: null, groups: { team: "ops", org: "acme" }, files: 1, lastWriteAt: null },
        { user: null, groups: { team: "empty" }, files: 0, lastWriteAt: null },
      ] },
      "layers/msp_own": { layer: layer({ id: "msp_own", name: "Personal", personal: true, keys: ["person"] }) },
      "spaces/msp_own": { copies: [
        { user: "u:mei", groups: { agent: "agt_1", scope: "production" }, files: 1, lastWriteAt: null },
        { user: "mei", groups: {}, files: 1, lastWriteAt: null },
      ] },
    });
    const memory = db.memory.manage({ by: { id: "mei", name: "陳美" } });
    const team = { id: "msp_team", name: "Team", personal: false, keys: ["team"], across: [] };
    expect(await memory.layers()).toEqual([team]);
    expect(await memory.layer("msp_team")).toEqual({ ...team, copies: [
      { groups: { team: "sales" }, notes: 2, updatedAt: "2026-12-24T03:00:00.000Z" },
      { groups: { team: "ops", org: "acme" }, notes: 1, updatedAt: null },
    ] });
    expect((await memory.layer("msp_own")).copies).toEqual([
      { groups: {}, user: "mei", notes: 1, updatedAt: null }, { groups: {}, user: "mei", notes: 1, updatedAt: null },
    ]);
    // Header values stay ASCII whatever the name's script is.
    expect(calls[0]!.headers).toMatchObject({ "x-littledb-by": "mei", "x-littledb-by-name": encodeURIComponent("陳美"), authorization: "Bearer ldb_fixture" });
  });

  it("reads one copy's notes with who changed them and why", async () => {
    const { db, calls } = fixture({ "spaces/msp_team/files": { groups: { org: "acme", team: "sales" }, files: [
      file(),
      file({ id: "mfile_2", origin: { kind: "person", by: null, actorName: "Sam", note: "Fixed the time" } }),
      file({ id: "mfile_3", origin: { kind: "scan", by: null, actorName: null, note: null } }),
      file({ id: "mfile_4", origin: null }),
      file({ id: "mfile_5", origin: { kind: "agent", by: null, traceId: "lh_turn_1" } }),
    ] } });
    const notes = await db.memory.manage({ environment: "dev" }).notes("msp_team", { groups: { team: "sales", org: "acme" } });
    expect(notes[0]).toEqual({
      id: "mfile_1", path: "handover.md", summary: "Check the coolant", content: "Check the coolant before nine.",
      updatedAt: "2026-12-24T03:00:00.000Z", changedBy: { kind: "agent", id: "mei", name: "Mei" },
    });
    expect(notes[1]).toMatchObject({ changedBy: { kind: "person", name: "Sam" }, why: "Fixed the time" });
    expect(notes.slice(2, 4).map(({ changedBy }) => changedBy)).toEqual([{ kind: "littledb" }, { kind: "littledb" }]);
    expect(notes[4]).toMatchObject({ changedBy: { kind: "agent" }, traceId: "lh_turn_1" });
    expect(calls).toMatchObject([{ method: "GET", query: { groups: '{"team":"sales","org":"acme"}', env: "dev" } }]);
    expect(calls[0]!.headers).not.toHaveProperty("x-littledb-by");
    expect(() => db.memory.manage({ environment: "" })).toThrow(TypeError);
  });

  it("reads one person's own notes, from one hosted agent when asked", async () => {
    const own = { id: "msp_own", name: "Personal" };
    const answers = { "people/notes": { layers: [
      { layer: own, agent: { id: "agt_1", slug: "assistant" }, groups: {}, notes: [file()] },
      { layer: own, agent: null, groups: {}, notes: [] },
    ] } };
    const { db, calls } = fixture(answers);
    const memory = db.memory.manage();
    expect((await memory.personNotes({ user: "mei" })).map(({ agent }) => agent)).toEqual(["assistant", null]);
    expect(await memory.personNotes({ user: "mei", agent: "assistant" })).toMatchObject([{ layer: own, agent: "assistant", notes: [{ id: "mfile_1" }] }]);
    expect(calls[0]!.query).toEqual({ user: "mei", groups: "{}" });
    answers["people/notes"].layers[0]!.agent = { id: "agt_1", slug: null as unknown as string };
    expect((await memory.personNotes({ user: "mei" }))[0]!.agent).toBe("agt_1");
    // An unnamed agent is never passed off as "no notes".
    await expect(memory.personNotes({ user: "mei", agent: "assistant" })).rejects.toMatchObject({ status: 503, retryable: true });
  });

  it("saves and removes a note", async () => {
    const { db, calls } = fixture({ "spaces/msp_team/files": { revision: "mrev_1" }, "files/mfile_1": { ok: true } });
    const memory = db.memory.manage({ by: { id: "mei" } });
    await memory.saveNote({ layer: "msp_team", groups: { team: "sales" }, path: "handover.md", content: "Check it at ten." });
    await memory.removeNote("mfile_1", { user: "mei" });
    await memory.removeNote("mfile_1");
    expect(calls).toMatchObject([
      { method: "PUT", body: { groups: { team: "sales" }, path: "handover.md", content: "Check it at ten." } },
      { method: "DELETE", path: "files/mfile_1", query: { user: "mei" } },
      { method: "DELETE", path: "files/mfile_1", query: {} },
    ]);
    await expect(memory.removeNote("mfile_other", { user: "mei" })).rejects.toMatchObject({ status: 404 });
  });

  it("answers with nothing while LittleDB isn't connected", async () => {
    const memory = littleDBFromEnv({ onError: () => undefined }, {}).memory.manage();
    expect(await memory.layers()).toEqual([]);
    expect(await memory.notes("msp_team")).toEqual([]);
    expect(await memory.personNotes({ user: "mei" })).toEqual([]);
  });
});
