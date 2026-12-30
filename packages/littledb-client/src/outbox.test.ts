import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExporter } from "./exporter.js";
import { createTransport } from "./http.js";
import { createLittleDB, type LittleDB, type LittleDBOptions } from "./index.js";
import { openDir } from "./outbox.js";
import { redactStrings } from "./redact.js";

type Body = { traces?: { id: string; input?: string }[]; scores?: { value: number }[]; thumbs?: string; revision?: number; id?: string };
type Seen = { method: string; path: string; body: Body };

let dir: string;
let server: Server;
let url: string;
/** Answers a request, or leaves it hanging. */
let answer: (request: Seen) => { status?: number; body: unknown } | "hang";
let seen: Seen[];

const up = ({ path, body }: Seen) => ({ body: path.startsWith("/v1/feedback") ? { traceId: "one", scores: [], removed: 0, ...body } : { traces: 1, spans: 0, scores: 0 } });
const hang = () => "hang" as const;
const signInPage = () => ({ body: "<html>Sign in</html>" });
const blockPage = () => ({ status: 403, body: "<html>Blocked by the network</html>" });
const refused = (status: number, code: string) => () => ({ status, body: { error: { code, message: "no" } } });

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "littledb-dir-"));
  answer = up;
  seen = [];
  server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => { raw += chunk; }).on("end", () => {
      const one = { method: request.method!, path: request.url!, body: (raw === "" ? {} : JSON.parse(raw)) as Body };
      const reply = answer(one);
      if (reply === "hang") return;
      seen.push(one);
      response.statusCode = reply.status ?? 200;
      response.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(() => {
  vi.useRealTimers();
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const client = (options: Partial<LittleDBOptions> = {}): LittleDB =>
  createLittleDB({ url, apiKey: "ldb_test", dir, flushTimeoutMs: 150, onError: () => {}, ...options });
const trace = (id: string, more = {}) => ({ traces: [{ id, startTime: "2026-12-26T00:00:00Z", ...more }] });
const list = (folder: string) => { try { return readdirSync(folder).sort(); } catch { return []; } };
/** Every waiting request, oldest first in its folder. */
const waiting = () => list(join(dir, "unsent")).flatMap((name) => list(join(dir, "unsent", name)).filter((file) => file.endsWith(".json")).map((file) => join(dir, "unsent", name, file)));
const sent = () => seen.map(({ path, body }) => [path, body.traces?.map((one) => one.id).join() ?? body.thumbs]);
const seconds = async (work: Promise<unknown>) => { const from = performance.now(); await work; return (performance.now() - from) / 1_000; };

/** Leaves these runs waiting, one request each. */
async function leave(ids: string[], options: Partial<LittleDBOptions> = {}): Promise<void> {
  answer = hang;
  const db = client({ maxBatch: 1, ...options });
  db.ingest({ traces: ids.map((id) => trace(id).traces[0]!) });
  await db.shutdown();
  answer = up;
}

describe("what LittleDB did not take", () => {
  it.each([["a hang", hang], ["a sign-in page", signInPage], ["a block page", blockPage]] as const)("waits on disk after %s, and the next process sends it in order", async (_, away) => {
    answer = away;
    const first = client({ timeoutMs: 300 });
    first.ingest(trace("one"));
    expect(await first.feedback({ traceId: "one", thumbs: "up" })).toEqual({ traceId: "one", scores: [], waiting: true });
    expect(await seconds(first.shutdown())).toBeLessThan(1);
    expect(first.stats()).toEqual({ queued: 0, sent: 0, dropped: 0, saved: 1 });
    expect(waiting()).toHaveLength(2);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toBe("*\n");
    for (const file of waiting()) expect(statSync(file).mode & 0o077).toBe(0);
    expect(statSync(join(dir, "unsent")).mode & 0o077).toBe(0);

    answer = up;
    seen = [];
    const second = client();
    second.ingest(trace("two"));
    await second.shutdown();
    expect(waiting()).toEqual([]);
    // Feedback last: LittleDB refuses feedback with a session until the run it names is there.
    expect(sent()).toEqual([["/v1/ingest", "one"], ["/v1/ingest", "two"], ["/v1/feedback", "up"]]);
    expect(seen[2]!.body).toMatchObject({ id: expect.stringMatching(/^fb_/u), revision: expect.any(Number) });
  }, 15_000);

  it("is sent by a process that has nothing of its own to send", async () => {
    await leave(["one", "two"]);
    await client().shutdown();
    expect(sent()).toEqual([["/v1/ingest", "one"], ["/v1/ingest", "two"]]);
    expect(waiting()).toEqual([]);
  });

  it("goes before newer runs of the same process, so an older version never lands on a newer one", async () => {
    // No short time limits here: LittleDB is back for the second half, and a busy machine answers slowly.
    answer = blockPage;
    const db = client({ flushTimeoutMs: 10_000 });
    const score = { traceId: "one", name: "quality" };
    db.score({ ...score, value: 0 });
    await vi.waitFor(() => expect(waiting()).toHaveLength(1), { timeout: 15_000, interval: 20 });
    answer = up;
    seen = [];
    db.score({ ...score, value: 1 });
    await db.shutdown();
    expect(seen.map(({ body }) => body.scores?.[0]?.value)).toEqual([0, 1]);
  }, 20_000);

  it("is dropped with one warning, after the same wait, when there is no dir", async () => {
    answer = hang;
    const onError = vi.fn();
    const db = client({ dir: undefined, onError, maxBatch: 1 });
    db.ingest({ traces: [...trace("one").traces, ...trace("two").traces] });
    expect(await seconds(db.shutdown())).toBeLessThan(1);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code: "timeout" }), expect.objectContaining({ operation: "ingest", dropped: 2 }));
    expect(db.stats()).toEqual({ queued: 0, sent: 0, dropped: 2 });
    expect(list(dir)).toEqual([]);
  });

  it("is said once per outage, with the count and the folder", async () => {
    const onError = vi.fn();
    answer = hang;
    const db = client({ onError, maxBatch: 1, timeoutMs: 20 });
    db.ingest({ traces: [...trace("one").traces, ...trace("two").traces] });
    await db.feedback({ traceId: "one", thumbs: "up" });
    await db.shutdown();
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), { operation: "unsent" });
    const { message } = onError.mock.calls[0]![0] as Error;
    expect(message).toMatch(/LittleDB did not take \d requests?/u);
    expect(message).toContain(join(dir, "unsent"));
  });

  it("is dropped with the reason when LittleDB refuses it, but a key it doesn't know deletes nothing", async () => {
    await leave(["one"]);
    answer = refused(401, "invalid_api_key");
    await client().shutdown();
    expect(waiting()).toHaveLength(1);

    const onError = vi.fn();
    answer = refused(400, "bad_request");
    await client({ onError }).shutdown();
    expect(waiting()).toEqual([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 400 }), { operation: "unsent" });
  });

  it("is the redacted request, never the raw one", async () => {
    answer = hang;
    const db = client({ timeoutMs: 300, redact: redactStrings((text) => text.replaceAll("A123456789", "[id]")) });
    db.ingest(trace("one", { input: "My number is A123456789" }));
    await db.feedback({ traceId: "one", thumbs: "down", comment: "A123456789 is wrong" });
    await db.shutdown();
    const saved = waiting().map((file) => readFileSync(file, "utf8"));
    expect(saved).toHaveLength(2);
    expect(saved.join()).toContain("[id]");
    expect(saved.join()).not.toContain("A123456789");
  }, 15_000);

  it("can't be saved in a folder that can't be written, and the app still answers", async () => {
    const file = join(dir, "a-file");
    writeFileSync(file, "");
    answer = hang;
    const onError = vi.fn();
    const db = client({ dir: join(file, "dir"), onError, timeoutMs: 300, resolveTimeoutMs: 100 });
    expect(await db.resolve({ kind: "harness", slug: "a", bootstrap: { system: "mine" } })).toMatchObject({ fallback: "bootstrap", content: { system: "mine" } });
    db.ingest(trace("one"));
    await db.shutdown();
    expect(db.stats()).toMatchObject({ dropped: 1, saved: 0 });
    expect(onError).toHaveBeenCalledWith(expect.anything(), { operation: "dir" });
    await expect(db.feedback({ traceId: "one", thumbs: "up" })).rejects.toMatchObject({ code: "timeout" });
  }, 15_000);
});

