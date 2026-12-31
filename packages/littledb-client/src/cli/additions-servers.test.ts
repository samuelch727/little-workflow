import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import * as auth from "./auth.js";
import { main } from "./main.js";
import * as secret from "./read-secret.js";

const config = vi.hoisted(() => ({ home: "" }));
vi.mock("node:os", async (original) => ({ ...await original<typeof import("node:os")>(), homedir: () => config.home }));

const id = "add_0123456789abcdefghjkmnpqrs";
const url = "https://calendar.example.test/mcp";
const item = {
  id, kind: "server", name: "calendar", who: { customer: "acme" }, state: "live", version: 1, liveVersion: 1, agent: null, fixed: false,
  signIn: "shared", connected: false,
};
const calendar = { name: "calendar", title: "Calendar", url, signIn: "person", scopes: ["read"], client: { id: "app", secret: true } };
const policy = { people: "listed", admins: "any", list: [calendar] };
const request = vi.fn<typeof fetch>();
let output = "", notes = "";
const run = (...args: string[]) => main(["additions", ...args]);
const calls = () => request.mock.calls.map(([address, init]) => ({
  call: `${init?.method} ${new URL(String(address)).pathname}${new URL(String(address)).search}`, body: init?.body ? JSON.parse(String(init.body)) : undefined,
}));
const answers = (...bodies: unknown[]) => { for (const body of bodies) request.mockResolvedValueOnce(Response.json(body)); };

beforeEach(async () => {
  config.home = await mkdtemp(join(tmpdir(), "servers-"));
  const dir = join(config.home, ".config", "littledb");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "config.json"), JSON.stringify({ key: "ldbm_synthetic_terminal", url: "https://db.example.test", project: { slug: "pebble" } }));
  for (const name of ["LITTLEDB_URL", "LITTLEDB_PROJECT", "LITTLEDB_SESSION_TOKEN", "LITTLEDB_MANAGEMENT_KEY", "LITTLEDB_API_KEY", "npm_command"]) vi.stubEnv(name, undefined);
  vi.stubGlobal("fetch", request.mockReset());
  output = notes = "";
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => { output += chunk; return true; });
  vi.spyOn(process.stderr, "write").mockImplementation(chunk => { notes += chunk; return true; });
  vi.spyOn(auth, "openBrowser").mockImplementation(() => {});
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(config.home, { recursive: true, force: true });
});

test("a developer adds a server for a group, moves it, and sees where it is", async () => {
  answers({ addition: item });
  await run("add", "server", "calendar", "--url", url, "--sign-in", "shared", "--header", "x-api-key", "--for", "customer=acme");
  expect(calls()).toEqual([{ call: "POST /v1/additions", body: { kind: "server", who: { customer: "acme" }, name: "calendar", url, signIn: "shared", header: "x-api-key" } }]);
  expect(output).toContain("not connected");
  answers({ addition: { ...item, signIn: "person", connected: undefined } });
  await run("add", "server", "calendar", "--listed", "calendar", "--for", "customer=acme");
  expect(calls()[1]!.body).toEqual({ kind: "server", who: { customer: "acme" }, name: "calendar", listed: "calendar" });
  expect(output).toContain("each person signs in");
  answers({ addition: { ...item, signIn: "none", connected: true } });
  await run("set", id, "--url", "https://new.example.test/mcp", "--title", "New");
  expect(calls()[2]).toEqual({ call: `PATCH /v1/additions/${id}`, body: { url: "https://new.example.test/mcp", signIn: "none", title: "New" } });
  output = "";
  answers({ addition: { ...item, connected: "again", selectedVersion: 1, url, header: "x-api-key", description: "Meetings." }, versions: [{ number: 1 }] });
  await run("show", id);
  expect(output).toContain(url);
  expect(output).toContain("sign in again");
  expect(output).toContain("x-api-key");
});

/** The browser, as the server's sign-in page sends it back. */
const back = (address: string) => new Promise<string>((resolve, reject) => {
  get(address, response => { let text = ""; response.on("data", chunk => { text += chunk; }).on("end", () => resolve(text)); }).on("error", reject);
});

test("signing in opens the server's page, waits for the way back and finishes with its code", async () => {
  const page = "https://login.example.test/authorize?state=abc";
  let shown: Promise<string> | undefined;
  answers({ url: page, expiresAt: new Date(Date.now() + 600_000).toISOString() }, { connected: true });
  vi.mocked(auth.openBrowser).mockImplementation(() => {
    const { returnTo } = calls()[0]!.body as { returnTo: string };
    expect(returnTo).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[\w-]{36}$/);
    shown = back(new URL("/other?littledb_sign_in=wrong", returnTo).href).then(text => {
      expect(text).toBe("Not found.");
      return back(`${returnTo}?littledb_sign_in=ticket`);
    });
  });
  await run("sign-in", id, "--json");
  expect(auth.openBrowser).toHaveBeenCalledWith(page);
  expect(calls()[1]).toEqual({ call: `POST /v1/additions/${id}/sign-in/finish`, body: { code: "ticket" } });
  expect(await shown).toContain("Connected.");
  expect(notes).toContain(page);
  expect(JSON.parse(output)).toEqual({ connected: true });
});

