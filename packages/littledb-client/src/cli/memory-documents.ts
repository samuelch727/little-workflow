import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, realpath, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { groupsAgree, selectedCopy, type MemoryGroups } from "../memory-groups.js";
import { apiUrl, documentGroupError, fetchApi } from "./api.js";
import { CliError, savedApiConnection } from "./auth.js";
import { resolveLayer } from "./memory-layer.js";
import { requestDocumentUploadApproval } from "./approvals.js";

export const memoryDocumentUsage = [
  "memory documents list <layer> [--group name=value ...] [--env <name>] [--project <slug>]",
  "memory documents show <file> [--env <name>] [--project <slug>]",
  "memory documents get <file> [--out <path>] [--env <name>] [--project <slug>]",
  "memory documents add <layer> <path> [--memory-path <path>] [--summary <text>] [--group name=value ...] [--content-type <type>] [--env <name>] [--project <slug>] [--no-wait]",
  "memory documents replace <file> <path> [--revision <id>] [--content-type <type>] [--env <name>] [--project <slug>] [--no-wait]",
  "memory documents pull <layer> --out <folder> [--group name=value ...] [--env <name>] [--project <slug>]",
];
export const reviewDocumentUsage = "memory changes document <change> --path <path> [--suggestion <id>] [--out <path>] [--env <name>] [--project <slug>]";

export const memoryFileId = /^mfile_[A-Za-z0-9_-]+(?![\s\S])/;

export type MemoryDocumentCommand =
  | { action: "list"; groups: MemoryGroups; path: string }
  | { action: "show"; id: string; env: string | undefined }
  | { action: "get"; id: string; env: string | undefined; out: string | undefined }
  | { action: "review"; id: string; path: string; suggestion: string | undefined; env: string | undefined; out: string | undefined }
  | MemoryDocumentUpload
  | { action: "pull"; groups: MemoryGroups; path: string; env: string | undefined; out: string };

export type MemoryDocumentUpload = { id: string; env: string | undefined; localPath: string; contentType: string | undefined; noWait: boolean } & (
  | { action: "add"; memoryPath: string | undefined; groups: MemoryGroups; summary: string | undefined }
  | { action: "replace"; revision: string | undefined }
);