describe("how long it waits", () => {
  it("doesn't cut a slow server that keeps accepting batches", async () => {
    server.removeAllListeners("request");
    server.on("request", (request, response) => { request.resume().on("end", () => setTimeout(() => response.end("{}"), 300)); });
    const db = client({ dir: undefined, maxBatch: 1, flushTimeoutMs: 500 });
    db.ingest({ traces: ["1", "2", "3", "4"].map((id) => trace(id).traces[0]!) });
    expect(await seconds(db.shutdown())).toBeGreaterThan(1.1);
    expect(db.stats()).toEqual({ queued: 0, sent: 4, dropped: 0 });
  });

  it("starts the clock again only for an accepted batch, not for another flush", async () => {
    answer = hang;
    const db = client({ dir: undefined, flushTimeoutMs: 300 });
    db.ingest(trace("one"));
    const first = seconds(db.flush());
    await new Promise((resolve) => setTimeout(resolve, 200));
    void db.flush();
    expect(await first).toBeLessThan(0.45);
    await db.shutdown();
  });

  it("keeps a flush from waiting on a hang and still sends the batch later", async () => {
    answer = hang;
    const db = client({ dir: undefined, timeoutMs: 300 });
    db.ingest(trace("one"));
    expect(await seconds(db.flush())).toBeLessThan(0.28);
    expect(db.stats()).toMatchObject({ sent: 0, dropped: 0 });
    answer = up;
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 4_000 });
    await db.shutdown();
  });

  it("ends the process, also while the client waits to try again", async () => {
    // Refused at once, so the exporter sits in its retry delay when the wait ends.
    const script = `
      const { createLittleDB } = await import(${JSON.stringify(new URL("../dist/index.js", import.meta.url).href)});
      const db = createLittleDB({ url: "http://127.0.0.1:9", apiKey: "ldb_test", flushTimeoutMs: 1000, onError() {} });
      db.ingest({ traces: [{ id: "one", startTime: 0 }] });
      const from = performance.now();
      await db.shutdown();
      process.on("exit", () => console.log(performance.now() - from));`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script]);
    expect(Number(stdout)).toBeLessThan(1_500);
  }, 15_000);
});

