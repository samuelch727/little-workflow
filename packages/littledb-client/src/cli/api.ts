import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { missingGroups, type MemoryDiagnosticInput } from "../memory-groups.js";
import { CliError, savedApiConnection } from "./auth.js";
import { apiApprovalUsage, approvalRoute, parseApprovalJson, requestApproval } from "./approvals.js";
import { commandHint } from "./messages.js";

export const apiUsage = `api <METHOD> /v1/<route> [--data <json> | --data @file] [--project <slug>]\n  ${apiApprovalUsage}`;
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
        approve: { type: "boolean", multiple: true },
        "no-wait": { type: "boolean", multiple: true },
        reason: { type: "string", multiple: true },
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
  const [rawMethod, path, json] = positionals;
  const approve = values.approve?.[0];
  if (
    rawMethod === undefined || path === undefined || positionals.length > (approve ? 3 : 2) ||
    (!approve && (values.reason || values["no-wait"])) || (json !== undefined && values.data) ||
    (values.approve?.length ?? 0) > 1 || (values["no-wait"]?.length ?? 0) > 1 || (values.reason?.length ?? 0) > 1 ||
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
  return { method, path, data, json, approve, reason: values.reason?.[0], noWait: values["no-wait"]?.[0], project: values.project?.[0] };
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

export function apiUrl(origin: string, path: string): URL {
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

/** LittleDB's answer when a saved sign-in asks for something only a person may do there. */
const browserOnly = "Do this in LittleDB in your browser. A terminal sign-in can't.";
const appKeysOnly = "A terminal makes keys for apps, with ingest, resolve and feedback only. Make other keys in the browser.";

const missingSubject = [
  { status: 404, code: "not_found", message: "Harness or workflow not found" },
  { status: 404, code: "not_found", message: "Harness or workflow not found." },
];
/** Whether LittleDB answers that the agent or workflow in the address does not exist. */
export function saysMissingSubject(status: number, body: unknown) {
  const { code, message } = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error ?? {};
  return missingSubject.some(entry => entry.status === status && entry.code === code && entry.message === message);
}
export class SubjectNotFoundError extends CliError {}
export class ApiResponseError extends CliError {
  constructor(readonly status: number, message: string) {
    super(message);
  }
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
  { status: 400, code: "bad_request", message: "Personal layers cannot learn from past chats." },
  { status: 401, code: "invalid_api_key", message: "Management key is invalid, expired or revoked." },
  { status: 403, code: "forbidden", message: "This needs an admin." },
  { status: 403, code: "forbidden", message: browserOnly },
  { status: 403, code: "forbidden", message: appKeysOnly },
  {
    status: 403, code: "forbidden", message: "This needs the project:admin permission.",
    copy: "This needs a project admin, or an organization key with manage scope. An admin can also do it in LittleDB in the browser.",
  },
  { status: 400, code: "bad_request", message: "Say who may read and write this shared layer with access." },
  ...missingSubject,
  { status: 409, code: "too_many_running", message: "Three chats are already working. Wait for one to finish, or stop one." },
  { status: 409, code: "conflict", message: "Respond to pending actions in the app first." },
  { status: 403, code: "forbidden", message: "Only admins can open this layer." },
  {
    status: 403, code: "forbidden", message: "Open the person's memory to see its files.",
    copy: "This layer keeps separate memory for each person. Use littledb memory people open <user> --layer <layer>.",
  },
  {
    status: 400, code: "bad_request", message: "This layer has one copy for each set of key values. Say which one with keys.",
    copy: "This layer has one copy for each set of key values. Pass --group name=value for each of its groups.",
  },
  {
    status: 400, code: "bad_request", message: "Say what belongs in the layer and what does not before publishing it.",
    copy: "Say what belongs in the layer and what does not before publishing it: " +
      `littledb api PATCH /v1/memory/layers/<layer> --data '{"belongs":"...","notFor":"..."}'.`,
  },
  { status: 409, code: "conflict", message: "Only a draft memory layer can be published." },
  { status: 409, code: "conflict", message: "Nothing waits for your answer here." },
  { status: 409, code: "conflict", message: "It has ended already." },
  {
    status: 409, code: "conflict",
    message: "The agent runs another model by now, so this comparison no longer counts. Start it again.",
  },
  { status: 409, code: "conflict", message: "An archived agent cannot attach memory layers." },
  { status: 409, code: "conflict", message: "System agents and the LittleDB reviewer cannot attach memory layers." },
  ...["read", "write", "ingest", "resolve", "feedback", "admin"].map((scope) => ({
    status: 403, code: "forbidden", message: `This needs the "${scope}" permission.`,
  })),
];

type PublicProblem = (status: number, body: unknown) => { code: string; message: string | undefined } | undefined;

async function readPublicDiagnostic(publicProblem: PublicProblem | undefined, response: Response, showTidyConflict: boolean, memory?: MemoryDiagnosticInput & { key: string }) {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const tidyConflict = showTidyConflict && response.status === 409;
  if (!response.body) return;
  if (mediaType !== "application/json" || (!publicProblem && !tidyConflict && !publicErrors.some(({ status }) => status === response.status))) {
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
    if (publicProblem) {
      const problem = publicProblem(response.status, body);
      return problem?.message ? { code: problem.code, message: problem.message, copy: undefined } : undefined;
    }
    const { code, message } = body?.error ?? {};
    if (memory && response.status === 400 && code === "bad_request" && missingGroups(message, [memory.key], memory)) {
      return { code, message, copy: undefined };
    }
    // The Tidy now contract supplies a store-authored reason for this refusal.
    if (tidyConflict && code === "conflict" && typeof message === "string" && message.trim() && !/[\p{Cc}\p{Cf}]/u.test(message)) {
      return { code, message, copy: undefined };
    }
    const known = publicErrors.find(({ status, code, message }) =>
      status === response.status && code === body?.error?.code && message === body?.error?.message
    );
    // Commands with their own public sentences also keep the server's exact wording for known errors.
    return publicProblem && known?.copy ? { ...known, copy: undefined } : known;
  } catch {
    return undefined;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export async function documentGroupError(response: Response, key: string, query: URLSearchParams) {
  const problem = await readPublicDiagnostic(undefined, response, false, { key, query });
  if (problem && missingGroups(problem.message, [key], { query })) throw new CliError(`LittleDB API returned HTTP 400. ${problem.message}`);
}

export async function runApi(argv: string[], write: (line: string) => void) {
  const args = parseApiArgs(argv);
  if (!args) return write(`Usage: ${commandHint(apiUsage)}`);

  if (args.approve) {
    if (!approvalRoute(args.method, args.path)) throw new CliError("This action is unavailable for browser approval.");
    const raw = args.data === undefined ? args.json ?? "{}" : await jsonBody(args.data);
    const body = parseApprovalJson(raw);
    return requestApproval({ project: args.project, noWait: args.noWait, write },
      [{ method: args.method, path: args.path, body }], args.reason);
  }
  const connection = await savedApiConnection(args.project);
  const target = apiUrl(connection.url, args.path);
  const body = args.data === undefined ? undefined : await jsonBody(args.data);
  const json = await requestApi(connection, args.method, target, body, { usingSavedLogin: true });
  // Preserve the response data, including numeric precision and whitespace.
  if (json !== undefined) write(json);
}

export async function fetchApi(
  { key, project, organization }: { key: string; project?: string | undefined; organization?: string | undefined },
  method: string,
  target: URL,
  body?: BodyInit,
  accept = "application/json",
  contentType = "application/json",
) {
  return fetch(target, {
    method,
    redirect: "manual",
    headers: {
      accept,
      authorization: `Bearer ${key}`,
      ...(project === undefined ? {} : { "x-littledb-project": project }),
      ...(organization === undefined ? {} : { "x-littledb-org": organization }),
      ...(body === undefined ? {} : { "content-type": contentType }),
    },
    ...(body === undefined ? {} : { body }),
  }).catch(() => {
    throw new CliError("Could not send the LittleDB API request.");
  });
}

export async function requestApi(
  connection: Parameters<typeof fetchApi>[0],
  method: string,
  target: URL,
  body?: string,
  { usingSavedLogin = false, showTidyConflict = false, publicProblem }: {
    usingSavedLogin?: boolean; showTidyConflict?: boolean; publicProblem?: PublicProblem;
  } = {},
) {
  const response = await fetchApi(connection, method, target, body);
  if (!response.ok) {
    const publicDiagnostic = readPublicDiagnostic.bind(null, publicProblem);
    const status = `LittleDB API returned HTTP ${response.status}`;
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new CliError(`${status}. Redirects are disabled.`);
    }
    const diagnostic = await readPublicDiagnostic(publicProblem, response, showTidyConflict,
      !usingSavedLogin && target.pathname.startsWith("/v1/memory/") ? { key: connection.key, query: target.searchParams, body } : undefined);
    if (missingSubject.some(entry => entry === diagnostic)) throw new SubjectNotFoundError(`${status}.`);
    const message = diagnostic ? `${status} (${diagnostic.code}). ${diagnostic.copy ?? diagnostic.message}` : `${status}.`;
    let hint = "";
    if (response.status === 403 && usingSavedLogin) {
      let canRequest = false;
      try {
        canRequest = !!approvalRoute(method, target.pathname + target.search, JSON.parse(body ?? "{}"));
      } catch { /* Invalid JSON. */ }
      hint = canRequest
        ? " This action needs a person's approval. Use api --approve to request browser review."
        : diagnostic?.message === browserOnly || diagnostic?.message === appKeysOnly ? "" : " The saved sign-in lacks permission for this request.";
    }
    throw new ApiResponseError(response.status, message + hint);
  }
  if (method === "HEAD" || response.status === 204 || response.status === 205) return;

  const json = await response.text().catch(() => {
    throw new CliError("Could not read the LittleDB API response.");
  });
  try {
    JSON.parse(json);
  } catch {
    throw new CliError("LittleDB API returned invalid JSON.");
  }
  return json;
}
