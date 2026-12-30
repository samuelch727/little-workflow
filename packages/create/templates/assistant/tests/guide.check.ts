import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before, beforeEach } from "node:test";
import { call, connect, cookieOf, member } from "./app.ts";

// LittleDB, as far as the setup guide needs it. It keeps what the app tells it.
type Known = { home: string; steps: number; done: number[]; next: number | null; ended: boolean; trace: string | null; fix: null };
const fresh = (): Known => ({ home: "https://littledb.example/pebble/mine", steps: 12, done: [1, 2, 3], next: 4, ended: false, trace: null, fix: null });
let known: Known | null, down: boolean, asked: string[];
const littledb = createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; }).on("end", () => {
    if (request.url !== "/v1/guide") return void response.writeHead(500).end();
    asked.push(`${request.method} ${body}`.trim());
    const answer = (status: number, value: object) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (down) return answer(500, {});
    if (!known) return answer(404, {});
    if (request.method === "GET") return answer(200, { guide: known });
    assert.equal(request.headers.authorization, "Bearer ldb_test");
    const { done = [], ...said } = JSON.parse(body) as { done?: number[] };
    known.done = [...new Set([...known.done, ...done])].sort((a, b) => a - b);
    known.next = [4, 5, 6, 7, 8, 9, 10, 11, 12].find(step => !known!.done.includes(step)) ?? null;
    Object.assign(known, said);
    answer(200, { ok: true });
  });
});

let admin = "", url = "";
const connected = (t: Parameters<typeof connect>[0]) => connect(t, { LITTLEDB_URL: url, LITTLEDB_API_KEY: "ldb_test", NEXT_PUBLIC_AGENT_URL: `${url}/c/lc_test` });
const guide = async (method = "GET", body?: object) => {
  const response = await call(method, "/api/guide", { cookie: admin, body });
  return { status: response.status, ...await response.json() as { message?: string; guide?: Known & { practice: { running: boolean; finished: number; of: number; problem?: string } } | null } };
};
before(async () => {
  await new Promise<void>(resolve => littledb.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(littledb.address() as AddressInfo).port}`;
  admin = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@pebble-bikes.example", password: "wheels and gears" } }));
});
after(() => { littledb.close(); });
beforeEach(() => {
  [known, down, asked] = [fresh(), false, []];
  // What the app learned about another project.
  delete (globalThis as { guide?: { none?: boolean } }).guide?.none;
});

test("the setup guide goes on in the app once the first account is there", async t => {
  connected(t);
  const { guide: found } = await guide();
  assert.deepEqual([found!.done, found!.next, found!.practice], [[1, 2, 3, 4], 5, { running: false, finished: 0, of: 26 }]);
  assert.deepEqual(asked, ["GET", 'POST {"done":[4]}', "GET"]);
  assert.equal((await guide("POST", { done: [5] })).guide!.next, 6);
  assert.equal((await guide("POST", { ended: true })).guide!.ended, true);
});

test("only an admin on the computer that runs the app has the guide", async t => {
  assert.equal((await guide()).guide, null, "without LittleDB");
  connected(t);
  const tao = await member(admin, "Tao");
  assert.equal((await call("GET", "/api/guide", { cookie: tao.cookie })).status, 403);
  Object.assign(process.env, { NODE_ENV: "production" });
  t.after(() => { delete (process.env as Record<string, string | undefined>).NODE_ENV; });
  assert.equal((await guide()).guide, null, "on a server");
  assert.deepEqual(asked, []);
});

test("without a guide in the project, or after its end, the app asks LittleDB once", async t => {
  connected(t);
  known = null;
  assert.equal((await guide()).guide, null);
  assert.equal((await guide()).guide, null);
  assert.deepEqual(asked, ["GET"]);
});

test("a click that LittleDB did not hear says so", async t => {
  connected(t);
  down = true;
  assert.deepEqual(await guide("POST", { done: [5] }), { status: 502, message: "LittleDB did not answer. Try again." });
  down = false;
  assert.equal((await guide("POST", { done: [4, 5] })).guide!.next, 6);
});

test("the answer that the person complains about is the one LittleDB shows them", async t => {
  connected(t);
  const { noteComplaint } = await import("../lib/guide.ts");
  await noteComplaint("lh_early", false);
  assert.equal(known!.trace, null, "before its step");
  Object.assign(known!, { done: [1, 2, 3, 4, 5], next: 6 });
  await noteComplaint("lh_first", false);
  assert.deepEqual([known!.trace, known!.next], ["lh_first", 6], "the words are still to come");
  await noteComplaint("lh_first", true);
  assert.deepEqual([known!.trace, known!.next], ["lh_first", 7]);
  await noteComplaint("lh_later", true);
  assert.equal(known!.trace, "lh_first");
  down = true;
  await noteComplaint("lh_unheard", true); // The complaint itself was saved, so this is no error.
});

test("practice that breaks off says why, and can go on", async t => {
  connected(t);
  const { practice } = (await guide("POST", { practice: "start", done: [9] })).guide!;
  assert.deepEqual(practice, { running: true, finished: 0, of: 26 });
  let now = practice;
  while (now.running) {
    await new Promise(resolve => setTimeout(resolve, 100));
    now = (await guide()).guide!.practice;
  }
  assert.match(now.problem!, /^Practice scenario [\w-]+ could not play the scenario\.$/u);
  assert.equal((await guide("POST", { practice: "start" })).guide!.practice.running, true);
});
