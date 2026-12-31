import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { main } from "./main.js";
import { openBrowser } from "./auth.js";
import { documentPathFor } from "./memory-documents.js";

vi.mock("node:os", async original => ({ ...await original<typeof import("node:os")>(), homedir: vi.fn() }));
vi.mock("./auth.js", async original => ({ ...await original<typeof import("./auth.js")>(), openBrowser: vi.fn() }));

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
  vi.mocked(homedir).mockReturnValue(folder);
  vi.mocked(openBrowser).mockClear();
  vi.stubEnv("LITTLEDB_URL", origin);
  vi.stubEnv("LITTLEDB_PROJECT", project);
  vi.stubEnv("LITTLEDB_API_KEY", key);
  vi.stubEnv("LITTLEDB_MANAGEMENT_KEY", undefined);
  vi.stubEnv("LITTLEDB_SESSION_TOKEN", undefined);
  request.mockReset().mockRejectedValue(new Error("Unexpected fixture request"));
  vi.stubGlobal("fetch", request);
  output.mockClear();
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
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
  await run("list", "msp_fixture", "--group", "org=team & qa", "--group", "group=alpha/beta", "--env", "qa");
  await run("show", document.id, "--env", "qa");

  const query = new URLSearchParams({ groups: JSON.stringify({ org: "team & qa", group: "alpha/beta" }), env: "qa" });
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
  await run("pull", "msp_fixture", "--out", out, "--group", "org=demo", "--env", "qa");

  expectRequest(1, `${layerPath}?groups=%7B%22org%22%3A%22demo%22%7D&env=qa`);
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

const terminalKey = "ldbm_synthetic_terminal";
const organization = "synthetic-organization";
const approvalId = "apr_" + "a".repeat(96);
const createApproval = `${origin}/v1/approvals`;
const redeem = new URL(`${createApproval}/${approvalId}/document-upload`);

async function savedTerminal() {
  const config = join(folder, ".config", "littledb");
  await mkdir(config, { recursive: true });
  await writeFile(join(config, "config.json"), JSON.stringify({ key: terminalKey, url: origin, scopes: ["read", "deploy"],
    organization: { slug: organization }, project: { slug: project } }));
}

function documentApproval(status = "ready", approvalOrigin = origin) {
  request.mockResolvedValueOnce(Response.json({ id: approvalId, url: `${approvalOrigin}/approve/${approvalId}`,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), interval: 5 }, { status: 201 }));
  if (approvalOrigin === origin) {
    request.mockResolvedValueOnce(Response.json(status === "ready" || status === "pending" ? { status } : {
      status, results: status === "approved" ? [{ index: 0, status: 201, json: { applied: true } }] : [],
    }));
  }
}

function expectIntent(index: number, expected: object) {
  const [url, init] = request.mock.calls[index - 1]!;
  expect(url).toBe(createApproval);
  expect(init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit",
    headers: { authorization: `Bearer ${terminalKey}`, "x-littledb-org": organization, "x-littledb-project": project } });
  const { requests: [intent] } = JSON.parse(String(init?.body));
  expect(intent).toMatchObject({ method: "POST", path: "/v1/approvals/document-upload",
    bodySha256: createHash("sha256").update(intent.bodyJson).digest("hex") });
  expect(JSON.parse(intent.bodyJson)).toEqual(expected);
}

function expectRedemption(index: number, data: Uint8Array, mediaType: string) {
  expect(request).toHaveBeenNthCalledWith(index, redeem, {
    method: "PUT", redirect: "manual",
    headers: { accept: "application/json", authorization: `Bearer ${terminalKey}`, "x-littledb-org": organization,
      "x-littledb-project": project, "content-type": mediaType },
    body: data,
  });
}

