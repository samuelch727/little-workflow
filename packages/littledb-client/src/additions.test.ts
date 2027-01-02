import { expect, expectTypeOf, test, vi } from "vitest";
import { createLittleDB, littleDBFromEnv, LittleDBError, type AdditionBy, type AdditionCreate, type AdditionUpdate, type AdditionWho } from "./index.js";

const origin = "https://little.example.test";
const key = "ldb_synthetic_one";
const by: AdditionBy = { user: "u1", groups: { customer: "acme", team: "sales" }, roles: ["member"] };
const who = { customer: "acme", team: "sales", person: by.user };
const addition = {
  id: "add_0123456789abcdefghjkmnpqrs", name: "check", kind: "rule", who, version: 2, state: "live", liveVersion: 2, agent: "desk",
};
const detail = { addition: { ...addition, selectedVersion: 1, text: "Synthetic private text." }, versions: [{ number: 1 }, { number: 2 }] };
const skill: AdditionCreate = {
  by, kind: "skill", name: "cards", who: by.groups, agent: "desk",
  description: "Sort sample cards.", files: { "SKILL.md": "Read the fixture.", "files/info.md": "Sample." },
};
const client = (fetch: typeof globalThis.fetch, apiKey = key) => createLittleDB({ url: origin, apiKey, fetch });

test("delegated requests still exclude model choices", async () => {
  expectTypeOf<AdditionCreate["kind"]>().toEqualTypeOf<"rule" | "skill" | "server">();
  expectTypeOf<{ by: AdditionBy; model: string }>().not.toExtend<AdditionUpdate>();
  const model = { ...addition, kind: "model", name: "model", model: "example/large" };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ additions: [model] }))
    .mockResolvedValueOnce(Response.json({ addition: { ...model, selectedVersion: 2 }, versions: [{ number: 2 }] }));
  const db = client(fetch);
  await expect(db.additions.list({ by })).rejects.toThrow("invalid addition response");
  await expect(db.additions.get(model.id, { by })).rejects.toThrow("invalid addition response");
});

test("all seven methods carry the verified app identity with the server-side credential", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ addition }));
  const db = client(fetch);
  fetch.mockResolvedValueOnce(Response.json({ additions: [addition] })).mockResolvedValueOnce(Response.json(detail));
  expect(await db.additions.list({ by, groups: by.groups, person: by.user, agent: "desk", kind: "rule", state: "live" })).toEqual([addition]);
  expect(await db.additions.get(addition.id, { by, version: 1 })).toEqual(detail);
  fetch.mockResolvedValueOnce(Response.json({ addition: { ...addition, kind: "skill", name: "cards", who: by.groups } }, { status: 201 }));
  expect((await db.additions.create(skill)).kind).toBe("skill");
  const edit = { by, text: "New synthetic version", note: "Fixture edit" };
  await db.additions.update(addition.id, edit);
  await db.additions.approve(addition.id, { by });
  await db.additions.restore(addition.id, { by, version: 1 });
  await db.additions.remove(addition.id, { by });

  const base = "/v1/additions";
  const path = base + "/" + addition.id;
  expect(fetch.mock.calls.map(([input, init]) => {
    const url = new URL(String(input));
    expect(url.origin).toBe(origin);
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + key);
    if (init?.method === "GET") expect(JSON.parse(url.searchParams.get("by")!)).toEqual(by);
    else expect(url.search).toBe("");
    return [init?.method, url.pathname, init?.body ? JSON.parse(String(init.body)) : null];
  })).toEqual([
    ["GET", base, null], ["GET", path, null], ["POST", base, skill], ["PATCH", path, edit],
    ["POST", path + "/approve", { by }], ["POST", path + "/restore", { by, version: 1 }], ["DELETE", path, { by }],
  ]);
  const filters = new URL(String(fetch.mock.calls[0]![0])).searchParams;
  expect(filters.getAll("group")).toEqual(["customer:acme", "team:sales"]);
  expect(Object.fromEntries(filters)).toMatchObject({ person: "u1", kind: "rule", state: "live", agent: "desk" });
  expect(new URL(String(fetch.mock.calls[1]![0])).searchParams.get("version")).toBe("1");
});

