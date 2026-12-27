import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "./main.js";

const fetch = vi.fn<typeof globalThis.fetch>();
const login = ["--key", "ldbak_test"];
const temporary: string[] = [];

beforeEach(() => {
  vi.stubGlobal("fetch", fetch); vi.stubEnv("LITTLEDB_AGENTS_URL", "http://users.local");
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  fetch.mockReset();
});
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  await Promise.all(temporary.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

const output = () => vi.mocked(process.stdout.write).mock.calls.map(([value]) => String(value)).join("");
const user = { scope: "production", user: "anon:test-user", firstSeen: "2026-10-01T00:00:00.000Z", lastSeen: "2026-10-29T00:00:00.000Z", turns: 3 };
const exported = { agent: "patient", scope: "production", user: "u:student/a", exportedAt: "2026-10-29T00:00:00.000Z", chats: [], files: [] };
const deleted = { complete: true, deleted: { host: true, machine: false, snapshot: false, traces: null, memory: null } };

describe("end-user CLI commands", () => {
  it("lists every page in production by default", async () => {
    fetch.mockResolvedValueOnce(Response.json({ users: [user], cursor: "cursor_1" }));
    fetch.mockResolvedValueOnce(Response.json({ users: [{ ...user, user: "anon:second-user" }], cursor: null }));
    await main(["users", "list", "patient", ...login]);
    expect(fetch).toHaveBeenNthCalledWith(1, "http://users.local/v1/agents/patient/users?scope=production", expect.objectContaining({ method: "GET" }));
    expect(fetch).toHaveBeenNthCalledWith(2, "http://users.local/v1/agents/patient/users?scope=production&cursor=cursor_1", expect.objectContaining({ method: "GET" }));
    expect(output()).toContain("anon:test-user");
    expect(output()).toContain("anon:second-user");
    expect(output()).toContain("3 turns");
  });

  it("sets an explicit branch scope and shows an empty list clearly", async () => {
    fetch.mockResolvedValue(Response.json({ users: [], cursor: null }));
    await main(["users", "list", "patient", "--branch", "dev", ...login]);
    expect(fetch).toHaveBeenCalledWith("http://users.local/v1/agents/patient/users?scope=branch%3Adev", expect.anything());
    expect(output()).toContain("No end users yet.");
  });

  it("exports JSON to stdout and safely encodes a signed user's id", async () => {
    fetch.mockResolvedValue(Response.json(exported));
    await main(["users", "export", "patient", "u:student/a", "--files", "0", ...login]);
    expect(fetch).toHaveBeenCalledWith("http://users.local/v1/agents/patient/users/u%3Astudent%2Fa/export?scope=production&files=0", expect.objectContaining({ method: "GET" }));
    expect(JSON.parse(output())).toEqual(exported);
  });

  it("writes --out as a private local JSON file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "agents-user-export-"));
    temporary.push(directory);
    const target = join(directory, "user.json");
    await writeFile(target, "previous export", { mode: 0o644 });
    fetch.mockResolvedValue(Response.json(exported));
    await main(["users", "export", "patient", "u:student/a", "--out", target, ...login]);
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual(exported);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect(output()).toContain(target);
  });

  it("requires --yes before sending any deletion request", async () => {
    await expect(main(["users", "delete", "patient", "anon:test-user", ...login])).rejects.toThrow("requires --yes");
    await expect(main(["users", "delete", "patient", "anon:test-user", "--yes=false", ...login])).rejects.toThrow("requires --yes");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("deletes only the requested scope and prints each part's result", async () => {
    fetch.mockResolvedValue(Response.json(deleted));
    await main(["users", "delete", "patient", "u:student/a", "--branch", "dev", "--yes", ...login]);
    expect(fetch).toHaveBeenCalledWith("http://users.local/v1/agents/patient/users/u%3Astudent%2Fa?scope=branch%3Adev", expect.objectContaining({ method: "DELETE" }));
    expect(JSON.parse(output())).toEqual(deleted);
  });

  it("prints retained-data errors and returns a failure for incomplete deletion", async () => {
    const result = { ...deleted, complete: false, errors: { snapshot: "The snapshot is retained." } };
    fetch.mockResolvedValue(Response.json(result));
    await expect(main(["users", "delete", "patient", "anon:test-user", "--yes", ...login])).rejects.toThrow("incomplete");
    expect(JSON.parse(output())).toEqual(result);
  });

  it.each(["patient", "list", "export", "delete"])("keeps the old users mode command working for agent %s", async (agent) => {
    fetch.mockResolvedValue(Response.json({ agent: { users: "signed" } }));
    await main(["users", agent, "signed", ...login]);
    expect(fetch).toHaveBeenCalledWith(`http://users.local/v1/agents/${agent}/settings`, expect.objectContaining({ method: "PATCH", body: '{"users":"signed"}' }));
  });

  it.each([
    ["users", "list", "patient", "--branch", "true"],
    ["users", "list", "patient", "--unknown", "1"],
    ["users", "export", "patient", "user", "--files", "2"],
    ["users", "delete", "patient"],
  ])("refuses invalid arguments locally: %j", async (...args) => {
    if (args.includes("--branch")) args[args.indexOf("--branch") + 1] = "/invalid";
    await expect(main([...args, ...login])).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("retention CLI", () => {
  it("shows the current setting", async () => {
    fetch.mockResolvedValue(Response.json({ agent: { retention: { idleDays: null } } }));
    await main(["retention", "patient", ...login]);
    expect(fetch).toHaveBeenCalledWith("http://users.local/v1/agents/patient", expect.objectContaining({ method: "GET" }));
    expect(output()).toContain("Retention is off.");
  });

  it("sets and disables automatic deletion", async () => {
    fetch.mockResolvedValue(Response.json({ agent: { retention: { idleDays: 90 } } }));
    await main(["retention", "patient", "--idle-days", "90", ...login]);
    expect(fetch).toHaveBeenLastCalledWith("http://users.local/v1/agents/patient/settings", expect.objectContaining({ method: "PATCH", body: '{"retention":{"idleDays":90}}' }));
    expect(output()).toContain("90 days");
    fetch.mockResolvedValue(Response.json({ agent: { retention: { idleDays: null } } }));
    await main(["retention", "patient", "--off", ...login]);
    expect(fetch).toHaveBeenLastCalledWith("http://users.local/v1/agents/patient/settings", expect.objectContaining({ body: '{"retention":{"idleDays":null}}' }));
  });

  it.each([
    ["--idle-days", "6"], ["--idle-days", "7.1"], ["--idle-days"], ["--idle-days", "NaN"],
    ["--idle-days", "90", "--off"], ["--off=false"], ["--typo", "90"],
  ])("refuses invalid retention settings before making a request: %j", async (...args) => {
    await expect(main(["retention", "patient", ...args, ...login])).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});