const documentSchema = z.object({
  id: z.string().regex(memoryFileId),
  path: z.string().min(1),
  revision: z.string().min(1),
  filename: z.string().min(1),
  mediaType: z.string().min(1),
  bytes: z.int().nonnegative(),
  sha256: z.string().regex(/^[a-f0-9]{64}(?![\s\S])/),
  hasText: z.boolean(),
});
const documentDetail = z.object({ document: documentSchema });
const documentList = selectedCopy.partial().extend({ documents: z.array(documentSchema) }).refine(
  ({ documents }) => new Set(documents.map(({ id }) => id)).size === documents.length,
);
const openTicket = z.object({ ticket: z.string().min(1).max(100), expiresAt: z.iso.datetime() });
const reviewDocument = documentSchema.pick({ filename: true, mediaType: true, bytes: true });
const reviewEdit = z.object({ path: z.string(), document: reviewDocument.optional() });
const reviewChange = z.object({
  id: z.string(), status: z.string(), edits: z.array(reviewEdit),
  revisions: z.array(reviewEdit.extend({ id: z.string() })).optional(),
});
const originalType = "application/octet-stream";
// B3's D75 routes share the existing Registry upload limit.
const maxDocumentUploadBytes = 25_000_000;
const documentTypes = new Map([
  [".pdf", "application/pdf"], [".txt", "text/plain"], [".md", "text/markdown"], [".csv", "text/csv"],
  [".doc", "application/msword"], [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  [".xls", "application/vnd.ms-excel"], [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".xlsm", "application/vnd.ms-excel.sheet.macroenabled.12"],
  [".ppt", "application/vnd.ms-powerpoint"], [".pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  [".odt", "application/vnd.oasis.opendocument.text"], [".ods", "application/vnd.oasis.opendocument.spreadsheet"],
  [".odp", "application/vnd.oasis.opendocument.presentation"], [".png", "image/png"], [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"], [".gif", "image/gif"], [".webp", "image/webp"],
]);
type MemoryDocument = z.infer<typeof documentSchema>;
type Connection = Parameters<typeof fetchApi>[0] & { url: string };

function documentPath(id: string, env: string | undefined, step = "") {
  return `/v1/memory/documents/${id}${step}${env === undefined ? "" : `?${new URLSearchParams({ env })}`}`;
}

// Match documentPathFor in LittleDB's web/src/lib/memory-documents.ts.
export function documentPathFor(filename: string): string {
  const stem = filename.replace(/\.[^.]*$/, "") || filename;
  const path = stem.normalize("NFKC").toLowerCase()
    .replace(/[\u0000-\u001f\u007f\\/]+/g, "")
    .trim()
    .replace(/[\s_]+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return `${path || "document"}.md`;
}

function validMemoryDocumentPath(path: string) {
  return path.length <= 512 && !/[\\\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== "..");
}

async function documentRequest(connection: Connection, path: string, body?: object, original = false) {
  const target = apiUrl(connection.url, path);
  const response = await fetchApi(connection, body === undefined ? "GET" : "POST", target,
    body === undefined ? undefined : JSON.stringify(body), original ? originalType : "application/json");
  if (response.status === 200) return response;
  if (response.status === 400 && path.includes("/spaces/")) await documentGroupError(response, connection.key, target.searchParams);

  await response.body?.cancel().catch(() => undefined);
  const status = `LittleDB API returned HTTP ${response.status}.`;
  if (response.status === 401) throw new CliError(`${status} LittleDB refused the selected credential.`);
  if (response.status === 403) throw new CliError(`${status} The selected credential lacks access to this shared memory document request.`);
  if (response.status === 404 && original) {
    throw new CliError(`${status} The original is unavailable for this ticket. It may have expired, or the document or access may have changed.`);
  }
  if (response.status === 404) throw new CliError(`${status} The selected shared memory layer or current document was not found.`);
  if (response.status >= 300 && response.status < 400) throw new CliError(`${status} Redirects are disabled.`);
  throw new CliError(status);
}

async function readDocumentJson<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
  const value: unknown = await response.json().catch(() => undefined);
  const result = schema.safeParse(value);
  if (!result.success) throw new CliError("LittleDB returned an invalid memory document response.");
  return result.data;
}

async function currentDocument(connection: Connection, id: string, env: string | undefined) {
  const result = await readDocumentJson(await documentRequest(connection, documentPath(id, env)), documentDetail);
  if (result.document.id !== id) throw new CliError("LittleDB returned metadata for another memory document.");
  return result;
}

async function readUploadFile(path: string) {
  try {
    const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const before = await file.stat();
      if (!before.isFile()) throw new CliError("Choose a regular file to upload.");
      if (before.size < 1) throw new CliError("Choose a non-empty file to upload.");
      if (before.size > maxDocumentUploadBytes) throw documentUploadTooLarge();
      const bytes = new Uint8Array(before.size);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) throw new CliError("The local file changed while it was being read.");
        offset += bytesRead;
      }
      const after = await file.stat();
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        throw new CliError("The local file changed while it was being read.");
      }
      return bytes;
    } finally {
      await file.close();
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("Could not read the local document.");
  }
}

function documentUploadTooLarge() {
  return new CliError(`LittleDB's document upload limit is ${maxDocumentUploadBytes.toLocaleString("en-US")} bytes per upload.`);
}

const verifyBeforeRetry = "Check the current document or shared copy before retrying.";

function documentUploadError(status: number, action: MemoryDocumentUpload["action"]) {
  const prefix = `LittleDB API returned HTTP ${status}.`;
  switch (status) {
    case 400: return new CliError(`${prefix} Check the document upload fields and copy selection.`);
    case 401: return new CliError(`${prefix} LittleDB refused the selected credential.`);
    case 403: return new CliError(`${prefix} The selected credential or memory copy does not allow this document write.`);
    case 404: return new CliError(`${prefix} The selected shared copy or live document was not found in this environment.`);
    case 409: return new CliError(action === "add"
      ? `${prefix} The memory path is occupied or the document changed. List the selected copy before trying again.`
      : `${prefix} The document or its revision changed. Read the current revision before trying again.`);
    case 413: return new CliError(`${prefix} ${documentUploadTooLarge().message}`);
    case 503: return new CliError(`${prefix} Document storage is unavailable. ${verifyBeforeRetry}`);
    default: return new CliError(status >= 300 && status < 400
      ? `${prefix} Redirects are disabled. ${verifyBeforeRetry}` : `${prefix} ${verifyBeforeRetry}`);
  }
}

