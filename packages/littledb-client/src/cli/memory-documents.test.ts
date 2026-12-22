import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";
import { documentPathFor } from "./memory-documents.js";

const origin = "https://littledb.example";
const key = "ldb_synthetic_read";
const project = "synthetic-project";
const bytes = new Uint8Array([0x00, 0x35, 0xff, 0x28]);
const ticket = "synthetic-ticket";
const document = {
  id: "mfile_fixture",
  path: "folder/note.md",
  revision: "mrev_fixture",
  filename: "original.pdf",
  mediaType: "application/pdf",
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
  hasText: true,
};
const documentPath = `/v1/memory/documents/${document.id}`;
const layerPath = "/v1/memory/spaces/msp_fixture/documents";
const request = vi.fn<typeof fetch>();
const output = vi.fn<(line: string) => void>();
let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "littledb-memory-documents-")));
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_PROJECT", project);
  vi.stubEnv("LITTLEDB_API_KEY", key);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", undefined);
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", undefined);
  request.mockReset().mockRejectedValue(new Error("Unexpected fixture request"));
  vi.stubGlobal("fetch", request);
  output.mockClear();
  vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
    output(String(chunk));
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

const run = (...args: string[]) => main(["memory", "documents", ...args]);
const opened = (expires = Date.now() + 60_000) => Response.json({ ticket, expiresAt: new Date(expires).toISOString() });
const original = (data = bytes, mediaType = "application/octet-stream") => new Response(data, {
  headers: { "content-type": mediaType, "content-disposition": 'attachment; filename="../../outside.pdf"' },
});

