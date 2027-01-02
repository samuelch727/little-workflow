import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";

const config = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (original) => ({
  ...await original<typeof import("node:os")>(), homedir: () => config.home,
}));
const origin = "https://little.example.test";
const key = "ldbm_synthetic_terminal";
const item = {
  id: "add_0123456789abcdefghjkmnpqrs", kind: "rule", name: "check", who: {},
  state: "live", version: 2, liveVersion: 2, agent: null, fixed: false,
};
const model = {
  ...item, id: "add_model", kind: "model", name: "model", agent: "desk",
  who: { customer: "northwind" }, model: "example/large", reasoning: "high",
};
const cursor = "a1_0_1798603200123.125_" + "a".repeat(64);
const request = vi.fn<typeof fetch>();
let output = "";
const run = (...args: string[]) => main(["additions", ...args]);
const sent = () => {
  const [url, init] = request.mock.lastCall!;
  return { url: new URL(String(url)), init, body: init?.body ? JSON.parse(String(init.body)) : undefined };
};

beforeEach(async () => {
  config.home = await mkdtemp(join(tmpdir(), "additions-"));
  const dir = join(config.home, ".config", "littledb");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify({ key, url: origin, project: { slug: "pebble" } }));
  for (const name of ["LITTLEDB_URL", "LITTLEDB_PROJECT", "LITTLEDB_SESSION_TOKEN", "LITTLEDB_MANAGEMENT_KEY", "LITTLEDB_API_KEY", "npm_command"]) {
    vi.stubEnv(name, undefined);
  }
  request.mockReset().mockImplementation(async () => Response.json({ addition: item }));
  vi.stubGlobal("fetch", request);
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += chunk; return true; });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(config.home, { recursive: true, force: true });
});

test("root, settings and addition help cover all entry points without access", async () => {
  await main(["help"]);
  for (const action of ["add rule", "add skill", "show", "set", "tries", "try", "approve", "restore", "remove", "preview"]) {
    expect(output).toContain("additions " + action);
  }
  output = "";
  await main(["settings", "--help"]);
  expect(output).toContain("group-admin-roles");
  output = "";
  await run("--help");
  expect(output).toContain("for everyone");
  expect(output).toContain("--for person=");
  expect(request).not.toHaveBeenCalled();
});

test("lists all filters exactly once and preserves successful JSON and inert terminal controls", async () => {
  const customer = "Acme: 台北 % + & ? =\u202e";
  const result = { additions: [{ ...item, state: "proposed", agent: "desk", who: { customer, team: "sales", person: "u1" } }], nextCursor: cursor };
  request.mockResolvedValueOnce(Response.json(result));
  await run("--for", "customer=" + customer, "--for=team=sales", "--for", "person=u1", "--agent", "desk", "--proposed", "--json");
  const { url, init, body } = sent();
  expect(url.origin + url.pathname).toBe(origin + "/v1/additions");
  expect(url.searchParams.getAll("group")).toEqual(["customer:" + customer, "team:sales"]);
  expect(Object.fromEntries(url.searchParams)).toMatchObject({ person: "u1", agent: "desk", state: "proposed" });
  expect(init).toMatchObject({ method: "GET", redirect: "manual", headers: {
    authorization: "Bearer " + key, "x-littledb-project": "pebble",
  } });
  expect(body).toBeUndefined();
  expect(JSON.parse(output)).toEqual(result);
  expect(output).not.toContain("\u202e");
});

