import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";

const bin = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const key = "ldbm_synthetic_trace_files";
const project = "fixture";
const tracePath = "/v1/traces/tr_8f2c";
const agentsPath = "/v1/agents/support/users/person%2Ftest/chats/chat%3Ftest/files";
const downloadPath = (sha256: string) => `${agentsPath}/${sha256}?scope=any`;
const trace = { trace: { harness: "support", userId: "person/test", sessionId: "chat?test" } };
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/nZkAAAAASUVORK5CYII=", "base64");
const photo = { sha256: digest(png), mediaType: "image/png", filename: "photo.png", bytes: png.length, available: true };
const unavailable = { sha256: digest(Buffer.from("synthetic unavailable PDF")), mediaType: "application/pdf", available: false };
const listing = { files: [photo, unavailable] };
const usage = "traces files <traceId> [--out <dir>] [--json] [--project <slug>]";
const heading = "SHA256\tTYPE\tNAME\tBYTES\tAVAILABLE\n";
const closed: (() => Promise<void>)[] = [];
const requests: { service: string; path: string; method: string; authorization: string | undefined; project: string | string[] | undefined }[] = [];
let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "littledb-trace-files-"));
});
afterEach(async () => {
  await Promise.all(closed.splice(0).map(close => close()));
  await rm(folder, { recursive: true, force: true });
  requests.length = 0;
});

function json(response: ServerResponse, data: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
}

async function server(service: string, reply: (path: string, response: ServerResponse) => void) {
  const http = createServer((request, response) => {
    const path = request.url!;
    requests.push({ service, path, method: request.method!, authorization: request.headers.authorization, project: request.headers["x-littledb-project"] });
    reply(path, response);
  });
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  closed.push(() => new Promise<void>(resolve => http.close(() => resolve())));
  return `http://127.0.0.1:${(http.address() as { port: number }).port}`;
}

async function signIn(url: string, agentsUrl?: string) {
  const config = join(folder, ".config", "littledb");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.json"), JSON.stringify({ url, agentsUrl, key, project: { slug: project } }));
}

function cli(args: string[], env: NodeJS.ProcessEnv = {}) {
  return promisify(execFile)(process.execPath, [bin, ...args], { cwd: folder, env: { HOME: folder, ...env } });
}

function files(...args: string[]) {
  return cli(["traces", "files", "tr_8f2c", ...args]);
}

function expected(service: string, path: string, selected = project) {
  return { service, path, method: "GET", authorization: `Bearer ${key}`, project: selected };
}

async function controlFor(body: unknown) {
  return server("control", (path, response) => {
    if (path === `${tracePath}/files`) json(response, body);
    else if (path === tracePath) json(response, trace);
    else json(response, { error: "Unexpected control route." }, 404);
  });
}