describe("who needs a run to be in LittleDB", () => {
  const claim = { runId: "run", experimentId: "exp", traceId: "one", tools: "live", attempt: 1, repetition: 1, leaseUntil: "2099-01-01T00:00:00Z", subject: null, version: null, item: null };
  const claims = (ingest: () => ReturnType<typeof answer>) => (request: Seen) =>
    request.path === "/v1/worker/claim" ? { body: { runs: [claim] } } : request.path === "/v1/ingest" ? ingest() : { body: { ok: true } };

  it("an eval worker doesn't complete a run whose trace only waits on disk", async () => {
    answer = claims(refused(503, "unavailable"));
    vi.spyOn(Math, "random").mockReturnValue(0);
    const onError = vi.fn();
    const db = client({ onError });
    const worker = db.evalWorker({ subjects: ["harness:a"], run: async () => { db.ingest(trace("one")); return { output: "x" }; } });
    expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 0, failed: 1 });
    expect(waiting()).toHaveLength(1);
    expect(seen.some(({ path }) => path.endsWith("/complete"))).toBe(false);
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/waits on disk/u) }), { operation: "worker.run" });
    // All five attempts, as without a dir: this wait has no limit of its own.
    expect(seen.filter(({ path }) => path === "/v1/ingest")).toHaveLength(5);

    answer = claims(() => ({ body: {} }));
    expect(await worker.runOnce()).toEqual({ claimed: 1, completed: 1, failed: 0 });
    vi.restoreAllMocks();
  }, 20_000);

  it("feedback for a session fails while the session's run waits, and never counts as waiting itself", async () => {
    await leave(["one"]);
    answer = ({ path }) => path === "/v1/ingest" ? signInPage() : { body: { traceId: "older", scores: [] } };
    vi.spyOn(Math, "random").mockReturnValue(0);
    await expect(client().feedback({ sessionId: "s", thumbs: "up" })).rejects.toMatchObject({ status: 0, message: expect.stringMatching(/latest run/u) });
    expect(seen.some(({ path }) => path === "/v1/feedback")).toBe(false);
    vi.restoreAllMocks();
  }, 20_000);

  it("the browser's feedback is answered 202 while it only waits", async () => {
    answer = signInPage;
    const handler = client().feedbackHandler({ authorize: () => ({ userId: "u" }) });
    const post = () => handler(new Request("http://app.test/feedback", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ traceId: "one", thumbs: "up" }) }));
    const response = await post();
    expect([response.status, await response.json()]).toEqual([202, { traceId: "one", scores: [], waiting: true }]);
    answer = up;
    expect((await post()).status).toBe(201);
  });
});