test("manages model additions alongside rules and shows their model and reasoning", async () => {
  const list = { additions: [item, model], nextCursor: null };
  request.mockResolvedValueOnce(Response.json(list)).mockResolvedValueOnce(Response.json(list));
  await run("list");
  expect(output).toContain("add_model · model · example/large · reasoning high");
  output = "";
  await run("list", "--json");
  expect(JSON.parse(output)).toEqual(list);

  const { model: _model, ...reasoningOnly } = model;
  const preview = { gets: [item, reasoningOnly], replaced: [] };
  output = "";
  request.mockResolvedValueOnce(Response.json(preview)).mockResolvedValueOnce(Response.json(preview));
  await run("preview", "--for", "customer=northwind");
  expect(output).toContain("the agent's own model · reasoning high");
  output = "";
  await run("preview", "--for", "customer=northwind", "--json");
  expect(JSON.parse(output)).toEqual(preview);

  const detail = { addition: { ...model, model: "example/small", selectedVersion: 1 }, versions: [{ number: 2 }, { number: 1 }] };
  request.mockResolvedValueOnce(Response.json(detail)).mockResolvedValueOnce(Response.json(detail));
  output = "";
  await run("show", model.id, "--version", "1");
  expect(output).toContain("example/small · reasoning high");
  expect(output).toContain("Showing v1.");
  output = "";
  await run("show", model.id, "--version", "1", "--json");
  expect(JSON.parse(output)).toEqual(detail);

  const restored = { addition: { ...model, version: 3, liveVersion: 3 } };
  request.mockResolvedValueOnce(Response.json(restored));
  output = "";
  await run("restore", model.id, "--version", "1", "--json");
  expect(sent().body).toEqual({ version: 1 });
  expect(JSON.parse(output)).toEqual(restored);

  const removed = { addition: { ...restored.addition, state: "removed", liveVersion: null } };
  request.mockResolvedValueOnce(Response.json(removed));
  output = "";
  await run("remove", model.id, "--json");
  expect(sent().init?.method).toBe("DELETE");
  expect(JSON.parse(output)).toEqual(removed);
});

test("model rows cannot leak credentials even in fields the parser would discard", async () => {
  for (const bad of [{ ...model, model: "example/" + key }, { ...model, futureField: key }]) {
    request.mockResolvedValueOnce(Response.json({ additions: [bad] }));
    await expect(run("list", "--json")).rejects.toThrow("invalid addition response");
  }
  expect(output).toBe("");
});

test("adds for everyone and narrows the audience without claiming to be the person", async () => {
  await run("add", "rule", "check", "--text", "Synthetic private text.");
  expect(sent().body).toEqual({ kind: "rule", name: "check", who: {}, text: "Synthetic private text." });
  expect(sent().init?.method).toBe("POST");
  expect(output).toContain("for everyone");
  expect(output).not.toContain("Synthetic");
  const file = join(config.home, "rule.md");
  await writeFile(file, "Fixture rule\n");
  const who = { customer: "acme", team: "sales", person: "u1" };
  request.mockResolvedValueOnce(Response.json({ addition: { ...item, who, agent: "desk", fixed: true } }, { status: 201 }));
  await run("add", "rule", "check", "--file", file, "--for", "customer=acme", "--for", "team=sales",
    "--for", "person=u1", "--agent", "desk", "--fixed");
  expect(sent().body).toEqual({ kind: "rule", name: "check", who, text: "Fixture rule\n", agent: "desk", fixed: true });
  expect(output).toContain("person=u1");
  await run("set", item.id, "--file", file);
  expect(sent().body).toEqual({ text: "Fixture rule\n" });
  expect(request).toHaveBeenCalledTimes(3);
});