test("the fake service keys reads by project and full identity, including duplicate person and team IDs", async () => {
  const customers = ["acme: 台北 + % ? & =", "beta"];
  const projects = [key, "ldb_synthetic_two"];
  const rows = projects.flatMap((project, p) => customers.map((customer, c) => ({
    project, id: `add_project${p}_customer${c}`, who: { ...who, customer }, text: `Synthetic rule ${p} ${c}`,
  })));
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const actor: AdditionBy = JSON.parse(url.searchParams.get("by")!);
    const project = new Headers(init?.headers).get("authorization");
    const row = rows.find(r => project === "Bearer " + r.project && r.who.person === actor.user &&
      r.who.customer === actor.groups.customer && r.who.team === actor.groups.team);
    if (!row) return Response.json({}, { status: 403 });
    const summary = { ...addition, who: row.who, id: row.id };
    if (url.pathname === "/v1/additions") {
      expect(url.searchParams.getAll("group")).toEqual(["customer:" + row.who.customer, "team:sales"]);
      return Response.json({ additions: [summary] });
    }
    if (url.pathname !== "/v1/additions/" + row.id) return Response.json({ error: { message: "Private refused content" } }, { status: 404 });
    return Response.json({ addition: { ...summary, selectedVersion: 2, text: row.text }, versions: [{ number: 2 }] });
  });
  for (const row of rows) {
    const db = client(fetch, row.project);
    const person = { ...by, groups: { customer: row.who.customer, team: "sales" } };
    expect((await db.additions.list({ by: person, groups: person.groups })).map(item => item.id)).toEqual([row.id]);
    for (const other of rows) {
      const result = db.additions.get(other.id, { by: person });
      if (row === other) expect((await result).addition).toMatchObject({ text: row.text });
      else await expect(result).rejects.toMatchObject({ status: 404, message: "LittleDB additions returned HTTP 404." });
    }
  }
  expect(fetch).toHaveBeenCalledTimes(20);
});

test("malformed audiences, forged authority, invalid ids and missing by never become developer calls", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const db = client(fetch);
  for (const groups of [JSON.parse('{"__proto__":"u1"}'), { person: "u1" }, { customer: "" }, { customer: 3 }]) {
    await expect(db.additions.list({ by: { ...by, groups } })).rejects.toThrow(TypeError);
  }
  const proto: AdditionWho = JSON.parse('{"__proto__":"bad"}');
  await expect(db.additions.create({ ...skill, who: proto })).rejects.toThrow(TypeError);
  await expect(db.additions.get("../settings", { by })).rejects.toThrow(TypeError);
  await expect(db.additions.restore(addition.id, { by, version: 0 })).rejects.toThrow(TypeError);
  // @ts-expect-error A request made without a person would have developer authority.
  await expect(db.additions.approve(addition.id, {})).rejects.toThrow(TypeError);
  // @ts-expect-error The project service decides whether this member is an admin.
  await expect(db.additions.list({ by: { ...by, admin: true } })).rejects.toThrow(TypeError);
  // @ts-expect-error PATCH cannot change who gets an addition.
  await expect(db.additions.update(addition.id, { text: "fixture", who: {}, by })).rejects.toThrow(TypeError);
  // @ts-expect-error Do not accept both a rule and skill files.
  await expect(db.additions.create({ ...skill, text: "fixture" })).rejects.toThrow(TypeError);
  await expect(client(fetch, "ldbm_terminal").additions.list({ by })).rejects.toThrow(/project API key/);
  await expect(littleDBFromEnv({ fetch }, {}).additions.list({ by })).rejects.toThrow(/project API key/);
  expect(fetch).not.toHaveBeenCalled();
});