describe("feedback in order", () => {
  it("carries the time of each change, a retraction too, so one that waited can't undo a newer one", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000 });
    answer = signInPage;
    const db = client();
    expect(await db.feedback({ traceId: "one", id: "fb", thumbs: "up" })).toMatchObject({ waiting: true });
    answer = up;
    await db.retractFeedback("fb");
    expect(await db.feedback({ traceId: "one", id: "fb", thumbs: "down", revision: 7 })).toMatchObject({ revision: 7 });
    await db.shutdown();
    // The late one is older than the retraction, so LittleDB answers it with `stale`.
    expect(seen.slice(1).map(({ method, path, body }) => [method, path, body.revision])).toEqual([
      ["DELETE", "/v1/feedback/fb?revision=1001", undefined], ["POST", "/v1/feedback", 7], ["POST", "/v1/feedback", 1_000],
    ]);
  });

  it("is sent exactly as given without a dir", async () => {
    const db = client({ dir: undefined });
    await db.feedback({ traceId: "one", id: "fb", thumbs: "up" });
    await db.retractFeedback("fb");
    expect(seen.map(({ method, path, body }) => [method, path, body])).toEqual([
      ["POST", "/v1/feedback", { traceId: "one", id: "fb", thumbs: "up" }], ["DELETE", "/v1/feedback/fb", {}],
    ]);
    answer = refused(503, "unavailable");
    await expect(db.feedback({ traceId: "one", thumbs: "up" })).rejects.toMatchObject({ status: 503 });
  });
});

describe("a folder in use elsewhere", () => {
  it.each([["another key", () => ({ apiKey: "ldb_other" })], ["another address", () => ({ url: url.replace("127.0.0.1", "localhost") })]])("neither sends nor deletes what waits for %s, and says so once", async (_, other) => {
    await leave(["theirs"]);
    const before = waiting();
    const onError = vi.fn();
    const db = client({ onError, ...other() });
    for (const id of ["a", "b"]) {
      db.ingest(trace(id));
      await db.flush();
    }
    await db.shutdown();
    expect(sent()).toEqual([["/v1/ingest", "a"], ["/v1/ingest", "b"]]);
    expect(waiting()).toEqual(before);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining(join(dir, "unsent")) }), { operation: "unsent.other" });

    await client().shutdown();
    expect(sent().at(-1)).toEqual(["/v1/ingest", "theirs"]);
  });

  it("holds no key", async () => {
    const apiKey = "ldb_3Gz0kq9VtYb7RmWc5XeLh2Sd8NfJ1uPa";
    await leave(["one"], { apiKey });
    const everything = [...list(dir), ...list(join(dir, "unsent")), ...waiting(), ...waiting().map((file) => readFileSync(file, "utf8"))].join("\n");
    for (let at = 4; at + 6 <= apiKey.length; at += 1) expect(everything).not.toContain(apiKey.slice(at, at + 6));
  });

  it("never runs another project's last live version", async () => {
    answer = () => ({ body: { subjectId: "s", versionId: "v", number: 1, status: "approved", mode: "live", channel: "production", content: { system: "theirs" } } });
    const theirs = client();
    await theirs.resolve({ kind: "harness", slug: "a" });
    await theirs.shutdown();
    const input = { kind: "harness", slug: "a", bootstrap: { system: "mine" } } as const;
    const mine = client({ apiKey: "ldb_other" });
    await mine.resolve({ ...input, slug: "b" });
    await mine.shutdown();
    answer = signInPage;
    expect(await client({ apiKey: "ldb_other" }).resolve(input)).toMatchObject({ fallback: "bootstrap", content: { system: "mine" } });
    expect(await client().resolve(input)).toMatchObject({ fallback: "last_known", content: { system: "theirs" } });
  });

  it("has one sender at a time: a second process puts its runs behind and leaves the sending to the first", async () => {
    await leave(["one", "two"]);
    const held: (() => void)[] = [];
    server.removeAllListeners("request");
    server.on("request", (request, response) => {
      let raw = "";
      request.on("data", (chunk) => { raw += chunk; }).on("end", () => {
        seen.push({ method: "POST", path: request.url!, body: JSON.parse(raw) as Body });
        held.push(() => response.end("{}"));
      });
    });
    const first = client({ flushTimeoutMs: 5_000 }).shutdown();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    const second = client();
    second.ingest(trace("three"));
    await second.shutdown();
    expect(second.stats()).toEqual({ queued: 0, sent: 0, dropped: 0, saved: 1 });
    expect(seen).toHaveLength(1);
    for (let n = 0; n < 3; n += 1) {
      await vi.waitFor(() => expect(held).toHaveLength(n + 1));
      held[n]!();
    }
    await first;
    expect(sent()).toEqual([["/v1/ingest", "one"], ["/v1/ingest", "two"], ["/v1/ingest", "three"]]);
    expect(waiting()).toEqual([]);
  });

  it("takes over from a sender that died", async () => {
    await leave(["one"]);
    const mark = join(waiting()[0]!, "..", "sending");
    writeFileSync(mark, "");
    await client().shutdown();
    expect(waiting()).toHaveLength(1);
    utimesSync(mark, new Date(0), new Date(0));
    await client().shutdown();
    expect(waiting()).toEqual([]);
    expect(existsSync(mark)).toBe(false);
  });

  it("goes on past a file that is no longer JSON", async () => {
    await leave(["one", "two"]);
    writeFileSync(waiting()[0]!, "{");
    await client().shutdown();
    expect(sent()).toEqual([["/v1/ingest", "two"]]);
    expect(waiting()).toEqual([]);
  });
});

