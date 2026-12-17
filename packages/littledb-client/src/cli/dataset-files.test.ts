import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, expect, test } from "vitest";
import { CLI_OR_BUNDLE_TEST_TIMEOUT_MS } from "../test/cli-bundle-timeout.js";

const bin = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const key = "ldbm_synthetic_dataset_files";
const command = ["datasets", "files", "ds_41c0", "it_9a27"];
const usage = "datasets files <datasetId> <itemId> [--out <dir>] [--json] [--project <slug>]";
const list = "/v1/datasets/ds_41c0/items/it_9a27/files";
const pin = (hash: string) => `/v1/file-pins/tr_8f2c/${hash}`;
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const bytes = Buffer.alloc(48213, "synthetic photo");
const photo = { sha256: digest(bytes), mediaType: "image/png", filename: "photo.png", bytes: bytes.length, available: true };
const pdf = { sha256: digest("unavailable PDF"), mediaType: "application/pdf", available: false };
const listing = { traceId: "tr_8f2c", files: [photo, pdf] };
const heading = "SHA256\tTYPE\tNAME\tBYTES\tAVAILABLE\n";
const saved = `case-files/${photo.sha256}.png`;
const failed = "Error: Some test case files could not be saved.\n";
const requests: { service: string; path: string; method?: string | undefined; authorization?: string | undefined; project?: string | string[] | undefined }[] = [];
const servers: ReturnType<typeof createServer>[] = [];
let folder: string;
let env: NodeJS.ProcessEnv;
let body: unknown;
let status: number;
let download: (path: string, response: ServerResponse) => void;

function json(response: ServerResponse, data: unknown, code: number) {
  response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(data));
}