test("says something about a server, and hides its tools", async () => {
  const note = { ...item, server: "hr-app" };
  request.mockResolvedValueOnce(Response.json({ addition: note }, { status: 201 }));
  await run("add", "rule", "check", "--server", "hr-app", "--text", "Dates as 31.12.2026.", "--hide", "delete_person", "--hide", "edit_person");
  expect(sent().body).toEqual({ kind: "rule", name: "check", who: {}, server: "hr-app", text: "Dates as 31.12.2026.", hide: ["delete_person", "edit_person"] });
  expect(output).toContain("about hr-app");
  for (const [args, body] of [[["--hide", "delete_person"], { hide: ["delete_person"] }], [["--hide-none"], { hide: [] }]] as const) {
    request.mockResolvedValueOnce(Response.json({ addition: note }));
    await run("set", item.id, ...args);
    expect(sent().body).toEqual(body);
  }
  output = "";
  request.mockResolvedValueOnce(Response.json({ addition: { ...note, selectedVersion: 1, text: "", hide: ["delete_person"] }, versions: [{ number: 1 }] }));
  await run("show", item.id);
  expect(output).toContain("Hides these tools: delete_person");
  request.mockClear();
  await expect(run("add", "rule", "check", "--hide", "x", "--text", "a")).rejects.toThrow("--server");
  await expect(run("set", item.id, "--hide", "x", "--hide-none")).rejects.toThrow();
  await expect(run("add", "rule", "check", "--server", "hr-app")).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

test("only reads the supplied folder, skips private names and links, and sends the same files on set", async () => {
  const dir = join(config.home, "Fixture Directory");
  await mkdir(join(dir, "references"), { recursive: true });
  const header = "---\r\nname: 'check'\r\ndescription: \"Sort: synthetic cards\"\r\n---\r\nSynthetic skill.";
  await writeFile(join(dir, "SKILL.md"), header);
  await writeFile(join(dir, "references", "a.txt"), "A");
  await writeFile(join(dir, ".env"), "SYNTHETIC_HIDDEN");
  await writeFile(join(config.home, "outside.md"), "SYNTHETIC_OUTSIDE");
  await symlink(join(config.home, "outside.md"), join(dir, "link.md"));
  const content = { description: "Sort: synthetic cards", files: { "SKILL.md": header, "references/a.txt": "A" } };
  const receipt = { addition: { ...item, kind: "skill", who: { customer: "acme" } } };
  request.mockResolvedValueOnce(Response.json(receipt)).mockResolvedValueOnce(Response.json(receipt));
  await run("add", "skill", dir, "--for", "customer=acme", "--title", "分類");
  expect(sent().body).toEqual({ name: "check", kind: "skill", who: { customer: "acme" }, title: "分類", ...content });
  await run("set", item.id, dir, "--title", "整理");
  expect(sent().init?.method).toBe("PATCH");
  expect(sent().body).toEqual({ ...content, title: "整理" });
  expect(output).not.toMatch(/SYNTHETIC|cards|Fixture Directory/);
  expect(request).toHaveBeenCalledTimes(2);
});

test("rejects links, private files, oversized files, stdin, and malformed headers locally", async () => {
  const dir = join(config.home, "one");
  await mkdir(dir);
  const file = join(dir, "SKILL.md");
  await writeFile(file, "Synthetic private material");
  const link = join(config.home, "link");
  await symlink(dir, link);
  await symlink(file, join(dir, "link.md"));
  await writeFile(join(dir, ".env"), "Synthetic");
  for (const name of ["link.md", ".env"]) await expect(run("set", item.id, "--file", join(dir, name))).rejects.toThrow();
  for (const folder of [dir, link, "-", file]) await expect(run("add", "skill", folder)).rejects.toThrow();
  await writeFile(file, "x".repeat(65537));
  await expect(run("set", item.id, dir)).rejects.toThrow("64 KiB");
  await expect(run("set", item.id, "--file", file)).rejects.toThrow("64 KiB");
  expect(request).not.toHaveBeenCalled();
  expect(output).toBe("");
});

test.each([
  [["set", item.id, "--text", "Synthetic"], "PATCH", "", { text: "Synthetic" }],
  [["approve", item.id], "POST", "/approve", {}],
  [["restore", item.id], "POST", "/restore", {}],
  [["restore", item.id, "--version", "1"], "POST", "/restore", { version: 1 }],
  [["remove", item.id], "DELETE", "", undefined],
] as const)("sends %j exactly once without an implicit read, invocation or approval", async (args, method, suffix, body) => {
  await run(...args, "--json");
  expect(request).toHaveBeenCalledTimes(1);
  expect(sent().url.href).toBe(origin + "/v1/additions/" + item.id + suffix);
  expect(sent().init?.method).toBe(method);
  expect(sent().body).toEqual(body);
  expect(JSON.parse(output)).toEqual({ addition: item });
});

test("only show reads the requested version and renders inert content", async () => {
  const result = { addition: { ...item, selectedVersion: 1, text: "Private fixture\u001b\u202e" }, versions: [{ number: 2 }, { number: 1 }] };
  request.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json(result));
  await run("show", item.id, "--version", "1");
  expect(sent().url.href).toBe(origin + "/v1/additions/" + item.id + "?version=1");
  expect(output).toContain("Private fixture");
  expect(output).not.toMatch(/[\u001b\u202e]/);
  output = "";
  await run("show", item.id, "--json");
  expect(sent().url.search).toBe("");
  expect(JSON.parse(output)).toEqual(result);
  expect(output).not.toMatch(/[\u001b\u202e]/);
});

test("preview includes the group and person together even when two projects and customers share IDs", async () => {
  const seen: string[] = [];
  request.mockImplementation(async (target, init) => {
    const url = new URL(String(target));
    const project = new Headers(init?.headers).get("x-littledb-project");
    const [customer, team] = url.searchParams.getAll("group");
    expect(url.pathname).toBe("/v1/additions/preview");
    expect(url.searchParams.get("person")).toBe("u1");
    expect(url.searchParams.get("agent")).toBe("desk");
    expect(team).toBe("team:sales");
    const id = "add_" + project + "_" + customer!.split(":")[1];
    seen.push(id);
    return Response.json({ gets: [{ ...item, id }], replaced: [{ id: "add_original", by: id }] });
  });
  for (const project of ["alpha", "beta"]) for (const customer of ["acme", "other"]) {
    output = "";
    await run("preview", "--for", "customer=" + customer, "--for", "team=sales", "--person", "u1", "--agent", "desk", "--project", project);
    expect(output).toContain(`add_original replaced by add_${project}_${customer}`);
    expect(seen.slice(0, -1).some(id => output.includes(id))).toBe(false);
  }
});

test.each([
  ["--by", "u1"], ["--roles", "admin"], ["--admin"], ["--user", "u1"], ["--project", "invalid!"],
  ["--for", "person=u/1"], ["--for", "customer=a", "--for", "customer=b"], ["--for", "agent=a"],
  ["--for", "customer="], ["--for", "__proto__=bad"], ["--agent", "a", "--agent", "b"],
  ["preview"], ["preview", "--for", "customer=a", "--for", "person=u1", "--person", "u1"],
  ["add", "rule", "Check", "--text", "private"], ["add", "rule", "check", "--text", "private", "--file", "bad"],
  ["add", "rule", "check", "--text", "private", "--by", "u1"], ["add", "skill", "folder", "--file", "bad"],
  ["set", item.id, "folder", "--text", "private"], ["set", item.id, "--text", "private", "--for", "customer=a"],
  ["show", "../settings"], ["show", item.id, "--version", "1e2"], ["show", item.id, "--version", "0"],
  ["approve", item.id, "--version", "1"], ["restore", item.id, "--version", "9007199254740992"],
  ["remove", item.id, "--yes"], ["--json", "--json"],
])("rejects bad selectors or flags without echoing their values (%#)", async (...args) => {
  await expect(run(...args)).rejects.toThrow(/^(?!.*private)/);
  expect(request).not.toHaveBeenCalled();
  expect(output).toBe("");
});

test("uses a project key only on its bound project and never switches credentials on refusal", async () => {
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_synthetic_project");
  vi.stubEnv("LITTLEDB_URL", origin);
  await expect(run("--project", "other")).rejects.toThrow("already selects");
  request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: "Synthetic rule " + key } }, { status: 403 }));
  await expect(run("approve", item.id, "--json", "--verbose")).rejects.toThrow(/^LittleDB API returned HTTP 403\.$/);
  expect(request).toHaveBeenCalledTimes(1);
  expect(sent().init?.headers).toMatchObject({ authorization: "Bearer ldb_synthetic_project" });
  expect(new Headers(sent().init?.headers).has("x-littledb-project")).toBe(false);
  expect(output).toBe("");
});