test("a refusal or network failure does not leak request details or trigger another call", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const db = client(fetch);
  const secret = "Private synthetic body " + key;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    fetch.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: secret, details: secret } }, { status: 403 }))
      .mockRejectedValueOnce(new Error(secret));
    for (const status of [403, 0]) {
      const error = await db.additions.create({ kind: "rule", name: "check", who: { customer: "beta" }, by, text: secret })
        .catch((error: Error) => error);
      expect(error).toMatchObject({ status });
      expect(String(error) + JSON.stringify(error)).not.toMatch(/Private|synthetic|acme|u1|beta|sales/);
      expect(error).not.toHaveProperty("cause");
    }
    expect(warn).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { warn.mockRestore(); }
});

test("does not pass through mismatched audiences, IDs, versions, leaked content or a redirect", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const db = client(fetch);
  for (const extra of [{ who: { ...who, customer: "other" } }, { id: "add_other" }, { selectedVersion: 2 }, { text: key }, { problem: "Invalid audience." }]) {
    fetch.mockResolvedValueOnce(Response.json({ ...detail, addition: { ...detail.addition, ...extra } }));
    await expect(db.additions.get(addition.id, { by, version: 1 })).rejects.toMatchObject({ code: "unexpected_response" });
  }
  fetch.mockResolvedValueOnce(Response.json({ additions: [detail.addition] }))
    .mockResolvedValueOnce(Response.redirect("https://elsewhere.example.test", 307));
  await expect(db.additions.list({ by })).rejects.toMatchObject({ code: "unexpected_response" });
  await expect(db.additions.remove(addition.id, { by })).rejects.toMatchObject({ status: 307 });
  expect(fetch).toHaveBeenCalledTimes(7);
});

test("person-only apps still send a verified identity and keep the person's scope", async () => {
  const actor = { user: "u1", groups: {} };
  const personal = { ...addition, who: { person: "u1" }, from: "people" };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ addition: personal }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ additions: [personal] }))
    .mockResolvedValueOnce(Response.json({ additions: [{ ...personal, who: { person: "u2" } }] }));
  const db = client(fetch);
  const input = { by: actor, kind: "rule", name: "check", who: personal.who, text: "Fixture." } as const;
  expect(await db.additions.create(input)).toEqual(personal);
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual(input);
  expect(await db.additions.list({ by: actor, person: "u1" })).toEqual([personal]);
  expect(JSON.parse(new URL(String(fetch.mock.calls[1]![0])).searchParams.get("by")!)).toEqual(actor);
  await expect(db.additions.list({ by: actor })).rejects.toMatchObject({ code: "unexpected_response" });
});

test("group values round-trip verbatim through filters, identity and writes, with separate person rules", async () => {
  const groups = { school: "a/b:?&=#", class: "/".repeat(200), tier: " ", block: "\n" };
  const actor = { user: "u1", groups };
  const row = { ...addition, who: groups };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ additions: [row] }))
    .mockResolvedValueOnce(Response.json({ addition: row }));
  const db = client(fetch);
  expect(await db.additions.list({ by: actor, groups })).toEqual([row]);
  const url = new URL(String(fetch.mock.calls[0]![0]));
  expect(url.pathname).toBe("/v1/additions");
  expect(url.search).toContain("school%3Aa%2Fb%3A%3F%26%3D%23");
  expect(JSON.parse(url.searchParams.get("by")!)).toEqual(actor);
  await db.additions.create({ by: actor, kind: "rule", name: "check", who: groups, text: "Fixture." });
  expect(JSON.parse(String(fetch.mock.calls[1]![1]?.body))).toMatchObject({ by: actor, who: groups });
  for (const invalid of [{ school: "a".repeat(201) }, { school: "\ud800" }, { "bad/name": "x" }, { org: "default" }]) {
    await expect(db.additions.list({ by, groups: invalid })).rejects.toThrow(TypeError);
  }
  await expect(db.additions.list({ by, person: "u/1" })).rejects.toThrow(TypeError);
  await expect(db.additions.list({ by: { ...by, user: "u/1" } })).rejects.toThrow(TypeError);
  await expect(db.additions.create({ ...skill, who: { person: "u/1" } })).rejects.toThrow(TypeError);
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("only mutations of existing additions accept exact write-only receipts without reading", async () => {
  const receipt = { ok: true, id: addition.id };
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(receipt));
  const db = client(fetch);
  expect(await db.additions.update(addition.id, { by, text: "Private." })).toEqual(receipt);
  expect(await db.additions.approve(addition.id, { by })).toEqual(receipt);
  expect(await db.additions.restore(addition.id, { by })).toEqual(receipt);
  expect(await db.additions.remove(addition.id, { by })).toEqual(receipt);
  await expect(db.additions.create(skill)).rejects.toMatchObject({ code: "unexpected_response" });
  expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["PATCH", "POST", "POST", "DELETE", "POST"]);
  for (const [, init] of fetch.mock.calls) {
    expect(JSON.parse(String(init?.body)).by).toEqual(by);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + key);
  }
  for (const body of [{ id: addition.id }, { ...receipt, ok: false }, { ...receipt, id: "add_other" },
    { ...receipt, who }, { ...receipt, addition }, { addition: { ...addition, from: "member" } },
    { addition: { ...addition, from: "people", authorId: "private" } }]) {
    fetch.mockResolvedValueOnce(Response.json(body));
    await expect(db.additions.remove(addition.id, { by })).rejects.toMatchObject({ code: "unexpected_response" });
  }
});