export async function uploadDocument(connection: Awaited<ReturnType<typeof savedApiConnection>>, command: MemoryDocumentUpload, notice: (line: string) => void) {
  const filename = basename(command.localPath);
  if (!filename || filename.length > 200 || filename === "." || filename === ".." || /[\\/\x00-\x1f\x7f]/.test(filename)) {
    throw new CliError("Choose a document basename of up to 200 characters without path separators or control characters.");
  }
  const extension = extname(filename);
  const contentType = command.contentType ?? documentTypes.get(extension.toLowerCase()) ?? originalType;
  const mediaType = contentType.split(";", 1)[0]!.trim().toLowerCase();
  if (mediaType.length > 127 || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mediaType) || /[\r\n\0]/.test(contentType)) {
    throw new CliError("Supply a valid media type with --content-type.");
  }

  const env = command.env ?? "production";
  const expectedPath = command.action === "add" ? command.memoryPath ?? documentPathFor(filename) : undefined;
  if (expectedPath !== undefined && !validMemoryDocumentPath(expectedPath)) {
    throw new CliError("Supply a relative memory path with --memory-path.");
  }
  if (command.action === "replace" && command.revision !== undefined && (!command.revision || command.revision.length > 200)) {
    throw new CliError("Supply the current document revision with --revision.");
  }
  const data = await readUploadFile(command.localPath);
  const target = command.action === "add"
    ? { kind: "add", spaceId: await resolveLayer(connection, command.id), path: expectedPath, groups: command.groups, env, summary: command.summary }
    : { kind: "replace", fileId: command.id, revision: command.revision, env };
  const sha256 = createHash("sha256").update(data).digest("hex");
  const id = await requestDocumentUploadApproval(connection, { target, filename, bytes: data.byteLength, sha256, mediaType }, command.noWait, notice);
  if (!id) return;

  const unconfirmed = () => new CliError("LittleDB did not confirm the document upload. Repeat the same command with the same sign-in and file to recover it.");
  const url = apiUrl(connection.url, `/v1/approvals/${id}/document-upload`);
  const response = await fetchApi(connection, "PUT", url, data, "application/json", mediaType)
    .catch(() => { throw unconfirmed(); });
  if (response.status !== (command.action === "add" ? 201 : 200)) {
    await response.body?.cancel().catch(() => undefined);
    throw documentUploadError(response.status, command.action);
  }
  const saved = await readDocumentJson(response, documentSchema).catch(() => { throw unconfirmed(); });
  if ((command.action === "replace" && saved.id !== command.id) || (expectedPath !== undefined && saved.path !== expectedPath) ||
      saved.filename !== filename || saved.mediaType !== mediaType || saved.bytes !== data.byteLength || saved.sha256 !== sha256) {
    throw unconfirmed();
  }
  return saved;
}

function localName({ id, filename }: Pick<MemoryDocument, "id" | "filename">) {
  // Only take a simple extension from the uploaded name. Memory paths and the
  // rest of the uploaded name belong in metadata, never in local paths.
  const extension = /\.[A-Za-z0-9]{1,12}(?![\s\S])/.exec(filename)?.[0];
  return id + (extension ?? "");
}

async function saveNewFile(target: string, write: (file: FileHandle) => Promise<void>) {
  const temp = join(dirname(target), `.littledb-${randomUUID()}.tmp`);
  const file = await open(temp, "wx", 0o600).catch(() => {
    throw new CliError("Could not create a temporary file in the selected output directory.");
  });
  try {
    try {
      await write(file);
    } finally {
      await file.close();
    }
    // Publish verified data atomically and refuse existing files and symlinks.
    await link(temp, target);
  } catch (error) {
    if (error instanceof CliError) throw error;
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new CliError("The output file already exists.");
    throw new CliError("Could not save the memory document output.");
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

async function openOriginal(connection: Connection, path: string, selector: object) {
  const proof = await readDocumentJson(await documentRequest(connection, path, selector), openTicket);
  checkTicketExpiry(proof.expiresAt);
  return proof;
}

function checkTicketExpiry(expiresAt: string) {
  if (Date.parse(expiresAt) <= Date.now()) throw new CliError("The memory document ticket expired before download.");
}

async function downloadOriginal(connection: Connection, path: string, selector: object,
  { ticket, expiresAt }: z.infer<typeof openTicket>, expected: { bytes: number; sha256?: string }, target: string) {
  checkTicketExpiry(expiresAt);

  const response = await documentRequest(connection, path, { ...selector, ticket }, true);
  try {
    if (response.headers.get("content-type") !== originalType) {
      throw new CliError("LittleDB did not return a memory document original.");
    }
    await saveNewFile(target, async file => {
      const hash = expected.sha256 === undefined ? undefined : createHash("sha256");
      let length = 0;
      const mismatch = () => new CliError(expected.sha256 === undefined
        ? "The original does not match the waiting document size. Read the current waiting edit before trying again."
        : "The original does not match the listed document size or SHA-256. Run the command again to read current metadata.");
      const stream = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          length += chunk.byteLength;
          if (length > expected.bytes) throw mismatch();
          hash?.update(chunk);
          controller.enqueue(chunk);
        },
      }));
      await pipeline(stream ?? [], file.createWriteStream());
      if (length !== expected.bytes || hash?.digest("hex") !== expected.sha256) throw mismatch();
    });
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}