function expectRequest(index: number, path: string, method = "GET", body?: object, accept = "application/json") {
  expect(request).toHaveBeenNthCalledWith(index, new URL(path, origin), {
    method,
    redirect: "manual",
    headers: {
      accept,
      authorization: `Bearer ${key}`,
      "x-littledb-project": project,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("lists the document commands in help and refuses unsupported lifecycle commands without contacting LittleDB", async () => {
  await run("--help");
  for (const action of ["list", "show", "get", "add", "replace", "pull"]) {
    expect(output).toHaveBeenCalledWith(expect.stringContaining(`littledb memory documents ${action} `));
  }
  await expect(run("remove", document.id)).rejects.toThrow("memory documents --help");
  await expect(run("pull", "msp_fixture")).rejects.toThrow("memory documents --help");
  expect(request).not.toHaveBeenCalled();
});

test("lists one exact shared copy and shows current metadata without requesting originals", async () => {
  request.mockResolvedValueOnce(Response.json({ documents: [{ ...document, original: "synthetic ignored field" }] }));
  request.mockResolvedValueOnce(Response.json({ document }));
  await run("list", "msp_fixture", "--key", "org=team & qa", "--key", "group=alpha/beta", "--env", "qa");
  await run("show", document.id, "--env", "qa");

  const query = new URLSearchParams({ org: "team & qa", keys: JSON.stringify({ group: "alpha/beta" }), env: "qa" });
  expectRequest(1, `${layerPath}?${query}`);
  expectRequest(2, `${documentPath}?env=qa`);
  expect(request).toHaveBeenCalledTimes(2);
  expect(output).toHaveBeenNthCalledWith(1, `${JSON.stringify({ documents: [document] })}\n`);
  expect(output).toHaveBeenNthCalledWith(2, `${JSON.stringify({ document })}\n`);
  expect(await readdir(folder)).toEqual([]);
});

test("gets a verified original using the same project credential and environment on every request", async () => {
  request.mockResolvedValueOnce(Response.json({ document })).mockResolvedValueOnce(opened()).mockResolvedValueOnce(original());
  const file = join(folder, "chosen original.pdf");
  await run("get", document.id, "--env", "qa", "--out", file, "--project", project);

  expectRequest(1, `${documentPath}?env=qa`);
  expectRequest(2, `${documentPath}/open?env=qa`, "POST", {});
  expectRequest(3, `${documentPath}/download?env=qa`, "POST", { ticket }, "application/octet-stream");
  expect(request).toHaveBeenCalledTimes(3);
  expect(await readFile(file)).toEqual(Buffer.from(bytes));
  expect(await readdir(folder)).toEqual(["chosen original.pdf"]);
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify({ file })}\n`);
});

test("get defaults to the working directory and derives its filename from the memory ID", async () => {
  vi.spyOn(process, "cwd").mockReturnValue(folder);
  request.mockResolvedValueOnce(Response.json({ document: { ...document, filename: "../../outside.pdf" } }))
    .mockResolvedValueOnce(opened()).mockResolvedValueOnce(original());
  await run("get", document.id);
  expect(await readdir(folder)).toEqual(["mfile_fixture.pdf"]);
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify({ file: join(folder, "mfile_fixture.pdf") })}\n`);
});

test("pull uses safe local filenames, preserves original names in the manifest, and handles duplicate names", async () => {
  const first = { ...document, path: "../../outside.md", filename: "../../outside.pdf" };
  const second = { ...first, id: "mfile_second" };
  request.mockResolvedValueOnce(Response.json({ documents: [first, second] }))
    .mockResolvedValueOnce(opened()).mockResolvedValueOnce(original())
    .mockResolvedValueOnce(opened()).mockResolvedValueOnce(original());
  const out = join(folder, "copy");
  await run("pull", "msp_fixture", "--out", out, "--key", "org=demo", "--env", "qa");

  expectRequest(1, `${layerPath}?org=demo&env=qa`);
  expectRequest(2, `${documentPath}/open?env=qa`, "POST", {});
  expectRequest(3, `${documentPath}/download?env=qa`, "POST", { ticket }, "application/octet-stream");
  expectRequest(4, "/v1/memory/documents/mfile_second/open?env=qa", "POST", {});
  expectRequest(5, "/v1/memory/documents/mfile_second/download?env=qa", "POST", { ticket }, "application/octet-stream");
  expect(await readdir(folder)).toEqual(["copy"]);
  expect((await readdir(out)).sort()).toEqual(["manifest.json", "mfile_fixture.pdf", "mfile_second.pdf"]);
  expect(await readFile(join(out, "mfile_fixture.pdf"))).toEqual(Buffer.from(bytes));
  expect(await readFile(join(out, "mfile_second.pdf"))).toEqual(Buffer.from(bytes));
  const manifest = join(out, "manifest.json");
  expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual({ documents: [
    { ...first, localFile: "mfile_fixture.pdf" }, { ...second, localFile: "mfile_second.pdf" },
  ] });
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify({ documents: 2, manifest })}\n`);
});

test("writes an empty manifest for a readable copy with no live documents", async () => {
  request.mockResolvedValueOnce(Response.json({ documents: [] }));
  const out = join(folder, "empty-copy");
  await run("pull", "msp_fixture", "--out", out);
  expect(request).toHaveBeenCalledTimes(1);
  expect(await readdir(out)).toEqual(["manifest.json"]);
  expect(JSON.parse(await readFile(join(out, "manifest.json"), "utf8"))).toEqual({ documents: [] });
});

test("preserves scoped denial without printing the server body or trying another credential", async () => {
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", "synthetic-session");
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", "ldbm_synthetic_other");
  request.mockResolvedValueOnce(Response.json({ error: "synthetic private denied message" }, { status: 403 }));
  await expect(run("list", "msp_fixture", "--env", "qa")).rejects.toThrow(
    /^LittleDB API returned HTTP 403\. The selected credential lacks access to this shared memory document request\.$/,
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]?.[1]?.headers).toMatchObject({ authorization: "Bearer synthetic-session" });
  expect(output).not.toHaveBeenCalled();
});

test("stops before redemption when the ticket is already expired", async () => {
  request.mockResolvedValueOnce(Response.json({ document })).mockResolvedValueOnce(opened(Date.now() - 1_000));
  await expect(run("get", document.id, "--out", join(folder, "copy.pdf"))).rejects.toThrow("ticket expired before download");
  expect(request).toHaveBeenCalledTimes(2);
  expect(await readdir(folder)).toEqual([]);
  expect(output).not.toHaveBeenCalled();
});

test("a refused second redemption ends the pull, cleans up prior originals, and never reopens a ticket", async () => {
  const second = { ...document, id: "mfile_second" };
  request.mockResolvedValueOnce(Response.json({ documents: [document, second] }))
    .mockResolvedValueOnce(opened()).mockResolvedValueOnce(original()).mockResolvedValueOnce(opened())
    .mockResolvedValueOnce(new Response("synthetic diagnostic", { status: 404 }));
  await expect(run("pull", "msp_fixture", "--out", join(folder, "copy"), "--env", "qa")).rejects.toThrow("original is unavailable for this ticket");
  expect(request).toHaveBeenCalledTimes(5);
  expect(await readdir(folder)).toEqual([]);
  expect(output).not.toHaveBeenCalled();
});

test.each([
  ["truncated original", () => original(bytes.slice(0, 2)), "size or SHA-256"],
  ["oversized original", () => original(new Uint8Array(bytes.length + 1)), "size or SHA-256"],
  ["changed original", () => original(new Uint8Array(bytes.length)), "size or SHA-256"],
  ["unexpected download type", () => original(bytes, "text/plain"), "did not return a memory document original"],
  ["redirected download", () => Response.redirect("https://another.example/original"), "Redirects are disabled"],
] as const)("rejects a %s without saving bytes or printing a receipt", async (_case, response, message) => {
  request.mockResolvedValueOnce(Response.json({ document })).mockResolvedValueOnce(opened()).mockResolvedValueOnce(response());
  await expect(run("get", document.id, "--out", join(folder, "copy.pdf"))).rejects.toThrow(message);
  expect(request).toHaveBeenCalledTimes(3);
  expect(await readdir(folder)).toEqual([]);
  expect(output).not.toHaveBeenCalled();
});

test("refuses existing output entries and writes no originals through a folder or file symlink", async () => {
  const existing = join(folder, "existing.pdf");
  const outputLink = join(folder, "copy.pdf");
  const folderLink = join(folder, "copy");
  await writeFile(existing, "keep fixture");
  await symlink(existing, outputLink);
  await symlink(folder, folderLink, "dir");
  request.mockResolvedValueOnce(Response.json({ documents: [document] }));
  await expect(run("pull", "msp_fixture", "--out", folderLink)).rejects.toThrow("new output folder");
  request.mockResolvedValueOnce(Response.json({ document })).mockResolvedValueOnce(opened()).mockResolvedValueOnce(original());
  await expect(run("get", document.id, "--out", outputLink)).rejects.toThrow("output file already exists");
  expect(await readFile(existing, "utf8")).toBe("keep fixture");
  expect((await readdir(folder)).sort()).toEqual(["copy", "copy.pdf", "existing.pdf"]);
  expect(output).not.toHaveBeenCalled();
});

test.each([
  ["", "document.md"],
  ["\u0000/\\\u001f\u007f__ -.bin", "document.md"],
  [".- A\u0000/B\\Ｃ\u007f__１６ -..pdf", "abc-16.md"],
  ["ＡＢＣ＿資料／付録．ＰＤＦ", "abc-資料付録.pdf.md"],
  [".PDF", "pdf.md"],
])("uses the web document path for the synthetic filename %j", (filename, path) => {
  expect(documentPathFor(filename)).toBe(path);
});

test.each([
  ["Rate sheet Dec 2026.pdf", "rate-sheet-dec-2026.md", "application/pdf"],
  ["價目表 2026.xlsx", "價目表-2026.md", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["_ --__.bin", "document.md", "application/octet-stream"],
])("add sends the web default memory path for %s", async (filename, path, mediaType) => {
  const local = join(folder, filename);
  const saved = { ...document, filename, path, mediaType, hasText: false };
  await writeFile(local, bytes);
  request.mockResolvedValueOnce(Response.json(saved, { status: 201 }));

  await run("add", "msp_fixture", local);

  const query = new URLSearchParams({ path, filename, bytes: String(bytes.length), sha256: document.sha256 });
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL(`${layerPath}?${query}`, origin), {
    method: "POST", redirect: "manual",
    headers: { accept: "application/json", authorization: `Bearer ${key}`, "x-littledb-project": project, "content-type": mediaType },
    body: bytes,
  });
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(saved)}\n`);
});