const cursor = "a1_9_1798603200123.125_" + "a".repeat(64);
const next = "a1_10_0_" + "b".repeat(64);
const otherId = "add_2123456789abcdefghjkmnpqrs";
test("list follows opaque cursors through empty pages with the original identity, filters and server order", async () => {
  const first = { ...addition, id: otherId, from: "developer" };
  const last = { ...addition, from: "reviewer" };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ additions: [first], nextCursor: cursor }))
    .mockResolvedValueOnce(Response.json({ additions: [], nextCursor: next }))
    .mockResolvedValueOnce(Response.json({ additions: [last], nextCursor: null }));
  const result = await client(fetch).additions.list({ by, groups: by.groups, agent: "desk", kind: "rule", state: "live", person: "u1" });
  expect(result).toEqual([first, last]);
  expect(fetch.mock.calls.map(([input, init]) => {
    const url = new URL(String(input));
    expect(url.pathname).toBe("/v1/additions");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + key);
    expect(url.searchParams.getAll("group")).toEqual(["customer:acme", "team:sales"]);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ agent: "desk", kind: "rule", state: "live", person: "u1", by: JSON.stringify(by) });
    return url.searchParams.getAll("cursor");
  })).toEqual([[], [cursor], [next]]);
});

test("list rejects repeats, cycles and malformed cursors before issuing another request", async () => {
  for (const cursors of [[cursor, cursor], [cursor, next, cursor], [""], [" "], ["bad\nvalue"],
    ["bad&group=more"], ["x".repeat(257)], [42], [false], [{}]]) {
    const fetch = vi.fn<typeof globalThis.fetch>();
    for (const nextCursor of cursors) fetch.mockResolvedValueOnce(Response.json({ additions: [], nextCursor }));
    await expect(client(fetch).additions.list({ by })).rejects.toMatchObject({ code: "unexpected_response" });
    expect(fetch).toHaveBeenCalledTimes(cursors.length);
  }
});

test("list refuses duplicate IDs, developer-only metadata and out-of-scope later pages without partial results", async () => {
  const row = { ...addition, id: otherId };
  for (const item of [addition, { ...row, who: by.groups }, { ...row, who: { ...who, team: "elsewhere" } },
    { ...row, state: "proposed" }, { ...row, agent: "other" }, { ...row, kind: "skill" },
    { ...row, problem: "Say which school this person belongs to." }, { ...row, authorId: "private" }, { ...row, text: "private" }]) {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ additions: [addition], nextCursor: cursor }))
      .mockResolvedValueOnce(Response.json({ additions: [item], nextCursor: null }));
    await expect(client(fetch).additions.list({ by, person: "u1", agent: "desk", kind: "rule" }))
      .rejects.toMatchObject({ code: "unexpected_response" });
    expect(fetch).toHaveBeenCalledTimes(2);
  }
});

