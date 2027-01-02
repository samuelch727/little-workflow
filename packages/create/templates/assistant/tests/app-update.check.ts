import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { call } from "./app.ts";

const { fileOfApp, newestApp } = await import("../lib/app-update.ts");

// The phone app takes its versions from here. What iOS does with them can only be tried on a device.

const code = "the app itself", hash = createHash("sha256").update(code).digest("base64url");
/** A package with one version of the app, as if it was installed. */
function packed() {
  const folder = mkdtempSync(join(tmpdir(), "pebble-app-"));
  mkdirSync(join(folder, "files"));
  writeFileSync(join(folder, "files", hash), code);
  const copies = [0, 1, 2].map(number => ({ id: `c0de-${number}`, body: `{"id":"c0de-${number}"}`, signature: `signed-${number}` }));
  writeFileSync(join(folder, "updates.json"), JSON.stringify({ "ios-2": { release: "1.4.0", copies } }));
  return relative(join(process.cwd(), "node_modules"), folder);
}
const from = packed();
const ask = (headers: Record<string, string> = {}, query = "", given = from) => newestApp(new Request(`http://pebble.example/api/app/update${query}`, { headers: { "expo-platform": "ios", "expo-runtime-version": "2", ...headers } }), given);

test("the phone app gets the version that came with this Pebble, as it was signed", async () => {
  const answer = ask(), [, edge] = /boundary=(\S+)/u.exec(answer.headers.get("content-type")!)!;
  const [head, body] = (await answer.text()).split(`--${edge}`)[1]!.split("\r\n\r\n");
  assert.deepEqual([answer.status, answer.headers.get("expo-manifest-filters"), body!.trimEnd()], [200, 'release="1.4.0"', '{"id":"c0de-0"}']);
  assert.match(head!, /name="manifest"[^]*expo-signature: sig="signed-0", keyid="main"/u);
});

test("each company's server gives a phone another copy", async () => {
  const given = await Promise.all(["?copy=1", "?copy=2", "?copy=4", "?copy=x", "?copy=-1"].map(async query => /"c0de-(\d)"/u.exec(await ask({}, query).text())![1]));
  assert.deepEqual(given, ["1", "2", "1", "0", "0"]);
});

test("a phone with other native parts, or one where this version doesn't start, stays with what it has", () => {
  const told = (headers: Record<string, string>, query?: string, given?: string) => { const answer = ask(headers, query, given); return [answer.status, answer.headers.get("expo-manifest-filters")]; };
  assert.deepEqual(told({ "expo-runtime-version": "1" }), [204, null]);
  assert.deepEqual(told({ "expo-platform": "android" }), [204, null]);
  assert.deepEqual(told({}, "", "not-there"), [204, null]);
  const failed = { "expo-recent-failed-update-ids": '"c0de-9", "C0DE-1"' };
  assert.deepEqual([told(failed, "?copy=1"), told(failed, "?copy=2")], [[204, 'any="1"'], [200, 'release="1.4.0"']]);
});

test("it hands out the app's files and no others, and nobody has to sign in", async () => {
  assert.equal(await fileOfApp(hash, from).text(), code);
  assert.deepEqual(["../updates", `../files/${hash}`, "x".repeat(43)].map(name => fileOfApp(name, from).status), [404, 404, 404]);
  assert.deepEqual([(await call("GET", "/api/app/update")).status, (await call("GET", `/api/app/update/${"x".repeat(43)}`)).status], [204, 404]);
});