test("stops on terminal refusal, origin mismatch or redirect and withholds echoed rule text", async () => {
  vi.stubEnv("LITTLEDB_URL", "https://other.example.test");
  await expect(run()).rejects.toThrow("different LittleDB origin");
  vi.stubEnv("LITTLEDB_URL", origin);
  const browser = "Do this in LittleDB in your browser. A terminal sign-in can't.";
  request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: browser } }, { status: 403 }));
  await expect(run("remove", item.id)).rejects.toThrow(browser);
  request.mockResolvedValueOnce(Response.redirect("https://other.example.test", 307));
  await expect(run("approve", item.id)).rejects.toThrow("Redirects are disabled");
  const problem = "team is inside customer. Say which customer too.";
  for (const message of [problem, problem + " Fixture secret"]) {
    request.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message } }, { status: 400 }));
    await expect(run("add", "rule", "check", "--text", "Fixture secret")).rejects.toThrow(
      message === problem ? problem : /^LittleDB API returned HTTP 400\.$/);
  }
  expect(request).toHaveBeenCalledTimes(4);
  expect(output).toBe("");
});

test("fails closed on private content or keys in a successful list, preview, write or mismatched read", async () => {
  for (const data of [{ additions: [{ ...item, text: "private" }] }, { additions: [item], extra: key }]) {
    request.mockResolvedValueOnce(Response.json(data));
    await expect(run("--json")).rejects.toThrow("invalid addition response");
  }
  request.mockResolvedValueOnce(Response.json({ gets: [{ ...item, files: {} }], replaced: [] }));
  await expect(run("preview", "--for", "customer=acme", "--json")).rejects.toThrow("invalid addition response");
  request.mockResolvedValueOnce(Response.json({ addition: { ...item, text: "private" } }));
  await expect(run("approve", item.id)).rejects.toThrow("invalid addition response");
  request.mockResolvedValueOnce(Response.json({ addition: { ...item, id: "add_other", selectedVersion: 1, text: "private" }, versions: [] }));
  await expect(run("show", item.id, "--json")).rejects.toThrow("invalid addition response");
  expect(output).toBe("");
});