test("a refused continuation never retries without the cursor or scope", async () => {
  const error = { code: "bad_request", message: "Invalid cursor.", details: key };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ additions: [], nextCursor: cursor }))
    .mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
  await expect(client(fetch).additions.list({ by, groups: by.groups }))
    .rejects.toMatchObject({ code: error.code, message: error.message, status: 400, details: undefined });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(String(fetch.mock.calls[1]![0])).toBe(String(fetch.mock.calls[0]![0]) + "&cursor=" + cursor);
});

test("public refusals keep the server code and sentence without a URL, cause, details or retries", async () => {
  for (const [status, code, message] of [
    [403, "forbidden", 'This needs the "write" permission.'],
    [403, "forbidden", "Only an admin can add this for school."],
    [403, "forbidden", "Only an admin can add this for school, district, and campus."],
    [409, "conflict", "That addition name is already in use."],
    [409, "conflict", "The person's groups have changed."],
    [400, "bad_request", "Choose a district before selecting a school."],
    [403, "forbidden", "Ask a school administrator to make this change."],
    [401, "invalid_api_key", "API key is invalid or revoked."],
    [503, "unavailable", "Cannot return complete addition history."],
    [400, "bad_request", "Say which school this person belongs to."],
    [400, "bad_request", "Say which school and clinic this person belongs to."],
  ] as const) {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ error: { code, message, details: key } }, { status }));
    const db = client(fetch);
    const call = status === 400 ? db.additions.list({ by }) : db.additions.update(addition.id, { by, text: "Private." });
    await expect(call).rejects.toBeInstanceOf(LittleDBError);
    await expect(call).rejects.toMatchObject({ status, code, message });
    await expect(call).rejects.toHaveProperty("details", undefined);
    await expect(call).rejects.not.toHaveProperty("cause");
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});

test("short subject IDs do not suppress ordinary words in public messages", async () => {
  const message = "Choose your school first.";
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
    error: { code: "bad_request", message },
  }, { status: 400 }));
  await expect(client(fetch).additions.list({ by: { user: "u", groups: { school: "s" } } }))
    .rejects.toMatchObject({ status: 400, code: "bad_request", message });
});

test("untrusted diagnostics cannot echo identity, request URL, credentials or private content", async () => {
  for (const message of [
    "Private.", "Only an admin can add this for acme.", "Only an admin can add this for u1.",
    "Only an admin can add this for " + key + ".", origin + "/v1/additions?by=u1", "acme",
    "/v1/additions?group=school%3Asecret", "Try %2Fadditions%3Fby%3Dsecret", "Authorization: Bearer fixture",
    "Not allowed for sales.", "Note: Private.", "Only an admin can add this for school.\nPrivate.", "Only an admin can add this for privatebody.",
  ]) {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message } }, { status: 403 }));
    await expect(client(fetch).additions.update(addition.id, { by, text: "privatebody", note: "Private." })).rejects.toMatchObject({
      status: 403, code: "forbidden", message: "LittleDB additions returned HTTP 403.",
    });
  }
});

test("malformed or non-LittleDB refusals get only the HTTP fallback", async () => {
  const error = { code: "forbidden", message: "Private proxy diagnostic." };
  for (const response of [
    new Response("<html>Private proxy diagnostic.</html>", { status: 403 }),
    new Response(JSON.stringify({ error }), { status: 403 }),
    new Response("{", { status: 403, headers: { "content-type": "application/json" } }),
    ...[
      null, { message: error.message }, { error: { message: error.message } }, { error, proxy: true },
      { error: { ...error, code: "bad_request" } }, { error: { ...error, code: "proxy" } },
      { error: { ...error, message: 42 } }, { error: { ...error, message: "   " } },
    ].map(body => Response.json(body, { status: 403 })),
  ]) {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(response);
    const call = client(fetch).additions.list({ by });
    await expect(call).rejects.toMatchObject({ status: 403, code: "http_403", message: "LittleDB additions returned HTTP 403." });
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});

test("withholds delegated URLs, private filters, authored files and oversized diagnostics", async () => {
  for (const message of [undefined, "Unknown class: private-class", "Read the fixture.", "x".repeat(1501)]) {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async input =>
      Response.json({ error: { code: "bad_request", message: message ?? String(input) } }, { status: 400 }));
    const db = client(fetch);
    const call = message === "Read the fixture." ? db.additions.create(skill) :
      db.additions.list({ by, groups: { school: "private-class" } });
    await expect(call).rejects.toMatchObject({ message: "LittleDB additions returned HTTP 400." });
    expect(fetch).toHaveBeenCalledTimes(1);
  }
});