test("a refused sign-in and a late one end the command with words", async () => {
  answers({ url: "https://login.example.test/", expiresAt: new Date(Date.now() + 600_000).toISOString() });
  let shown: Promise<string> | undefined;
  vi.mocked(auth.openBrowser).mockImplementationOnce(() => { shown = back(`${(calls()[0]!.body as { returnTo: string }).returnTo}?littledb_sign_in_error=refused`); });
  await expect(run("sign-in", id)).rejects.toThrow("The sign-in was refused");
  expect(await shown).toContain("The terminal says why");
  answers({ url: "https://login.example.test/", expiresAt: new Date(Date.now() - 1).toISOString() });
  await expect(run("sign-in", id)).rejects.toThrow("Nobody signed in");
});

test("a key is typed or piped, and never stands in the command, the answer or an error", async () => {
  await expect(run("sign-in", id, "--key", "secret-key")).rejects.toThrow(/^(?!.*secret-key)/);
  await expect(run("sign-in", id, "--key=secret-key")).rejects.toThrow(/^(?!.*secret-key)/);
  expect(request).not.toHaveBeenCalled();
  vi.spyOn(secret, "readSecret").mockResolvedValue("secret-key");
  answers({ connected: true });
  await run("sign-in", id, "--key");
  expect(calls()).toEqual([{ call: `POST /v1/additions/${id}/sign-in`, body: { key: "secret-key" } }]);
  request.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message: "secret-key is too short." } }, { status: 400 }));
  await expect(run("sign-in", id, "--key")).rejects.toThrow(/^(?!.*secret-key)/);
  expect(output).toBe("Connected.\n");
});

test("signing out takes the shared sign-in, or that of one person with their groups", async () => {
  answers({ ok: true }, { ok: true });
  await run("sign-out", id);
  await run("sign-out", id, "--person", "u1", "--for", "customer=acme");
  expect(calls().map(({ call }) => call)).toEqual([`DELETE /v1/additions/${id}/sign-in`, `DELETE /v1/additions/${id}/sign-in?person=u1&group=customer%3Aacme`]);
  await expect(run("sign-out", id, "--for", "customer=acme")).rejects.toThrow("additions --help");
});

test("a test names the server's tools or what is wrong", async () => {
  answers({ ok: true, tools: ["find", "book"] }, { ok: false, code: "mcp_auth_required" });
  await run("test", id);
  expect(output).toContain("2 tools.\nfind\nbook");
  await run("test", id);
  expect(output).toContain("mcp_auth_required");
});

test("the project's list is shown, extended, changed in its place, and shortened", async () => {
  answers(policy);
  await run("servers");
  expect(output).toContain(`calendar · Calendar · ${url} · sign-in person`);
  answers(policy, policy);
  await run("servers", "allow", "mail", "--url", "https://mail.example.test/mcp", "--sign-in", "person", "--scope", "read", "--scope", "send");
  expect(calls().at(-1)).toEqual({ call: "PUT /v1/additions/servers", body: { list: [calendar, { name: "mail", url: "https://mail.example.test/mcp", signIn: "person", scopes: ["read", "send"] }] } });
  const read = vi.spyOn(secret, "readSecret").mockResolvedValue("client-secret");
  answers(policy, policy);
  await run("servers", "allow", "calendar", "--url", url, "--sign-in", "person", "--client-id", "app", "--client-secret");
  expect(read).toHaveBeenCalledOnce();
  expect(calls().at(-1)!.body).toEqual({ list: [{ name: "calendar", url, signIn: "person", client: { id: "app", secret: "client-secret" } }] });
  answers(policy, { ...policy, list: [] });
  await run("servers", "disallow", "calendar");
  expect(calls().at(-1)!.body).toEqual({ list: [] });
  answers(policy);
  await expect(run("servers", "disallow", "mail")).rejects.toThrow("not in the project's list");
  answers({ ...policy, people: "off" });
  await run("servers", "set", "--people", "off");
  expect(calls().at(-1)!.body).toEqual({ people: "off" });
});

test("mistakes in a command stay on this computer", async () => {
  for (const args of [
    ["add", "server", "calendar"], ["add", "server", "calendar", "--url", url, "--listed", "calendar"], ["add", "server", "calendar", "--listed", "calendar", "--header", "x-key"],
    ["add", "server", "calendar", "--url", url, "--sign-in", "maybe"], ["add", "rule", "tone", "--text", "Hi", "--url", url], ["set", id, "--url", url, "--text", "Hi"],
    ["servers", "allow", "mail"], ["servers", "allow", "mail", "--url", url, "--client-secret"], ["servers", "set"], ["servers", "set", "--people", "some"], ["servers", "drop", "mail"],
    ["test", "../settings"], ["test", id, "--url", url], ["sign-out", id, "--person", "p", "--person", "q"],
  ]) await expect(run(...args), args.join(" ")).rejects.toThrow("additions --help");
  expect(request).not.toHaveBeenCalled();
});