test("project role settings send only the validated role list and never print unrelated settings", async () => {
  const roles = (...args: string[]) => main(["settings", "group-admin-roles", ...args]);
  await expect(roles("--set", "admin,admin")).rejects.toThrow();
  await expect(roles("--set", "admin", "--clear")).rejects.toThrow();
  request.mockResolvedValueOnce(Response.json({ settings: { groupAdminRoles: ["admin"], other: "private" } }));
  await roles("--json");
  expect(JSON.parse(output)).toEqual({ groupAdminRoles: ["admin"] });
  for (const args of [["--set", "lead,owner"], ["--clear"]]) {
    request.mockResolvedValueOnce(Response.json({ ok: true }));
    await roles(...args);
    expect(sent().url.pathname).toBe("/v1/settings");
    expect(sent().init?.method).toBe("PATCH");
    expect(sent().body).toEqual({ groupAdminRoles: args[0] === "--clear" ? [] : ["lead", "owner"] });
  }
  expect(request).toHaveBeenCalledTimes(3);
  expect(output).not.toContain("private");
});

test("continues past an empty page with the exact cursor, project and filters", async () => {
  request.mockResolvedValueOnce(Response.json({ additions: [], nextCursor: cursor }))
    .mockResolvedValueOnce(Response.json({ additions: [], nextCursor: null }));
  const args = ["--for", "customer=acme", "--for", "team=sales", "--for", "person=u1", "--agent", "desk", "--proposed"];
  await run(...args);
  expect(output).toContain("--cursor " + cursor);
  output = "";
  await run("--cursor", cursor, ...args, "--json");
  expect(sent().url.search).toBe("?agent=desk&state=proposed&group=customer%3Aacme&group=team%3Asales&person=u1&cursor=" + cursor);
  expect(sent().init?.headers).toMatchObject({ authorization: "Bearer " + key, "x-littledb-project": "pebble" });
  expect(output).toBe('{"additions":[],"nextCursor":null}\n');
  for (const bad of ["", "bad value", "bad&person=u2", "x".repeat(257)]) await expect(run("--cursor", bad)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
});

test("refuses a repeated CLI cursor, malformed response or changed page scope without printing rows", async () => {
  for (const page of [{ additions: [], nextCursor: cursor }, { additions: [], nextCursor: 1 },
    { additions: [{ ...item, agent: "other" }], nextCursor: null },
    { additions: [{ ...item, agent: "desk", state: "proposed" }], nextCursor: null }]) {
    request.mockResolvedValueOnce(Response.json(page));
    await expect(run("--cursor", cursor, "--agent", "desk", "--json")).rejects.toThrow("invalid addition response");
  }
  expect(output).toBe("");
  expect(request).toHaveBeenCalledTimes(4);
});

test("preserves undelegated audience problems and origin in JSON, keeping content on show only", async () => {
  const row = { ...item, who: { person: "u1" }, from: "people", problem: "Say which school this person belongs to." };
  const page = { additions: [row], nextCursor: cursor };
  const detail = { addition: { ...row, selectedVersion: 2, text: "Private." }, versions: [{ number: 2 }] };
  request.mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json(detail));
  await run("--json");
  expect(JSON.parse(output)).toEqual(page);
  output = "";
  await run();
  expect(output).toContain(row.problem);
  output = "";
  await run("show", item.id, "--json");
  expect(JSON.parse(output)).toEqual(detail);
  output = "";
  for (const extra of [{ problem: 1 }, { problem: key }, { text: "Private." }, { authorId: "private" }]) {
    request.mockResolvedValueOnce(Response.json({ additions: [{ ...row, ...extra }], nextCursor: null }));
    await expect(run("--json")).rejects.toThrow("invalid addition response");
  }
  expect(output).toBe("");
});