test("title-only edits preserve the verified actor, distinguish the writer and allow removal", async () => {
  const title = "補購手套 🧤".padEnd(200, "文");
  const shared = { ...addition, who: by.groups, from: "people" };
  const titled = { ...shared, title, by: { person: by.user } };
  const editor = { ...by, user: "editor" };
  const cleared = { ...shared, by: titled.by };
  const edited = { ...titled, by: { person: editor.user }, version: 3, liveVersion: 3 };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ addition: titled }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ addition: titled }))
    .mockResolvedValueOnce(Response.json({ addition: cleared }))
    .mockResolvedValueOnce(Response.json({ addition: edited }));
  const db = client(fetch);
  const input = { by, kind: "rule", name: "check", who: by.groups, title, text: "Synthetic." } as const;
  expect(await db.additions.create(input)).toEqual(titled);
  expect(await db.additions.update(addition.id, { by: editor, title })).toEqual(titled);
  expect(await db.additions.update(addition.id, { by: editor, title: null })).toEqual(cleared);
  expect(await db.additions.update(addition.id, { by: editor, title, text: "New." })).toEqual(edited);
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body))))
    .toEqual([input, { by: editor, title }, { by: editor, title: null }, { by: editor, title, text: "New." }]);
});

test("ignores future response fields without exposing them or accepting malformed known data", async () => {
  const row = { ...addition, who: by.groups, title: "補購手套", from: "people", by: { person: "writer" } };
  const extra = { future: "Private." };
  const newer = { ...row, ...extra, by: { ...row.by, ...extra } };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ additions: [newer], nextCursor: null, ...extra }))
    .mockResolvedValueOnce(Response.json({ addition: { ...detail.addition, ...newer }, versions: [{ number: 1, ...extra }], ...extra }))
    .mockResolvedValueOnce(Response.json({ addition: newer, ...extra }));
  const db = client(fetch);
  expect(await db.additions.list({ by })).toEqual([row]);
  expect(await db.additions.get(addition.id, { by })).toEqual({
    addition: { ...detail.addition, ...row }, versions: [{ number: 1 }],
  });
  expect(await db.additions.update(addition.id, { by, text: "New." })).toEqual(row);
  for (const bad of [{ by: {} }, { by: { person: 2 } }, { title: false }, { title: key }, { id: undefined }, { from: "other" }]) {
    fetch.mockResolvedValueOnce(Response.json({ additions: [{ ...newer, ...bad }], nextCursor: null }));
    await expect(db.additions.list({ by })).rejects.toMatchObject({ code: "unexpected_response" });
  }
});