test("add preserves an explicit memory path and uploads original bytes with the exact copy selectors and requested Content-Type", async () => {
  const filename = "Synthetic résumé & plan.pdf";
  const local = join(folder, filename);
  const memoryPath = "Plans/Fixture _ 價目表.md";
  const summary = "Synthetic plan & budget";
  const saved = { ...document, filename, path: memoryPath, mediaType: "application/pdf", hasText: false };
  await writeFile(local, bytes);
  request.mockResolvedValueOnce(Response.json({ ...saved, original: "ignored response data" }, { status: 201 }));
  await run("add", "msp_fixture", local, "--memory-path", memoryPath, "--summary", summary, "--key", "org=owner & team",
    "--key", "group=sample/one", "--content-type", "Application/PDF", "--env", "qa", "--project", project);

  const query = new URLSearchParams({ org: "owner & team", keys: JSON.stringify({ group: "sample/one" }), env: "qa", summary,
    path: memoryPath, filename, bytes: String(bytes.length), sha256: document.sha256 });
  expect(request).toHaveBeenCalledExactlyOnceWith(new URL(`${layerPath}?${query}`, origin), {
    method: "POST", redirect: "manual",
    headers: { accept: "application/json", authorization: `Bearer ${key}`, "x-littledb-project": project, "content-type": "Application/PDF" },
    body: bytes,
  });
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(saved)}\n`);
});

test("replace reads the current revision in the selected environment, then sends it once with the original bytes", async () => {
  const local = join(folder, "replacement.csv");
  const saved = { ...document, revision: "mrev_replaced", filename: "replacement.csv", mediaType: "text/csv", hasText: false };
  await writeFile(local, bytes);
  request.mockResolvedValueOnce(Response.json({ document })).mockResolvedValueOnce(Response.json(saved));
  await run("replace", document.id, local, "--env", "qa");

  expectRequest(1, `${documentPath}?env=qa`);
  const query = new URLSearchParams({ env: "qa", revision: document.revision, filename: saved.filename,
    bytes: String(bytes.length), sha256: document.sha256 });
  expect(request).toHaveBeenNthCalledWith(2, new URL(`${documentPath}?${query}`, origin), {
    method: "PUT", redirect: "manual",
    headers: { accept: "application/json", authorization: `Bearer ${key}`, "x-littledb-project": project, "content-type": "text/csv" },
    body: bytes,
  });
  expect(request).toHaveBeenCalledTimes(2);
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(saved)}\n`);
});