test.each([
  ["Rate sheet Dec 2026.pdf", "rate-sheet-dec-2026.md", "application/pdf"],
  ["價目表 2026.xlsx", "價目表-2026.md", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["_ --__.bin", "document.md", "application/octet-stream"],
])("add asks the browser to approve the web default memory path for %s", async (filename, path, mediaType) => {
  await savedTerminal();
  const local = join(folder, filename);
  const saved = { ...document, filename, path, mediaType, hasText: false };
  await writeFile(local, bytes);
  documentApproval();
  request.mockResolvedValueOnce(Response.json(saved, { status: 201 }));
  await run("add", "msp_fixture", local);

  expectIntent(1, { target: { kind: "add", spaceId: "msp_fixture", path, groups: {}, env: "production" },
    filename, bytes: bytes.length, sha256: document.sha256, mediaType });
  expectRedemption(3, bytes, mediaType);
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(saved)}\n`);
});

test("add shows a missing-group refusal without retrying the approval", async () => {
  await savedTerminal();
  const local = join(folder, "document.pdf");
  await writeFile(local, bytes);
  const message = "Missing groups: customer, team.";
  request.mockResolvedValueOnce(Response.json({ error: { code: "bad_request", message } }, { status: 400 }));
  await expect(run("add", "msp_fixture", local, "--no-wait")).rejects.toThrow(message);
  expect(request).toHaveBeenCalledTimes(1);
  expect(output).not.toHaveBeenCalled();
});

test("add may exit with a pending approval and resume it from the same sign-in", async () => {
  await savedTerminal();
  const filename = "Synthetic résumé & plan.pdf";
  const local = join(folder, filename);
  const path = "Plans/Fixture _ 價目表.md";
  const summary = "Synthetic plan & budget";
  const mediaType = "application/pdf";
  const saved = { ...document, filename, path, mediaType, hasText: false };
  await writeFile(local, bytes);
  const args = ["add", "msp_fixture", local, "--memory-path", path, "--summary", summary, "--group", "org=owner & team",
    "--group", "group=sample/one", "--content-type", "Application/PDF", "--env", "qa", "--project", project];
  documentApproval("pending");
  await run(...args, "--no-wait");
  expect(openBrowser).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(2);
  expect(output).not.toHaveBeenCalled();

  documentApproval();
  request.mockResolvedValueOnce(Response.json({ ...saved, original: "ignored response data" }, { status: 201 }));
  await run(...args);
  const intent = { target: { kind: "add", spaceId: "msp_fixture", path, groups: { org: "owner & team", group: "sample/one" }, env: "qa", summary },
    filename, bytes: bytes.length, sha256: document.sha256, mediaType };
  expectIntent(1, intent);
  expectIntent(3, intent);
  expectRedemption(5, bytes, mediaType);
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(saved)}\n`);
});

test("add checks the local file first, then resolves the slug with the saved approval login", async () => {
  await savedTerminal();
  const local = join(folder, "document.pdf");
  await expect(run("add", "team", local)).rejects.toThrow("Could not read the local document.");
  expect(request).not.toHaveBeenCalled();
  await writeFile(local, bytes);
  request.mockResolvedValueOnce(Response.json({ layers: [{ id: "msp_fixture", slug: "team" }] }));
  documentApproval("pending");
  await run("add", "team", local, "--no-wait");
  expect(request).toHaveBeenNthCalledWith(1, new URL("/v1/memory/layers", origin), expect.objectContaining({
    method: "GET", headers: expect.objectContaining({ authorization: "Bearer " + terminalKey,
      "x-littledb-org": organization, "x-littledb-project": project }),
  }));
  expectIntent(2, { target: { kind: "add", spaceId: "msp_fixture", path: "document.md", groups: {}, env: "production" },
    filename: "document.pdf", bytes: bytes.length, sha256: document.sha256, mediaType: "application/pdf" });
  expect(request).toHaveBeenCalledTimes(3);
});

