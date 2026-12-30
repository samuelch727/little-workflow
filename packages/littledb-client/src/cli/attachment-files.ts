import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { redactSecretValues } from "../network-diagnostics.js";
import { CliError, safeMessage, type ServiceConfig } from "./auth.js";
import { tableCell } from "./format.js";
import { formatCliError } from "./network.js";
import { configuredFetch } from "./service-api.js";

export const traceFilesUsage = "traces files <traceId> [--out <dir>] [--json] [--project <slug>]";
export const datasetFilesUsage = "datasets files <datasetId> <itemId> [--out <dir>] [--json] [--project <slug>]";

type Attachment = {
  sha256: string;
  mediaType: string;
  filename?: string;
  bytes?: number;
  available: boolean;
};
type FileListing = { traceId?: string; files: Attachment[] };
type TraceDetail = { trace?: { harness?: string | null; userId?: string | null; sessionId?: string | null } };

const extensions = new Map([
  ["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"],
  ["image/gif", "gif"], ["application/pdf", "pdf"],
]);

function extensionOf({ mediaType, filename }: Attachment): string {
  return extensions.get(mediaType) ?? /\.([a-z0-9]{1,10})$/i.exec(typeof filename === "string" ? filename : "")?.[1]?.toLowerCase() ?? "bin";
}

function validId(id: unknown): id is string {
  return typeof id === "string" && id !== "" && id !== "." && id !== "..";
}

function chatFileRoute({ trace }: TraceDetail): string | undefined {
  const ids = [trace?.harness, trace?.userId, trace?.sessionId];
  if (!ids.every(validId)) return;
  const [agent, user, chat] = ids.map(encodeURIComponent);
  return `/agents/${agent}/users/${user}/chats/${chat}/files`;
}

async function checkDownload(response: Response): Promise<void> {
  if (response.ok) return;
  if (response.status >= 300 && response.status < 400) {
    throw new CliError(`Agents service ${response.status}: The file download redirected.`);
  }
  const contentType = response.headers.get("content-type") ?? "";
  let message: string | undefined;
  if (contentType.includes("json")) {
    const data = await response.json().catch(() => undefined) as { error?: string | { message?: string } } | undefined;
    message = typeof data?.error === "string" ? data.error : data?.error?.message;
  } else if (contentType.startsWith("text/plain")) {
    message = await response.text();
  }
  throw new CliError(`Agents service ${response.status}: ${message || response.statusText || "File download failed."}`);
}

async function saveFile(
  connection: ServiceConfig, downloadPath: string, dir: string, file: Attachment, subject: string,
): Promise<string> {
  const response = await configuredFetch(connection, "GET", downloadPath, undefined, {}, "manual");
  try {
    await checkDownload(response);
    await mkdir(dir, { recursive: true });
    const path = join(dir, `${file.sha256}.${extensionOf(file)}`);
    const temp = join(dir, `.${randomUUID()}.tmp`);
    const handle = await open(temp, "wx", 0o600);
    try {
      const hash = createHash("sha256");
      const bytes = response.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          hash.update(chunk);
          controller.enqueue(chunk);
        },
      }));
      try {
        await pipeline(bytes ?? [], handle.createWriteStream());
      } finally {
        await handle.close();
      }
      if (hash.digest("hex") !== file.sha256) {
        throw new CliError(`The agents service returned other bytes than the ${subject} names.`);
      }
      await rename(temp, path);
      return path;
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  } finally {
    await response.body?.cancel().catch(() => undefined);
  }
}

export async function runAttachmentFiles(
  source: { kind: "trace" | "dataset"; path: string },
  dir: string | undefined,
  json: boolean,
  { read, agents, key }: { read: <T>(path: string) => Promise<T>; agents: () => Promise<ServiceConfig>; key: string },
): Promise<void> {
  const dataset = source.kind === "dataset";
  const result = await read<FileListing>(`${source.path}/files`);
  const write = (line: string) => process.stdout.write(`${safeMessage(line, [key])}\n`);
  const writeJson = (value: FileListing) => process.stdout.write(`${redactSecretValues(JSON.stringify(value, null, 2), [key])}\n`);
  if (dir === undefined) {
    if (json) writeJson(result);
    else if (!result.files.length) write(dataset ? "This test case names no files." : "This trace names no chat files.");
    else {
      write("SHA256\tTYPE\tNAME\tBYTES\tAVAILABLE");
      for (const { sha256, mediaType, filename, bytes, available } of result.files) {
        write([sha256, mediaType, filename, bytes, available === true ? "yes" : "no"].map(tableCell).join("\t"));
      }
    }
    return;
  }

  const chatRoute = dataset ? undefined : chatFileRoute(await read<TraceDetail>(source.path));
  function downloadPath(sha256: string): string {
    if (dataset) {
      if (!validId(result.traceId) || result.traceId.includes(key)) {
        throw new CliError("LittleDB did not return the test case's source trace.");
      }
      return `/file-pins/${encodeURIComponent(result.traceId)}/${sha256}`;
    }
    if (!chatRoute) throw new CliError("LittleDB did not return the trace's managed chat identifiers.");
    return `${chatRoute}/${sha256}?scope=any`;
  }

  const files: (Attachment & { path?: string })[] = [];
  let connection: Promise<ServiceConfig> | undefined;
  let failed = false;
  for (const file of result.files) {
    const label = [file.sha256, file.filename].map(tableCell).join("\t");
    let path: string | undefined;
    if (file.available !== true) {
      if (!json) write(`${label}\tnot available`);
    } else {
      try {
        if (typeof file.sha256 !== "string" || !/^[a-f0-9]{64}(?![\s\S])/.test(file.sha256)) {
          throw new CliError("LittleDB returned an invalid SHA-256 digest.");
        }
        const route = downloadPath(file.sha256);
        path = await saveFile(await (connection ??= agents()), route, dir, file, dataset ? "test case" : "trace");
        if (!json) write([path, file.filename].map(tableCell).join("\t"));
      } catch (error) {
        failed = true;
        const message = error instanceof CliError ? error.message : formatCliError(error);
        const reason = `${label}\t${tableCell(message)}`;
        if (json) process.stderr.write(`${safeMessage(reason, [key])}\n`);
        else write(reason);
      }
    }
    files.push(path === undefined ? file : { ...file, path });
  }
  if (json) writeJson({ ...result, files });
  if (failed) throw new CliError(dataset ? "Some test case files could not be saved." : "Some trace files could not be saved.");
}
