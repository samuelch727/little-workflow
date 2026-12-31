import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createLittleDB } from "./index.js";

const by = { user: "u1", groups: { customer: "acme" }, roles: ["admin"] };
const id = "add_0123456789abcdefghjkmnpqrs";
const url = "https://calendar.example.test/mcp";
const item = {
  id, kind: "server", name: "calendar", title: "Calendar", who: { customer: "acme" }, state: "live", version: 1, liveVersion: 1,
  agent: null, fixed: false, signIn: "person", connected: false,
};
const request = vi.fn<typeof fetch>();
const db = () => createLittleDB({ url: "https://db.example.test", apiKey: "ldb_synthetic_key" });
const sent = () => {
  const [address, init] = request.mock.lastCall!, at = new URL(String(address));
  return { call: `${init?.method} ${at.pathname}`, by: at.searchParams.get("by"), body: init?.body ? JSON.parse(String(init.body)) : undefined };
};
beforeEach(() => vi.stubGlobal("fetch", request.mockReset()));
afterEach(() => vi.unstubAllGlobals());
const answers = (body: unknown, status = 200) => request.mockResolvedValueOnce(Response.json(body, { status }));

test("an admin adds a server by its address, or one of the project's list by its name", async () => {
  answers({ addition: item }, 201);
  const place = { url, signIn: "person", header: "x-api-key", description: "" } as const;
  expect(await db().additions.create({ by, kind: "server", name: "calendar", title: "Calendar", who: item.who, ...place })).toMatchObject({ signIn: "person", connected: false });
  expect(sent()).toMatchObject({ call: "POST /v1/additions", body: { kind: "server", ...place, by } });
  answers({ addition: { ...item, signIn: "none", connected: undefined } }, 201);
  await db().additions.create({ by, kind: "server", name: "calendar", who: item.who, listed: "calendar" });
  expect(sent().body).toEqual({ by, kind: "server", name: "calendar", who: item.who, listed: "calendar" });
  answers({ addition: item });
  await db().additions.update(id, { by, listed: "calendar" });
  expect(sent()).toMatchObject({ call: `PATCH /v1/additions/${id}`, body: { by, listed: "calendar" } });
  // @ts-expect-error The list says where it is.
  await expect(db().additions.create({ by, kind: "server", name: "calendar", who: item.who, listed: "calendar", url, signIn: "none" })).rejects.toThrow("Invalid addition request");
});

test("a list says who is connected and why a server stays away, but never where it is", async () => {
  const again = { ...item, connected: "again", problem: "Pick a server from the project's list." };
  answers({ additions: [again], nextCursor: null });
  expect(await db().additions.list({ by })).toEqual([again]);
  for (const place of [{ url }, { header: "x-api-key" }]) {
    answers({ additions: [{ ...again, ...place }], nextCursor: null });
    await expect(db().additions.list({ by })).rejects.toMatchObject({ code: "unexpected_response" });
  }
  answers({ addition: { ...item, selectedVersion: 1, url, description: "", listed: "calendar" }, versions: [{ number: 1 }] });
  expect((await db().additions.get(id, { by })).addition).toMatchObject({ url, listed: "calendar" });
});

test("a person signs in on the server's own page and comes back with a code", async () => {
  const started = { url: "https://login.example.test/authorize?state=abc", expiresAt: "2026-12-30T10:10:00.000Z" };
  answers(started);
  expect(await db().additions.signIn(id, { by, returnTo: "https://app.example.test/connected" })).toEqual(started);
  expect(sent()).toMatchObject({ call: `POST /v1/additions/${id}/sign-in`, body: { by, returnTo: "https://app.example.test/connected" } });
  answers({ connected: true });
  expect(await db().additions.finishSignIn(id, { by, code: "ticket" })).toEqual({ connected: true });
  expect(sent()).toMatchObject({ call: `POST /v1/additions/${id}/sign-in/finish`, body: { by, code: "ticket" } });
  answers({ ok: true });
  expect(await db().additions.signOut(id, { by })).toEqual({ ok: true });
  expect(sent()).toMatchObject({ call: `DELETE /v1/additions/${id}/sign-in`, body: { by } });
});

test("a sign-in page is a web page, never another kind of address", async () => {
  for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "calendar:open"]) {
    answers({ url: bad, expiresAt: "2026-12-30T10:10:00.000Z" });
    await expect(db().additions.signIn(id, { by, returnTo: "https://app.example.test/" })).rejects.toMatchObject({ code: "unexpected_response" });
  }
});

test("a key goes in once and comes back in no answer and no error", async () => {
  answers({ connected: true });
  expect(await db().additions.signIn(id, { by, key: "secret-key-123" })).toEqual({ connected: true });
  expect(sent().body).toEqual({ by, key: "secret-key-123" });
  answers({ error: { code: "bad_request", message: "This key secret-key-123 is too short." } }, 400);
  await expect(db().additions.signIn(id, { by, key: "secret-key-123" })).rejects.toThrow(/^(?!.*secret-key-123)/);
  answers({ error: { code: "bad_request", message: "This key is too short or has characters that a key can't have." } }, 400);
  await expect(db().additions.signIn(id, { by, key: "k" })).rejects.toThrow("This key is too short");
});

test("the app asks a server for its tools and reads what people may pick", async () => {
  answers({ ok: true, tools: ["find", "book"] });
  expect(await db().additions.test(id, { by })).toEqual({ ok: true, tools: ["find", "book"] });
  answers({ ok: false, code: "mcp_auth_required" });
  expect(await db().additions.test(id, { by })).toEqual({ ok: false, code: "mcp_auth_required" });
  const policy = { people: "listed", admins: "any", list: [{ name: "calendar", title: "Calendar", url, signIn: "person" }] };
  answers(policy);
  expect(await db().additions.servers({ by })).toEqual(policy);
  expect(sent()).toMatchObject({ call: "GET /v1/additions/servers", by: JSON.stringify(by) });
});

test("nothing is asked without the person", async () => {
  const { additions } = db();
  // @ts-expect-error Who asks?
  await expect(additions.signIn(id, { returnTo: "https://app.example.test/" })).rejects.toThrow("Supply the signed-in person");
  // @ts-expect-error Who asks?
  await expect(additions.signOut(id)).rejects.toThrow("Supply the signed-in person");
  // @ts-expect-error One of the two.
  await expect(additions.signIn(id, { by, key: "k", returnTo: "https://app.example.test/" })).rejects.toThrow("Invalid addition request");
  expect(request).not.toHaveBeenCalled();
});