test.each(["ready", "approved"])("--no-wait redeems an exact %s approval from the saved sign-in", async status => {
  await savedTerminal();
  const local = join(folder, "document.pdf");
  await writeFile(local, bytes);
  const saved = { ...document, filename: "document.pdf", path: "document.md", hasText: false };
  documentApproval(status);
  request.mockResolvedValueOnce(Response.json(saved, { status: 201 }));

  await run("add", "msp_fixture", local, "--no-wait");

  expectIntent(1, { target: { kind: "add", spaceId: "msp_fixture", path: saved.path, groups: {}, env: "production" },
    filename: saved.filename, bytes: bytes.length, sha256: document.sha256, mediaType: "application/pdf" });
  expectRedemption(3, bytes, saved.mediaType);
  expect(request).toHaveBeenCalledTimes(3);
  expect(openBrowser).not.toHaveBeenCalled();
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(saved)}\n`);
});

test("replacement without an explicit revision recovers the same intent after a lost response", async () => {
  await savedTerminal();
  const local = join(folder, "replacement.csv");
  const saved = { ...document, revision: "mrev_replaced", filename: "replacement.csv", mediaType: "text/csv", hasText: false };
  await writeFile(local, bytes);
  documentApproval();
  request.mockRejectedValueOnce(new Error("Synthetic lost response"));
  await expect(run("replace", document.id, local, "--env", "qa")).rejects.toThrow("Repeat the same command");
  documentApproval("approved");
  request.mockResolvedValueOnce(Response.json(saved));
  await run("replace", document.id, local, "--env", "qa");

  const intent = { target: { kind: "replace", fileId: document.id, env: "qa" },
    filename: saved.filename, bytes: bytes.length, sha256: document.sha256, mediaType: saved.mediaType };
  expectIntent(1, intent);
  expectIntent(4, intent);
  expectRedemption(3, bytes, saved.mediaType);
  expectRedemption(6, bytes, saved.mediaType);
  expect(output).toHaveBeenCalledExactlyOnceWith(`${JSON.stringify(saved)}\n`);
});

test("a pinned replacement retains the explicit revision and refuses a stale target", async () => {
  await savedTerminal();
  const local = join(folder, "synthetic-private-name.custom");
  await writeFile(local, bytes);
  documentApproval();
  request.mockResolvedValueOnce(Response.json({ error: "synthetic-private-name.custom and private body" }, { status: 409 }));
  await expect(run("replace", document.id, local, "--revision", document.revision)).rejects.toThrow(
    /^LittleDB API returned HTTP 409\. The document or its revision changed\. Read the current revision before trying again\.$/,
  );
  expect(request).toHaveBeenCalledTimes(3);
  expectIntent(1, { target: { kind: "replace", fileId: document.id, revision: document.revision, env: "production" },
    filename: "synthetic-private-name.custom", bytes: bytes.length, sha256: document.sha256, mediaType: "application/octet-stream" });
  expectRedemption(3, bytes, "application/octet-stream");
  expect(output).not.toHaveBeenCalled();
});

test.each(["denied", "expired"])("an approval marked %s never sends the file", async status => {
  await savedTerminal();
  const local = join(folder, "fixture.pdf");
  await writeFile(local, bytes);
  documentApproval(status);
  await expect(run("add", "msp_fixture", local, "--no-wait")).rejects.toThrow(`Document approval ${status}`);
  expect(openBrowser).not.toHaveBeenCalled();
  expect(request).toHaveBeenCalledTimes(2);
});

test("an ordinary API key and an approval link on a different origin cannot send the file", async () => {
  const local = join(folder, "fixture.pdf");
  await writeFile(local, bytes);
  await expect(run("add", "msp_fixture", local)).rejects.toThrow("sign in");
  expect(request).not.toHaveBeenCalled();
  await savedTerminal();
  documentApproval("pending", "https://other.example");
  await expect(run("add", "msp_fixture", local)).rejects.toThrow("signed-in LittleDB origin");
  expect(request).toHaveBeenCalledTimes(1);
});

test.each([
  ["ambiguous success", () => Response.json({ filename: "synthetic-private-upload.pdf" }, { status: 201 }), "did not confirm"],
  ["redirect", () => Response.redirect("https://other.example/"), "Redirects are disabled"],
  ["unavailable Registry", () => new Response("synthetic-private-upload.pdf", { status: 503 }), "Document storage is unavailable"],
] as const)("a document upload with %s goes out only once and keeps the original private", async (_kind, respond, message) => {
  await savedTerminal();
  const local = join(folder, "synthetic-private-upload.pdf");
  await writeFile(local, bytes);
  documentApproval();
  request.mockImplementationOnce(async () => respond());
  const result = run("add", "msp_fixture", local);
  await expect(result).rejects.toThrow(message);
  await expect(result).rejects.not.toThrow("synthetic-private-upload.pdf");
  expect(request).toHaveBeenCalledTimes(3);
  expect(output).not.toHaveBeenCalled();
});

test("add retains the inclusive upload bound and rejects invalid lengths before requesting approval", async () => {
  await savedTerminal();
  const local = join(folder, "fixture.bin");
  await writeFile(local, "");
  await expect(run("add", "msp_fixture", local)).rejects.toThrow("non-empty file");
  await truncate(local, 25_000_001);
  await expect(run("add", "msp_fixture", local)).rejects.toThrow("25,000,000 bytes");
  expect(request).not.toHaveBeenCalled();

  await truncate(local, 25_000_000);
  documentApproval();
  request.mockImplementationOnce(async (_target, options) => {
    expect((options?.body as Uint8Array).byteLength).toBe(25_000_000);
    const sha256 = createHash("sha256").update(options?.body as Uint8Array).digest("hex");
    return Response.json({ ...document, path: "fixture.md", filename: "fixture.bin", bytes: 25_000_000,
      sha256, mediaType: "application/octet-stream", hasText: false }, { status: 201 });
  });
  await run("add", "msp_fixture", local);
  expect(request).toHaveBeenCalledTimes(3);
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