test("show reads a skill only at the requested version and refuses credentials in authorized content", async () => {
  const skill = { ...item, kind: "skill", selectedVersion: 1, description: "Fixture", files: { "SKILL.md": "A\u202e" } };
  const result = { addition: skill, versions: [{ number: 1 }] };
  request.mockResolvedValueOnce(Response.json(result)).mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(Response.json({ addition: { ...skill, files: { "SKILL.md": key } }, versions: [] }));
  await run("show", item.id, "--version", "1", "--json");
  expect(JSON.parse(output)).toEqual(result);
  expect(output).not.toContain("\u202e");
  output = "";
  await expect(run("show", item.id, "--version", "2")).rejects.toThrow("invalid addition response");
  await expect(run("show", item.id, "--json")).rejects.toThrow("invalid addition response");
  expect(output).toBe("");
});

test("refuses a terminal sign-in without admin access even on a read", async () => {
  const message = "Only admins may manage additions from the terminal.";
  request.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message } }, { status: 403 }));
  await expect(run("show", item.id)).rejects.toThrow(message);
  expect(request).toHaveBeenCalledTimes(1);
  expect(output).toBe("");
});

test("lets the server decide when a person needs groups and names the app's groups", async () => {
  await run("--help");
  expect(output).not.toContain("customer");
  output = "";
  const personal = { ...item, who: { person: "u1" }, from: "people" };
  request.mockResolvedValueOnce(Response.json({ gets: [personal], replaced: [] }))
    .mockResolvedValueOnce(Response.json({ addition: personal }))
    .mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message: "Say which school this person belongs to." } }, { status: 400 }));
  await run("preview", "--person", "u1", "--json");
  expect(sent().url.search).toBe("?person=u1");
  expect(JSON.parse(output)).toEqual({ gets: [personal], replaced: [] });
  await run("add", "rule", "check", "--text", "Fixture", "--for", "person=u1");
  expect(sent().body.who).toEqual(personal.who);
  await expect(run("--for", "person=u1")).rejects.toThrow("Say which school this person belongs to.");
  expect(request).toHaveBeenCalledTimes(3);
});

test("preserves slash values and escapes controls without splitting a preview across terminal lines", async () => {
  const school = "a/b&person=u2\ninjected";
  const result = { gets: [{ ...item, who: { school }, from: "developer" }], replaced: [] };
  request.mockImplementation(async () => Response.json(result));
  await run("preview", "--for", "school=" + school, "--json");
  expect(sent().url.search).toBe("?group=school%3Aa%2Fb%26person%3Du2%0Ainjected");
  expect(JSON.parse(output)).toEqual(result);
  output = "";
  await run("preview", "--for", "school=" + school);
  expect(output.trim()).not.toContain("\n");
});

