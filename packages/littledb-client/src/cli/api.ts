import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { CliError, savedApiConnection } from "./auth.js";
import { commandHint } from "./messages.js";

export const apiUsage = "api <METHOD> <path> [--data <json> | --data @file] [--project <slug>]";
const methods = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]);

function parseApiArgs(argv: string[]) {
  const usage = () => new CliError(`Usage: ${commandHint(apiUsage)}`);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        data: { type: "string", multiple: true },
        project: { type: "string", multiple: true },
        help: { type: "boolean" },
        verbose: { type: "boolean" },
      },
    });
  } catch {
    // Argument errors can include the raw path or data.
    throw usage();
  }
  const { values, positionals } = parsed;
  if (values.help) return undefined;
  const [rawMethod, path] = positionals;
  if (
    rawMethod === undefined || path === undefined || positionals.length !== 2 ||
    (values.data?.length ?? 0) > 1 || (values.project?.length ?? 0) > 1
  ) {
    throw usage();
  }
  const method = rawMethod.toUpperCase();
  if (!methods.has(method)) throw new CliError("Choose GET, HEAD, OPTIONS, POST, PUT, PATCH, or DELETE.");
  const data = values.data?.[0];
  if (data !== undefined && (method === "GET" || method === "HEAD")) {
    throw new CliError("Use --data with a method that accepts a request body.");
  }
  return { method, path, data, project: values.project?.[0] };
}

function isPathSegment(segment: string): boolean {
  if (!/^[A-Za-z0-9._~!$&'()*+,=:@%-]+$/.test(segment)) return false;
  try {
    // Reject delimiters, dot segments and nested escapes after decoding as well.
    const decoded = decodeURIComponent(segment).normalize("NFKC");
    return decoded !== "." && decoded !== ".." && decoded === decoded.trim() &&
      !/[\/\\?#%;\p{Cc}\p{Cf}]/u.test(decoded);
  } catch {
    return false;
  }
}

function apiUrl(origin: string, path: string): URL {
  const invalid = () => new CliError("Use a canonical /v1/<route> path on your LittleDB origin.");
  const pathname = path.split("?", 1)[0]!;
  if (
    !pathname.startsWith("/v1/") || !/^[\x21-\x7e]+$/.test(path) ||
    /[#\\]|%(?![a-f0-9]{2})/i.test(path) ||
    !pathname.slice("/v1/".length).split("/").every(isPathSegment)
  ) {
    throw invalid();
  }
  const target = new URL(path, origin);
  if (target.href !== origin + path) throw invalid();
  return target;
}

async function jsonBody(data: string): Promise<string> {
  let body = data;
  if (data.startsWith("@")) {
    try {
      body = await readFile(data.slice(1), "utf8");
    } catch {
      throw new CliError("Could not read the --data file.");
    }
  }
  try {
    JSON.parse(body);
  } catch {
    throw new CliError("Provide valid JSON with --data.");
  }
  return body;
}

// Match public REST errors by status, code, and exact message. The server
// may also return these codes with messages that contain request values.
const publicErrors: readonly { status: number; code: string; message: string; copy?: string }[] = [
  {
    status: 400, code: "bad_request", message: "Invalid request",
    copy: "Invalid request. Check the JSON fields and query parameters against the route requirements.",
  },
  {
    status: 400, code: "bad_request", message: "Body must be JSON",
    copy: "Body must be JSON. Supply it with --data.",
  },
  { status: 401, code: "invalid_api_key", message: "Management key is invalid, expired or revoked." },
  { status: 403, code: "forbidden", message: "This needs an admin." },
  ...["read", "write", "ingest", "feedback", "admin"].map((scope) => ({
    status: 403, code: "forbidden", message: `This needs the "${scope}" permission.`,
  })),
];

async function publicDiagnostic(response: Response) {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (!response.body) return;
  if (mediaType !== "application/json" || !publicErrors.some(({ status }) => status === response.status)) {
    await response.body.cancel().catch(() => undefined);
    return;
  }

  const reader = response.body.getReader();
  const bytes = new Uint8Array(16 * 1024);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.length > bytes.length) return;
      bytes.set(value, length);
      length += value.length;
    }
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    const body = JSON.parse(json) as { error?: { code?: unknown; message?: unknown } } | null;
    return publicErrors.find(({ status, code, message }) =>
      status === response.status && code === body?.error?.code && message === body?.error?.message
    );
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function runApi(argv: string[], write: (line: string) => void) {
  const args = parseApiArgs(argv);
  if (!args) return write(`Usage: ${commandHint(apiUsage)}`);

  const { url, key, project } = await savedApiConnection(args.project);
  const target = apiUrl(url, args.path);
  const body = args.data === undefined ? undefined : await jsonBody(args.data);
  const response = await fetch(target, {
    method: args.method,
    redirect: "manual",
    headers: {
      accept: "application/json",
      authorization: `Bearer ${key}`,
      "x-littledb-project": project,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body }),
  }).catch(() => {
    throw new CliError("Could not send the LittleDB API request.");
  });

  if (!response.ok) {
    const status = `LittleDB API returned HTTP ${response.status}`;
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new CliError(`${status}. Redirects are disabled.`);
    }
    const diagnostic = await publicDiagnostic(response);
    const message = diagnostic ? `${status} (${diagnostic.code}). ${diagnostic.copy ?? diagnostic.message}` : `${status}.`;
    const hint = response.status === 403 ? " The saved sign-in lacks permission for this request." : "";
    throw new CliError(message + hint);
  }
  if (args.method === "HEAD" || response.status === 204 || response.status === 205) return;

  const json = await response.text().catch(() => {
    throw new CliError("Could not read the LittleDB API response.");
  });
  try {
    JSON.parse(json);
  } catch {
    throw new CliError("LittleDB API returned invalid JSON.");
  }
  // Preserve the response data, including numeric precision and whitespace.
  write(json);
}