test("a rule about a server says its words or the tools it hides, and a list says only which server", async () => {
  const row = { ...addition, server: "hr-app" };
  const note = { ...detail, addition: { ...detail.addition, ...row, text: "", hide: ["delete_person"] } };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ addition: row }, { status: 201 }))
    .mockResolvedValueOnce(Response.json({ additions: [row] }))
    .mockResolvedValueOnce(Response.json(note))
    .mockResolvedValueOnce(Response.json({ addition: row }));
  const db = client(fetch);
  const input = { by, kind: "rule", name: "check", server: "hr-app", who, hide: ["delete_person"] } as const;
  expect(await db.additions.create(input)).toEqual(row);
  expect(JSON.parse(String(fetch.mock.calls[0]![1]?.body))).toEqual(input);
  expect(await db.additions.list({ by })).toEqual([row]);
  expect((await db.additions.get(addition.id, { by })).addition).toMatchObject({ server: "hr-app", text: "", hide: ["delete_person"] });
  await db.additions.update(addition.id, { by, hide: [] });
  expect(JSON.parse(String(fetch.mock.calls[3]![1]?.body))).toEqual({ by, hide: [] });
  // @ts-expect-error A rule that says nothing about its server.
  await expect(db.additions.create({ by, kind: "rule", name: "check", server: "hr-app", who })).rejects.toThrow(TypeError);
  // @ts-expect-error Whose tools?
  await expect(db.additions.create({ by, kind: "rule", name: "check", who, text: "a", hide: ["x"] })).rejects.toThrow(TypeError);
  expect(fetch).toHaveBeenCalledTimes(4);
});

test("titles cannot grant authority, bypass strict edits or be reflected in diagnostics", async () => {
  const title = "私密標題";
  const fetch = vi.fn<typeof globalThis.fetch>();
  const db = client(fetch);
  for (const bad of ["", "   ", "line\nbreak", "line\u2028break", "\ud800", "文".repeat(201)]) {
    await expect(db.additions.update(addition.id, { by, title: bad })).rejects.toThrow(TypeError);
  }
  // @ts-expect-error A title-only edit has no content version to annotate.
  await expect(db.additions.update(addition.id, { by, title, note: "Private." })).rejects.toThrow(TypeError);
  // @ts-expect-error Empty updates cannot change an addition.
  await expect(db.additions.update(addition.id, { by })).rejects.toThrow(TypeError);
  // @ts-expect-error The response writer is not a delegated actor.
  await expect(db.additions.update(addition.id, { by: { person: "writer" }, title })).rejects.toThrow(TypeError);
  // @ts-expect-error An update cannot add request fields.
  await expect(db.additions.update(addition.id, { by, title, future: true })).rejects.toThrow(TypeError);
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(Response.json({ error: { code: "forbidden", message: "Denied " + title } }, { status: 403 }));
  await expect(db.additions.update(addition.id, { by, title })).rejects.toMatchObject({
    code: "forbidden", message: "LittleDB additions returned HTTP 403.",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("a better version of a workflow: a list never says what is in it, and its person reads the tries", async () => {
  const { liveVersion: _live, ...row } = { ...addition, kind: "workflow", name: "applicant-report", state: "proposed", from: "reviewer" };
  const workflow = {
    handle: "applicant_report", from: "a".repeat(64), revision: 2, changes: ["It says why somebody is not invited."], id: "applicant.report",
    description: "Reads every CV in a zip.", inputSchema: { type: "object" }, outputSchema: { type: "string" }, tools: ["read_files"],
  };
  const asked = { id: "exp_1", status: "done", error: null, of: "trc_1", traceId: "trc_2", asked: "Who?", before: "Ana.", after: "Ana. Not Max." };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ additions: [row] }))
    .mockResolvedValueOnce(Response.json({ additions: [{ ...row, workflow }] }))
    .mockResolvedValueOnce(Response.json({ addition: { ...row, selectedVersion: 2, workflow }, versions: [{ number: 2 }] }))
    .mockResolvedValueOnce(Response.json({ runs: 1, tries: [{ ...asked, scoring: false, worker: null, checks: [] }] }));
  const { additions } = client(fetch);
  expect(await additions.list({ by, kind: "workflow", state: "proposed" })).toEqual([row]);
  await expect(additions.list({ by, kind: "workflow", state: "proposed" })).rejects.toThrow("invalid addition response");
  expect((await additions.get(row.id, { by })).addition).toEqual({ ...row, selectedVersion: 2, workflow });
  expect(await additions.tries(row.id, { by })).toEqual({ runs: 1, tries: [asked] });
  const last = new URL(String(fetch.mock.lastCall![0]));
  expect([last.pathname, JSON.parse(last.searchParams.get("by")!)]).toEqual([`/v1/additions/${row.id}/tries`, by]);
});