test("write-only edits print the exact receipt and never fetch hidden metadata", async () => {
  vi.stubEnv("LITTLEDB_API_KEY", "ldb_synthetic_project");
  vi.stubEnv("LITTLEDB_URL", origin);
  const receipt = { ok: true, id: item.id };
  request.mockImplementation(async () => Response.json(receipt));
  for (const args of [["set", item.id, "--text", "Private."], ["approve", item.id], ["restore", item.id], ["remove", item.id]]) {
    output = "";
    await run(...args, "--json");
    expect(JSON.parse(output)).toEqual(receipt);
  }
  output = "";
  await run("remove", item.id);
  expect(output.trim()).toBe(item.id);
  expect(request.mock.calls.map(([, init]) => init?.method)).toEqual(["PATCH", "POST", "POST", "DELETE", "DELETE"]);
  output = "";
  await expect(run("add", "rule", "check", "--text", "Private.")).rejects.toThrow("invalid addition response");
  for (const body of [{ ...receipt, id: "add_other" }, { ...receipt, ok: false }, { ...receipt, who: {} }, { ...receipt, addition: item }]) {
    request.mockResolvedValueOnce(Response.json(body));
    await expect(run("remove", item.id, "--json")).rejects.toThrow("invalid addition response");
  }
  expect(output).toBe("");
});

test("reports revised LittleDB refusals only for matching statuses and a valid problem body", async () => {
  const message = "Cannot return complete addition history.";
  for (const [status, code, expected] of [
    [503, "unavailable", message], [400, "bad_request", "Select a school first."],
    [400, "forbidden", undefined], [403, "unknown", undefined],
  ] as const) {
    request.mockResolvedValueOnce(Response.json({ error: { code, message: expected ?? "Private.", details: key } }, { status }));
    await expect(run("show", item.id)).rejects.toThrow(expected
      ? `LittleDB API returned HTTP ${status} (${code}). ${expected}` : `LittleDB API returned HTTP ${status}.`);
  }
  request.mockResolvedValueOnce(Response.json({
    error: { code: "forbidden", message: 'This needs the "read" permission.' }, proxy: true,
  }, { status: 403 }));
  await expect(run("show", item.id)).rejects.toThrow(/^LittleDB API returned HTTP 403\.$/);
  expect(request).toHaveBeenCalledTimes(5);
  expect(output).toBe("");
});

test("add and set send a private title only in the body and allow a title-only change or removal", async () => {
  const title = "補購手套 🧤";
  await run("add", "rule", "check", "--title", title, "--text", "Private.");
  expect(sent().body).toEqual({ kind: "rule", name: "check", who: {}, title, text: "Private." });
  await run("set", item.id, "--title", title);
  expect(sent().body).toEqual({ title });
  await run("set", item.id, "--title", title, "--text", "New.");
  expect(sent().body).toEqual({ title, text: "New." });
  await run("set", item.id, "--clear-title");
  expect(sent().body).toEqual({ title: null });
  expect(output).not.toContain(title);
  for (const [url] of request.mock.calls) expect(new URL(String(url)).search).toBe("");
  request.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message: "Cannot use " + title } }, { status: 400 }));
  await expect(run("set", item.id, "--title", title)).rejects.toThrow(/^LittleDB API returned HTTP 400\.$/);
  for (const args of [[], ["--title", " "], ["--title", "private\ntext"], ["--title", "字".repeat(201)],
    ["--title", title, "--clear-title"],
    ["--title", title, "--text", ""]]) await expect(run("set", item.id, ...args)).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(5);
});

