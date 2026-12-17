import { NAME_PATTERN } from "../agents/protocol.js";
import { CliError, safeMessage, type ServiceConfig as Config } from "./auth.js";
import { commandHint } from "./messages.js";
import { cliFetch as fetch } from "./network.js";

export class ApiError extends CliError {
  constructor(readonly status: number, message: string, readonly apiCode?: string) { super(message); }
}

export function configuredFetch(
  { url, key, project }: Config,
  method: string,
  path: string,
  body: BodyInit | undefined,
  headers: Record<string, string>,
  redirect?: RequestRedirect,
  signal?: AbortSignal,
): Promise<Response> {
  return fetch(`${url}/v1${path}`, {
    method,
    headers: {
      authorization: `Bearer ${key}`,
      // A management key says which LittleDB project; a project key is its own project.
      ...(key.startsWith("ldbm_") && project !== undefined
        ? { "x-littledb-project": project }
        : {}),
      ...headers,
    },
    ...(body === undefined ? {} : { body }),
    ...(redirect === undefined ? {} : { redirect }),
    ...(signal === undefined ? {} : { signal }),
  });
}

export async function configuredApi<T = any>(
  connection: Config,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
  legacy = false,
): Promise<T> {
  const response = await configuredFetch(connection, method, path, body === undefined ? undefined : JSON.stringify(body), {
    ...(body === undefined ? {} : { "content-type": "application/json" }),
    ...extraHeaders,
  });
  const text = await response.text();
  const data =
    text === ""
      ? {}
      : (JSON.parse(text) as { error?: string | { message?: string } });
  if (!response.ok) {
    let detail =
      typeof data.error === "object"
        ? data.error?.message
        : (data.error ?? text);
    if (response.status === 404 && !legacy) {
      const name = /^\/agents\/([^/?#\s]+)(?:[/?#]|$)/.exec(path)?.[1];
      if (name !== undefined && NAME_PATTERN.test(name)) {
        const reason = `No agent named ${name}. Deploy it first: `;
        const deploy = `deploy <folder> --name ${name}`;
        if (detail === reason + commandHint(deploy, true)) {
          detail = reason + commandHint(deploy);
        }
      }
    }
    const message = safeMessage(detail);
    const scopeRefusal =
      response.status === 403 &&
      /\b(?:key|token)\b.*\bscopes?\b|\bscopes?\b.*\b(?:key|token)\b|\b(?:requires?|needs?|missing|insufficient)\b.*\b(?:read|deploy|manage)\b.*\bscope/i.test(
        message,
      );
    const hint = scopeRefusal
      ? ` Run ${commandHint("login", legacy)} and ask an organization owner or admin to approve the required scope.`
      : "";
    throw new ApiError(response.status, `${response.status}: ${message}${hint}`);
  }
  return data as T;
}