async function saveOriginal(connection: Connection, document: MemoryDocument, env: string | undefined, target: string) {
  const ticket = await openOriginal(connection, documentPath(document.id, env, "/open"), {});
  await downloadOriginal(connection, documentPath(document.id, env, "/download"), {}, ticket, document, target);
}

async function saveReviewDocument(connection: Connection, command: Extract<MemoryDocumentCommand, { action: "review" }>) {
  const { id, path, suggestion, env, out } = command;
  if (!validMemoryDocumentPath(path)) throw new CliError("Supply the waiting edit's relative memory path with --path.");
  if (!process.env.LITTLEDB_SESSION_TOKEN || /^(?:ldb|ldbm|ldbak)_/.test(connection.key)) {
    throw new CliError("Set LITTLEDB_SESSION_TOKEN to a signed-in person's session with permission to decide this change.");
  }
  const base = `/v1/memory/changes/${id}`;
  const query = env === undefined ? "" : `?${new URLSearchParams({ env })}`;
  const selector = { path, ...(suggestion === undefined ? {} : { suggestion }) };
  // Bracket the metadata read with the server's exact-edit ticket. Redemption
  // rejects an edit that changed after the ticket was issued.
  const ticket = await openOriginal(connection, `${base}/documents/open${query}`, selector);
  const change = await readDocumentJson(await documentRequest(connection, `${base}${query}`), reviewChange);
  const edits = suggestion === undefined ? change.edits.filter(edit => edit.path === path)
    : change.revisions?.filter(edit => edit.id === suggestion && edit.path === path) ?? [];
  const document = edits.length === 1 ? edits[0]?.document : undefined;
  if (change.id !== id || change.status !== "waiting" || !document) {
    throw new CliError("LittleDB did not return a document for the selected waiting edit.");
  }
  const file = await outputPath(out ?? localName({ id: suggestion === undefined ? id : `${id}-${suggestion}`, filename: document.filename }));
  await downloadOriginal(connection, `${base}/documents/download${query}`, selector, ticket, { bytes: document.bytes }, file);
  return { file, sha256Verified: false };
}

async function outputPath(path: string) {
  const absolute = resolve(path);
  const parent = await realpath(dirname(absolute)).catch(() => {
    throw new CliError("Choose an output path with an existing parent directory.");
  });
  return join(parent, basename(absolute));
}

async function pullOriginals(connection: Connection, documents: MemoryDocument[], env: string | undefined, out: string) {
  const folder = await outputPath(out);
  await mkdir(folder, { mode: 0o700 }).catch(() => {
    throw new CliError("Choose a new output folder for memory documents pull.");
  });
  const saved: (MemoryDocument & { localFile: string })[] = [];
  const manifest = join(folder, "manifest.json");
  try {
    for (const document of documents) {
      const localFile = localName(document);
      await saveOriginal(connection, document, env, join(folder, localFile));
      saved.push({ ...document, localFile });
    }
    await saveNewFile(manifest, async file => file.writeFile(`${JSON.stringify({ documents: saved }, null, 2)}\n`));
    return { documents: saved.length, manifest };
  } catch (error) {
    await Promise.allSettled(saved.map(({ localFile }) => unlink(join(folder, localFile))));
    await rmdir(folder).catch(() => undefined);
    throw error;
  }
}

export async function runMemoryDocuments(connection: Connection, command: Exclude<MemoryDocumentCommand, MemoryDocumentUpload>, write: (line: string) => void) {
  if (command.action === "review") return write(JSON.stringify(await saveReviewDocument(connection, command)));
  if (command.action === "list" || command.action === "pull") {
    const result = await readDocumentJson(await documentRequest(connection, command.path), documentList);
    if (result.groups && !groupsAgree(result.groups, command.groups)) {
      throw new CliError("LittleDB did not confirm the selected memory copy.");
    }
    return write(JSON.stringify(command.action === "list" ? result : await pullOriginals(connection, result.documents, command.env, command.out)));
  }
  const { id, env } = command;
  const result = await currentDocument(connection, id, env);
  if (command.action === "show") return write(JSON.stringify(result));

  const file = await outputPath(command.out ?? localName(result.document));
  await saveOriginal(connection, result.document, env, file);
  write(JSON.stringify({ file }));
}