test("only prints parsed responses, preserving authorized Unicode titles and optional authors", async () => {
  const row = { ...item, who: { school: "hk" }, title: "補購手套 🧤", from: "people", by: { person: "writer" } };
  const forgotten = { ...item, who: row.who, from: "people" };
  const extra = { future: "Private." };
  const newer = { ...row, ...extra, by: { ...row.by, ...extra } };
  const page = { additions: [newer, { ...forgotten, id: "add_forgotten" }], nextCursor: null, ...extra };
  request.mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json(page))
    .mockResolvedValueOnce(Response.json({ gets: [newer], replaced: [{ id: "add_old", by: row.id, ...extra }], ...extra }))
    .mockResolvedValueOnce(Response.json({ addition: { ...newer, text: "Selected.", selectedVersion: 1 }, versions: [{ number: 1, ...extra }], ...extra }))
    .mockResolvedValueOnce(Response.json({ addition: newer, ...extra }));
  await run();
  expect(output).toContain("check · " + row.title);
  expect(output).not.toContain("Private.");
  output = "";
  await run("--json");
  expect(JSON.parse(output)).toEqual({ additions: [row, { ...forgotten, id: "add_forgotten" }], nextCursor: null });
  output = "";
  await run("preview", "--for", "school=hk", "--json");
  expect(JSON.parse(output)).toEqual({ gets: [row], replaced: [{ id: "add_old", by: row.id }] });
  output = "";
  await run("show", row.id, "--json");
  expect(JSON.parse(output)).toEqual({ addition: { ...row, text: "Selected.", selectedVersion: 1 }, versions: [{ number: 1 }] });
  output = "";
  await run("set", row.id, "--title", row.title, "--json");
  expect(JSON.parse(output)).toEqual({ addition: row });
});

test("tries shows every answer before and with it, and try starts what is missing", async () => {
  const once = { id: "exp_1", scoring: false, error: null, worker: null, of: "trc_1", traceId: null, asked: "Friday at three?", before: "Yes, 15:00.", after: null, checks: [] };
  request.mockImplementation(async (_url, init) => Response.json(init?.method === "POST" ? { started: 1 } : { runs: 3, tries: [
    { ...once, status: "done", traceId: "trc_9", after: "We close at 13:00.", checks: [{ name: "correct_hours", before: 0, after: 1 }] },
    { ...once, status: "failed", error: "The provider\u001b didn't answer." }, { ...once, status: "waiting", worker: { waiting: true } },
  ] }));
  await run("tries", item.id);
  expect(sent()).toMatchObject({ url: { pathname: `/v1/additions/${item.id}/tries` }, init: { method: "GET" } });
  expect(output).toBe(`Tried on 3 chats.

Asked (trc_1): Friday at three?
Before: Yes, 15:00.
With it (trc_9): We close at 13:00.
correct_hours: 0 before, 1 with it

Asked (trc_1): Friday at three?
Before: Yes, 15:00.
With it: The provider  didn't answer.

Asked (trc_1): Friday at three?
Before: Yes, 15:00.
With it: Waits until your app runs an eval worker.
`);
  output = "";
  await run("try", item.id);
  expect(sent()).toMatchObject({ init: { method: "POST" }, body: {} });
  expect(output).toMatch(/^Trying it on 1 chat\. See .*additions tries add_/);
  output = "";
  request.mockImplementation(async () => Response.json({ runs: 0, tries: [] }));
  await run("tries", item.id);
  expect(output).toBe("It came from no chat, so there is nothing to try it on.\n");
});

test("show says what gets better in a workflow, then its rules and tools", async () => {
  const workflow = {
    handle: "applicant_report", from: "a".repeat(64), revision: 2, changes: ["It says why somebody is not invited.", "It reads\u001b scans."], id: "applicant.report",
    description: "Reads every CV in a zip.", inputSchema: {}, outputSchema: {}, tools: ["read_files"], policy: "Judge each CV by itself.",
  };
  request.mockResolvedValueOnce(Response.json({ addition: { ...item, kind: "workflow", name: "applicant-report", state: "proposed", selectedVersion: 2, workflow }, versions: [{ number: 2 }] }));
  await run("show", item.id);
  expect(output.split("\n").slice(1).join("\n")).toBe(`Showing v2. Versions: 2
A better version of applicant_report:
- It says why somebody is not invited.
- It reads  scans.

Reads every CV in a zip.

Its rules
Judge each CV by itself.

Its tools: read_files
`);
});