test("lists files with project read access and preserves unrecognized JSON fields", async () => {
  const extra = { nextField: ["future"], files: [{ ...photo, extraFileField: true }, unavailable] };
  const encoded = "/v1/traces/fixture%2Ftrace%3F%23/files";
  const control = await server("control", (path, response) => {
    if (path === `${tracePath}/files`) json(response, listing);
    else if (path === encoded) json(response, extra);
    else json(response, { files: [] });
  });
  await signIn(control);

  expect(await files()).toEqual({ stdout: heading + `${photo.sha256}\timage/png\tphoto.png\t${png.length}\tyes\n${unavailable.sha256}\tapplication/pdf\t—\t—\tno\n`, stderr: "" });
  expect(await cli(["traces", "files", "fixture/trace?#", "--project", "selected", "--json"])).toEqual({ stdout: JSON.stringify(extra, null, 2) + "\n", stderr: "" });
  expect((await cli(["traces", "files", "empty"])).stdout).toBe("This trace names no chat files.\n");
  expect(requests).toEqual([expected("control", `${tracePath}/files`), expected("control", encoded, "selected"), expected("control", "/v1/traces/empty/files")]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([403, 503])("reports the control plane message on %i without contacting Agents", async (status) => {
  const control = await server("control", (_path, response) => json(response, { error: { message: "Trace files are unavailable here." } }, status));
  await signIn(control);
  await expect(files("--out", "evidence")).rejects.toMatchObject({ code: 1, stdout: "", stderr: `Error: LittleDB ${status}: Trace files are unavailable here.\n` });
  expect(requests).toEqual([expected("control", `${tracePath}/files`)]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("saves available bytes with the same bearer and the selected project, and replaces an existing file", async () => {
  const control = await controlFor(listing);
  const agents = await server("agents", (_path, response) => response.end(png));
  await signIn(control, agents);
  const path = `evidence/${photo.sha256}.png`;
  const fetches = [expected("control", `${tracePath}/files`, "selected"), expected("control", tracePath, "selected"), expected("agents", downloadPath(photo.sha256), "selected")];

  expect(await files("--out", "./evidence", "--project", "selected")).toEqual({ stdout: `${path}\tphoto.png\n${unavailable.sha256}\t—\tnot available\n`, stderr: "" });
  expect(await readFile(join(folder, path))).toEqual(png);
  expect(requests).toEqual(fetches);
  await writeFile(join(folder, path), "stale file");
  expect(await files("--out", "./evidence", "--project", "selected", "--json")).toEqual({
    stdout: JSON.stringify({ files: [{ ...photo, path }, unavailable] }, null, 2) + "\n", stderr: "",
  });
  expect(await readFile(join(folder, path))).toEqual(png);
  expect(await readdir(join(folder, "evidence"))).toEqual([`${photo.sha256}.png`]);
  expect(requests).toEqual([...fetches, ...fetches]);
  expect(requests.every(request => !request.path.includes(key))).toBe(true);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("uses .bin for an unknown media type and escapes the uploaded name in both human outputs", async () => {
  const contents = Buffer.from("synthetic bytes");
  const entry = { sha256: digest(contents), mediaType: "application/unknown", filename: "../../outside\t\n\u001b", available: true };
  const control = await controlFor({ files: [entry] });
  const agents = await server("agents", (_path, response) => response.end(contents));
  await signIn(control, agents);
  expect((await files()).stdout).toBe(heading + `${entry.sha256}\tapplication/unknown\t../../outside\\t\\n\\u001b\t—\tyes\n`);
  const basename = `${entry.sha256}.bin`;
  expect((await files("--out", "evidence")).stdout).toBe(`evidence/${basename}\t../../outside\\t\\n\\u001b\n`);
  expect(await readdir(folder)).toEqual([".config", "evidence"]);
  expect(await readdir(join(folder, "evidence"))).toEqual([basename]);
  expect(await readFile(join(folder, "evidence", basename))).toEqual(contents);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("saves a file that has no type of its own with the ending of its name", async () => {
  const contents = Buffer.from("PK synthetic");
  const entry = { sha256: digest(contents), mediaType: "application/octet-stream", filename: "報表.ZIP", available: true };
  const control = await controlFor({ files: [entry] });
  await signIn(control, await server("agents", (_path, response) => response.end(contents)));
  await files("--out", "evidence");
  expect(await readdir(join(folder, "evidence"))).toEqual([`${entry.sha256}.zip`]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("rejects malformed digests, failed verification and denied downloads while saving the remaining entry", async () => {
  const malformed = { ...photo, sha256: "../outside" };
  const newline = { ...photo, sha256: `${photo.sha256}\n` };
  const denied = { ...photo, sha256: digest(Buffer.from("denied")) };
  const bad = { ...photo, sha256: digest(Buffer.from("expected")) };
  const body = { files: [malformed, newline, denied, bad, photo], future: true };
  const control = await controlFor(body);
  const agents = await server("agents", (path, response) => {
    if (path === downloadPath(denied.sha256)) json(response, { error: `Chat history permission required for ${key}.` }, 403);
    else if (path === downloadPath(bad.sha256)) response.end("different bytes");
    else response.end(png);
  });
  await signIn(control, agents);

  const path = `evidence/${photo.sha256}.png`;
  await expect(files("--out", "evidence", "--json")).rejects.toMatchObject({
    code: 1, stdout: JSON.stringify({ ...body, files: [...body.files.slice(0, -1), { ...photo, path }] }, null, 2) + "\n",
    stderr: `../outside\tphoto.png\tLittleDB returned an invalid SHA-256 digest.\n` +
      `${photo.sha256}\\n\tphoto.png\tLittleDB returned an invalid SHA-256 digest.\n` +
      `${denied.sha256}\tphoto.png\tAgents service 403: Chat history permission required for [redacted].\n` +
      `${bad.sha256}\tphoto.png\tThe agents service returned other bytes than the trace names.\n` +
      "Error: Some trace files could not be saved.\n",
  });
  expect(await readdir(join(folder, "evidence"))).toEqual([`${photo.sha256}.png`]);
  expect(await readFile(join(folder, path))).toEqual(png);
  expect(requests).toEqual([
    expected("control", `${tracePath}/files`), expected("control", tracePath),
    ...[denied, bad, photo].map(file => expected("agents", downloadPath(file.sha256))),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("cleans up temporary bytes if the verified file cannot be renamed", async () => {
  const control = await controlFor({ files: [photo] });
  const agents = await server("agents", (_path, response) => response.end(png));
  await signIn(control, agents);
  const basename = `${photo.sha256}.png`;
  const dir = join(folder, "evidence");
  await mkdir(join(dir, basename), { recursive: true });
  await expect(files("--out", "evidence")).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("EISDIR") });
  expect(await readdir(dir)).toEqual([basename]);
  expect(await readdir(join(dir, basename))).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("does not follow redirects from either service or print the credential in Location", async () => {
  const sink = await server("sink", (_path, response) => response.end(png));
  const location = `${sink}/unexpected?credential=${key}`;
  const control = await controlFor(listing);
  const redirect = await server("redirect", (_path, response) => response.writeHead(302, { location }).end());
  await signIn(control, redirect);
  await expect(files("--out", "evidence")).rejects.toMatchObject({
    code: 1, stdout: `${photo.sha256}\tphoto.png\tAgents service 302: The file download redirected.\n${unavailable.sha256}\t—\tnot available\n`,
    stderr: "Error: Some trace files could not be saved.\n",
  });
  expect(await readdir(folder)).toEqual([".config"]);
  await signIn(redirect);
  await expect(files()).rejects.toMatchObject({ code: 1, stdout: "", stderr: expect.not.stringContaining(key) });
  expect(requests).toEqual([
    expected("control", `${tracePath}/files`), expected("control", tracePath), expected("redirect", downloadPath(photo.sha256)),
    expected("redirect", `${tracePath}/files`),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("refuses to discover another endpoint when the Agents origin is missing", async () => {
  await signIn(await controlFor(listing));
  await expect(files("--out", "evidence")).rejects.toMatchObject({ code: 1, stdout: expect.stringContaining("No Agents service is configured.") });
  expect(requests).toEqual([expected("control", `${tracePath}/files`), expected("control", tracePath)]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("a trace-only key can list but cannot substitute another configured bearer for a download", async () => {
  const control = await controlFor(listing);
  const agents = await server("agents", (_path, response) => response.end(png));
  await signIn(control, agents);
  const readKey = "ldb_synthetic_trace_read";
  const env = { LITTLEDB_API_KEY: readKey };
  expect(JSON.parse((await cli(["traces", "files", "tr_8f2c", "--json"], env)).stdout)).toEqual(listing);
  await expect(cli(["traces", "files", "tr_8f2c", "--out", "evidence"], env)).rejects.toMatchObject({
    code: 1, stdout: expect.stringContaining("Saving trace files requires a management key"),
  });
  expect(requests).toEqual([`${tracePath}/files`, `${tracePath}/files`, tracePath].map(path => ({
    service: "control", path, method: "GET", authorization: `Bearer ${readKey}`, project: undefined,
  })));
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("shows the usage for invalid arguments and help without sending requests", async () => {
  await signIn(await controlFor(listing));
  for (const args of [["--unknown"], [], ["tr_8f2c", "--out"], ["tr_8f2c", "--json=no"]]) {
    await expect(cli(["traces", "files", ...args])).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(usage) });
  }
  for (const args of [["traces", "--help"], ["traces", "files", "--help"], ["help"]]) {
    expect((await cli(args)).stdout).toContain(usage);
  }
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