async function server(service: string, reply: typeof download) {
  const http = createServer((request, response) => {
    const path = request.url!;
    requests.push({ service, path, method: request.method, authorization: request.headers.authorization, project: request.headers["x-littledb-project"] });
    reply(path, response);
  });
  servers.push(http);
  await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(http.address() as { port: number }).port}`;
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "littledb-dataset-files-"));
  body = listing;
  status = 200;
  download = (_path, response) => response.end(bytes);
  env = {
    HOME: folder, LITTLEDB_MANAGEMENT_KEY: key, LITTLEDB_PROJECT: "fixture",
    LITTLEDB_URL: await server("control", (_path, response) => json(response, body, status)),
    LITTLEDB_AGENTS_URL: await server("agents", (path, response) => download(path, response)),
  };
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map(http => new Promise<void>(resolve => http.close(() => resolve()))));
  await rm(folder, { recursive: true, force: true });
  requests.length = 0;
});

function cli(...args: string[]) {
  return promisify(execFile)(process.execPath, [bin, ...args], { cwd: folder, env });
}

function expected(service: string, path: string, project = "fixture") {
  return { service, path, method: "GET", authorization: `Bearer ${key}`, project };
}

test("lists attachments in order and preserves unknown JSON fields with both IDs encoded", async () => {
  expect(await cli(...command)).toEqual({
    stdout: heading + `${photo.sha256}\timage/png\tphoto.png\t48213\tyes\n${pdf.sha256}\tapplication/pdf\t—\t—\tno\n`, stderr: "",
  });
  body = { ...listing, future: ["field"], files: [{ ...photo, extra: true }, pdf] };
  expect(await cli("datasets", "files", "ds/a ?", "it#b/%", "--json")).toEqual({
    stdout: JSON.stringify(body, null, 2) + "\n", stderr: "",
  });
  body = { files: [] };
  expect(await cli(...command)).toEqual({ stdout: "This test case names no files.\n", stderr: "" });
  expect(requests).toEqual([
    expected("control", list), expected("control", "/v1/datasets/ds%2Fa%20%3F/items/it%23b%2F%25/files"), expected("control", list),
  ]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([403, 503])("prints LittleDB's %i and makes no further request", async code => {
  status = code;
  body = { error: { message: "Cannot read the test case's files." } };
  await expect(cli(...command, "--out", "case-files")).rejects.toMatchObject({
    code: 1, stdout: "", stderr: `Error: LittleDB ${code}: Cannot read the test case's files.\n`,
  });
  expect(requests).toEqual([expected("control", list)]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("saves only available files with the same management key and selected project and no query", async () => {
  expect(await cli(...command, "--out", "./case-files", "--project", "selected")).toEqual({
    stdout: `${saved}\tphoto.png\n${pdf.sha256}\t—\tnot available\n`, stderr: "",
  });
  expect(requests).toEqual([expected("control", list, "selected"), expected("agents", pin(photo.sha256), "selected")]);
  expect(requests.every(request => !request.path.includes(key))).toBe(true);
  expect(await readdir(join(folder, "case-files"))).toEqual([`${photo.sha256}.png`]);
  expect(await readFile(join(folder, saved))).toEqual(bytes);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("encodes the source trace and escapes the untrusted name without using it in a path", async () => {
  const file = { ...photo, filename: "../../.ssh/authorized_keys\t\n\u001b" };
  body = { traceId: "tr/a?#", files: [file] };
  const escaped = "../../.ssh/authorized_keys\\t\\n\\u001b";
  expect((await cli(...command)).stdout).toBe(heading + `${photo.sha256}\timage/png\t${escaped}\t48213\tyes\n`);
  expect((await cli(...command, "--out", "case-files")).stdout).toBe(`${saved}\t${escaped}\n`);
  expect(requests).toEqual([
    expected("control", list), expected("control", list), expected("agents", `/v1/file-pins/tr%2Fa%3F%23/${photo.sha256}`),
  ]);
  expect(await readdir(folder)).toEqual(["case-files"]);
  expect(await readdir(join(folder, "case-files"))).toEqual([`${photo.sha256}.png`]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("cleans up mismatched bytes, reports refusals and still saves the next file with its JSON path", async () => {
  const wrong = { ...photo, sha256: digest("expected bytes") };
  const gone = { ...photo, sha256: digest("gone") };
  const denied = { ...photo, sha256: digest("denied") };
  const skipped = [wrong, gone, denied, pdf];
  const result = { ...listing, future: true, files: [...skipped, photo] };
  body = result;
  download = (path, response) => {
    if (path === pin(wrong.sha256)) response.end("different bytes");
    else if (path === pin(gone.sha256)) json(response, { error: "File is no longer kept." }, 404);
    else if (path === pin(denied.sha256)) json(response, { error: { message: `Read access denied for ${key}.` } }, 403);
    else response.end(bytes);
  };
  await expect(cli(...command, "--out", "case-files", "--json")).rejects.toMatchObject({
    code: 1, stdout: JSON.stringify({ ...result, files: [...skipped, { ...photo, path: saved }] }, null, 2) + "\n",
    stderr: `${wrong.sha256}\tphoto.png\tThe agents service returned other bytes than the test case names.\n` +
      `${gone.sha256}\tphoto.png\tAgents service 404: File is no longer kept.\n` +
      `${denied.sha256}\tphoto.png\tAgents service 403: Read access denied for [redacted].\n` + failed,
  });
  expect(requests).toEqual([expected("control", list), ...[wrong, gone, denied, photo].map(file => expected("agents", pin(file.sha256)))]);
  expect(await readdir(join(folder, "case-files"))).toEqual([`${photo.sha256}.png`]);
  expect(await readFile(join(folder, saved))).toEqual(bytes);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([undefined, ".", "..", key])("never downloads with a missing or unsafe source trace (%#)", async traceId => {
  body = { traceId, files: [photo, pdf] };
  await expect(cli(...command, "--out", "case-files")).rejects.toMatchObject({
    code: 1, stdout: `${photo.sha256}\tphoto.png\tLittleDB did not return the test case's source trace.\n${pdf.sha256}\t—\tnot available\n`,
    stderr: failed,
  });
  expect(requests).toEqual([expected("control", list)]);
  expect(await readdir(folder)).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("does not follow a redirect or disclose the Location", async () => {
  download = (_path, response) => response.writeHead(302, { location: `${env.LITTLEDB_URL}/unexpected?${key}` }).end();
  await expect(cli(...command, "--out", "case-files")).rejects.toMatchObject({
    code: 1, stdout: `${photo.sha256}\tphoto.png\tAgents service 302: The file download redirected.\n${pdf.sha256}\t—\tnot available\n`,
    stderr: failed,
  });
  expect(requests).toEqual([expected("control", list), expected("agents", pin(photo.sha256))]);
  expect(await readdir(folder)).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("a project key may list but cannot download", async () => {
  delete env.LITTLEDB_MANAGEMENT_KEY;
  delete env.LITTLEDB_PROJECT;
  env.LITTLEDB_API_KEY = "ldb_synthetic_read";
  expect(JSON.parse((await cli(...command, "--json")).stdout)).toEqual(listing);
  await expect(cli(...command, "--out", "case-files")).rejects.toMatchObject({
    code: 1, stdout: expect.stringContaining("Saving test case files requires a management key"),
  });
  const read = { ...expected("control", list), authorization: "Bearer ldb_synthetic_read", project: undefined };
  expect(requests).toEqual([read, read]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test.each([
  ["datasets"], ["datasets", "list"], ["datasets", "files", "ds"], [...command, "extra"],
  [...command, "--unknown"], [...command, "--out"], [...command, "--out", "--json"], [...command, "--json=no"],
])("rejects invalid arguments with usage before requesting anything (%#)", async (...args) => {
  await expect(cli(...args)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(usage) });
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("refuses URL dot segments in either ID before any request", async () => {
  for (const ids of [[".", "it"], ["..", "it"], ["ds", "."], ["ds", ".."]]) {
    await expect(cli("datasets", "files", ...ids)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("URL dot segment") });
  }
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);

test("shows the command in group, command and global help", async () => {
  for (const args of [["datasets", "--help"], ["datasets", "files", "--help"], ["help"]]) {
    expect((await cli(...args)).stdout).toContain(usage);
  }
  expect(requests).toEqual([]);
}, CLI_OR_BUNDLE_TEST_TIMEOUT_MS);