test("a pinned replacement uses no read and a revision conflict does not retry or print the response body", async () => {
  const local = join(folder, "synthetic-private-name.custom");
  await writeFile(local, bytes);
  request.mockResolvedValueOnce(Response.json({ error: "synthetic-private-name.custom and private body" }, { status: 409 }));
  await expect(run("replace", document.id, local, "--revision", document.revision)).rejects.toThrow(
    /^LittleDB API returned HTTP 409\. The document or its revision changed\. Read the current revision before trying again\.$/,
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect((request.mock.calls[0]?.[0] as URL).searchParams.get("revision")).toBe(document.revision);
  expect(request.mock.calls[0]?.[1]).toMatchObject({ method: "PUT", headers: { "content-type": "application/octet-stream" } });
  expect(output).not.toHaveBeenCalled();
});

test.each([
  ["transport failure", () => { throw new Error("synthetic-private-upload.pdf and original contents"); }, "did not confirm"],
  ["ambiguous success", () => Response.json({ filename: "synthetic-private-upload.pdf" }, { status: 201 }), "did not confirm"],
  ["redirect", () => Response.redirect("https://other.example/"), "Redirects are disabled"],
  ["unavailable Registry", () => new Response("synthetic-private-upload.pdf", { status: 503 }), "Document storage is unavailable"],
] as const)("a document upload with %s goes out only once and directs the caller to verify before retrying", async (_kind, respond, message) => {
  const local = join(folder, "synthetic-private-upload.pdf");
  await writeFile(local, bytes);
  request.mockImplementationOnce(async () => respond());
  const result = run("add", "msp_fixture", local);
  await expect(result).rejects.toThrow(message);
  await expect(result).rejects.toThrow("Check the current document or shared copy before retrying.");
  await expect(result).rejects.not.toThrow("synthetic-private-upload.pdf");
  expect(request).toHaveBeenCalledTimes(1);
  expect((request.mock.calls[0]?.[0] as URL).searchParams.get("path")).toBe("synthetic-private-upload.md");
  expect(output).not.toHaveBeenCalled();
});

test("add mirrors B3's inclusive upload bound and rejects empty or oversized originals before requesting an upload", async () => {
  const local = join(folder, "fixture.bin");
  await writeFile(local, "");
  await expect(run("add", "msp_fixture", local)).rejects.toThrow("non-empty file");
  await truncate(local, 25_000_001);
  await expect(run("add", "msp_fixture", local)).rejects.toThrow("25,000,000 bytes");
  expect(request).not.toHaveBeenCalled();

  await truncate(local, 25_000_000);
  request.mockImplementationOnce(async (target, options) => {
    const url = target as URL;
    expect((options?.body as Uint8Array).byteLength).toBe(25_000_000);
    expect(url.searchParams.get("bytes")).toBe("25000000");
    const sha256 = createHash("sha256").update(options?.body as Uint8Array).digest("hex");
    expect(url.searchParams.get("sha256")).toBe(sha256);
    return Response.json({ ...document, path: "fixture.md", filename: "fixture.bin", bytes: 25_000_000,
      sha256, mediaType: "application/octet-stream", hasText: false }, { status: 201 });
  });
  await run("add", "msp_fixture", local);
  expect(request).toHaveBeenCalledTimes(1);
  expect(output).toHaveBeenCalledTimes(1);
});

const change = "mchg_fixture";
const suggestion = "msug_fixture";
const changePath = `/v1/memory/changes/${change}`;
const review = (...args: string[]) => main(["memory", "changes", "document", change, "--path", document.path, ...args]);

test("Review opens the exact suggestion and checks its reported byte count without claiming a hash check", async () => {
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", "synthetic-decision-maker");
  vi.spyOn(process, "cwd").mockReturnValue(folder);
  const waiting = { path: document.path, document: { filename: "../../private-waiting.pdf", mediaType: "application/pdf", bytes: bytes.length } };
  request.mockResolvedValueOnce(opened()).mockResolvedValueOnce(Response.json({ id: change, status: "waiting",
    edits: [{ ...waiting, document: { ...waiting.document, bytes: 1 } }],
    revisions: [{ id: "msug_other", ...waiting, path: "other.md" }, { id: suggestion, ...waiting, content: "synthetic private note" }],
  })).mockResolvedValueOnce(original());
  await review("--suggestion", suggestion, "--env", "qa");

  const selector = { path: document.path, suggestion };
  expect(request.mock.calls.map(([url, init]) => ({ url: String(url), method: init?.method, body: init?.body,
    credential: (init?.headers as Record<string, string>).authorization, project: (init?.headers as Record<string, string>)["x-littledb-project"] }))).toEqual([
    { url: `${origin}${changePath}/documents/open?env=qa`, method: "POST", body: JSON.stringify(selector), credential: "Bearer synthetic-decision-maker", project },
    { url: `${origin}${changePath}?env=qa`, method: "GET", body: undefined, credential: "Bearer synthetic-decision-maker", project },
    { url: `${origin}${changePath}/documents/download?env=qa`, method: "POST", body: JSON.stringify({ ...selector, ticket }), credential: "Bearer synthetic-decision-maker", project },
  ]);
  const leaf = `${change}-${suggestion}.pdf`;
  expect(await readdir(folder)).toEqual([leaf]);
  expect(await readFile(join(folder, leaf))).toEqual(Buffer.from(bytes));
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify({ file: join(folder, leaf), sha256Verified: false })}\n`);
});

test("Review refuses project credentials and keeps a decision-maker denial private", async () => {
  await expect(review()).rejects.toThrow("signed-in person's session");
  expect(request).not.toHaveBeenCalled();
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", "synthetic-decision-maker");
  request.mockResolvedValueOnce(new Response("private-edit.pdf", { status: 403 }));
  const result = review();
  await expect(result).rejects.toThrow("HTTP 403");
  await expect(result).rejects.not.toThrow("private-edit.pdf");
  expect(request).toHaveBeenCalledTimes(1);
  expect(output).not.toHaveBeenCalled();
});

test.each([
  ["a truncated original", () => original(bytes.slice(0, 1)), "waiting document size"],
  ["an oversized original", () => original(new Uint8Array(bytes.length + 1)), "waiting document size"],
  ["a superseded selection", () => new Response("private-edit.pdf", { status: 404 }), "original is unavailable for this ticket"],
] as const)("Review refuses %s without saving bytes or reopening the ticket", async (_kind, respond, message) => {
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", "synthetic-decision-maker");
  request.mockResolvedValueOnce(opened()).mockResolvedValueOnce(Response.json({ id: change, status: "waiting", edits: [
    { path: document.path, document: { filename: document.filename, mediaType: document.mediaType, bytes: bytes.length } },
  ] })).mockResolvedValueOnce(respond());
  await expect(review("--out", join(folder, "chosen.pdf"))).rejects.toThrow(message);
  expect(request).toHaveBeenCalledTimes(3);
  expect(await readdir(folder)).toEqual([]);
  expect(output).not.toHaveBeenCalled();
});

test("Review refuses a missing exact path instead of using a different edit's document size", async () => {
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", "synthetic-decision-maker");
  request.mockResolvedValueOnce(opened()).mockResolvedValueOnce(Response.json({ id: change, status: "waiting",
    edits: [{ path: "other.md", document: { filename: document.filename, mediaType: document.mediaType, bytes: bytes.length } }],
  }));
  await expect(review()).rejects.toThrow("selected waiting edit");
  expect(request).toHaveBeenCalledTimes(2);
  expect(await readdir(folder)).toEqual([]);
  expect(output).not.toHaveBeenCalled();
});

test("Review rejects traversal in the memory selector and leaves an existing output intact", async () => {
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", "synthetic-decision-maker");
  await expect(main(["memory", "changes", "document", change, "--path", "../outside.md"])).rejects.toThrow("relative memory path");
  expect(request).not.toHaveBeenCalled();

  const existing = join(folder, "existing.pdf");
  await writeFile(existing, "existing fixture");
  request.mockResolvedValueOnce(opened()).mockResolvedValueOnce(Response.json({ id: change, status: "waiting", edits: [
    { path: document.path, document: { filename: document.filename, mediaType: document.mediaType, bytes: bytes.length } },
  ] })).mockResolvedValueOnce(original());
  await expect(review("--out", existing)).rejects.toThrow("output file already exists");
  expect(await readFile(existing, "utf8")).toBe("existing fixture");
  expect(await readdir(folder)).toEqual(["existing.pdf"]);
  expect(output).not.toHaveBeenCalled();
});