describe("erasing a person", () => {
  it("sends what waits before LittleDB erases, so nothing arrives after", async () => {
    await leave(["one"]);
    const db = client();
    answer = ({ method }) => method === "DELETE" ? { body: { chats: 0, traces: 1 } } : { body: {} };
    expect(await db.chats.deleteUser("u")).toEqual({ chats: 0, traces: 1 });
    expect(seen.map(({ method, path }) => [method, path])).toEqual([["POST", "/v1/ingest"], ["DELETE", "/v1/chats?user=u"]]);
    expect(waiting()).toEqual([]);
  });

  it("erases nothing while something still waits", async () => {
    await leave(["one"]);
    answer = ({ method }) => method === "DELETE" ? { body: { chats: 0, traces: 0 } } : refused(401, "invalid_api_key")();
    await expect(client().chats.deleteUser("u")).rejects.toMatchObject({ code: "unsent" });
    expect(seen.some(({ method }) => method === "DELETE")).toBe(false);
  });
});

describe("the option", () => {
  it("takes no lastKnownFile, and names dir and what it keeps", () => {
    expect(() => createLittleDB({ url, apiKey: "ldb_test", lastKnownFile: "x.json" } as LittleDBOptions)).toThrow(/dir.*unsent chats/u);
    expect(() => client({ dir: "" })).toThrow(/dir/u);
  });

  it("loads the file system only when it is set", async () => {
    vi.resetModules();
    const load = vi.fn();
    vi.doMock("./outbox.js", () => { load(); throw new Error("There is no file system here."); });
    const onError = vi.fn();
    const { createLittleDB: create } = await import("./client.js");
    const without = create({ url, apiKey: "ldb_test", onError });
    without.ingest(trace("one"));
    await without.shutdown();
    expect(load).not.toHaveBeenCalled();
    const withDir = create({ url, apiKey: "ldb_test", dir, onError });
    withDir.ingest(trace("two"));
    await withDir.shutdown();
    expect(sent()).toEqual([["/v1/ingest", "one"], ["/v1/ingest", "two"]]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.anything(), { operation: "dir" });
    vi.doUnmock("./outbox.js");
    vi.resetModules();
  });

  it("writes nothing that a clock set back could put in the wrong order", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 5_000 });
    const { outbox } = await openDir(dir, { url, apiKey: "ldb_test" }, () => {});
    outbox.save({ path: "/ingest", body: 1 });
    vi.setSystemTime(1_000);
    outbox.save({ path: "/ingest", body: 2 });
    expect(waiting().map((file) => JSON.parse(readFileSync(file, "utf8")))).toEqual([1, 2]);
  });

  it("goes on when the folder of waiting requests is not a folder", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "unsent"), "");
    const onError = vi.fn();
    const { outbox } = await openDir(dir, { url, apiKey: "ldb_test" }, onError);
    const exporter = createExporter({ transport: createTransport({ url, apiKey: "ldb_test" }), onError, outbox: Promise.resolve(outbox) });
    exporter.enqueue(trace("one"));
    await exporter.flush();
    expect(exporter.stats()).toMatchObject({ sent: 1, dropped: 0 });
  });
});
