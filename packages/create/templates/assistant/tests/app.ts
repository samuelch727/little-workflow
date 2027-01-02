import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

/** What the tests share: this app with an empty database, called through its own routes. */

process.env.DATA_FOLDER = mkdtempSync(join(tmpdir(), "assistant-"));
delete process.env.NEXT_PUBLIC_AGENT_URL;
delete process.env.LITTLEDB_USER_SECRET;
const printed = mock.method(console, "log", () => {}).mock;
mock.method(console, "warn", () => {});
/** The last mail. Without a mail service it is printed in the terminal. */
export const lastMail = () => String(printed.calls.at(-1)!.arguments[0]);

export const root = fileURLToPath(new URL("..", import.meta.url));
export const site = "http://127.0.0.1:3000";
export type Handler = (request: Request, context: { params: Promise<object> }) => Promise<Response>;

/** Finds the route of an address, the way Next.js does. */
function routeOf(path: string): [file: string, params: object] {
  const [, name, ...rest] = path.split("/").slice(1).map(decodeURIComponent);
  if (name === "built-apps" && rest[0] === "back") return ["api/built-apps/back/[[...state]]", { state: rest.slice(1) }];
  if (name === "built-apps" && ["calls", "keys", "inside"].includes(rest[0]!)) return [`api/built-apps/${rest[0]}`, {}];
  if (name === "built-apps" && rest.length) return [`api/built-apps/[id]${rest[1] ? `/${rest[1]}` : ""}`, { id: rest[0] }];
  if (name === "app" && rest.length) return rest[1] ? ["api/app/update/[file]", { file: rest[1] }] : ["api/app/update", {}];
  if (name === "auth") return ["api/auth/[...all]", {}];
  if (name === "agent") return ["api/agent/[...path]", { path: rest }];
  if (name === "groups" && rest[0] === "live") return ["api/groups/live", {}];
  if (name === "apps" && rest[1]) return [`api/apps/[id]/${rest[1]}`, { id: rest[0] }];
  if (name === "documents" && rest[0] === "new") return ["api/documents/new", {}];
  if (name === "documents" && rest[2]) return ["api/documents/[id]/pictures/[picture]", { id: rest[0], picture: rest[2] }];
  if (name === "documents" && rest[1]) return [`api/documents/[id]/${rest[1]}`, { id: rest[0] }];
  if (name === "inputs" && rest[1]) return [`api/inputs/[id]/${rest[1]}`, { id: rest[0] }];
  if (name === "arrivals") return ["api/arrivals/[key]", { key: rest[0] }];
  if (name === "databases" && rest[1]) return [`api/databases/[id]/${rest[1]}`, { id: rest[0] }];
  if (name === "pages" && rest[1]) return [`api/pages/[id]/${rest[1]}`, { id: rest[0] }];
  if (["files", "databases", "people", "pages", "documents", "assistants", "groups", "functions", "inputs", "skills", "apps", "better-workflows"].includes(name!) && rest.length) return [`api/${name}/[id]`, { id: rest[0] }];
  if (name === "workflows") return ["api/workflows/[name]", { name: rest[0] }];
  return [`api/${name}`, {}];
}

type Call = { cookie?: string; body?: unknown; file?: Blob; origin?: string; signal?: AbortSignal | null; headers?: Record<string, string> };

/** Calls a route. `body` is sent as JSON, and a `file` as it is, from the app's own page. */
export async function call(method: string, path: string, { cookie, body, file: upload, origin = site, signal, headers }: Call = {}) {
  const url = new URL(path, site);
  const [file, params] = routeOf(url.pathname);
  const route = await import(pathToFileURL(join(root, "app", file, "route.ts")).href) as Record<string, Handler>;
  return route[method]!(new Request(url, {
    method, signal,
    headers: { host: url.host, origin, "content-type": "application/json", ...cookie && { cookie }, ...headers },
    body: upload ?? (body === undefined ? undefined : JSON.stringify(body)),
  }), { params: Promise.resolve(params) });
}

export const cookieOf = (response: Response) => response.headers.getSetCookie().map(cookie => cookie.split(";")[0]).join("; ");

type Row = { id: string; name: string; email: string; role: string; team: string; state: string };
export const people = async (admin: string) => (await (await call("GET", "/api/people", { cookie: admin })).json() as { people: Row[] }).people;
export const find = async (admin: string, email: string) => (await people(admin)).find(person => person.email === email);

/** Invites a person and lets them join. */
export async function member(admin: string, name: string, change: { role?: string; team?: string } = {}) {
  const email = `${name.toLowerCase()}@company.example`;
  const invited = await call("POST", "/api/people", { cookie: admin, body: { email, role: "member", team: "Workshop", ...change } });
  assert.equal(invited.status, 200);
  const { link } = await invited.json() as { link: string };
  const invitation = link.split("/").at(-1)!;
  const joined = await call("POST", "/api/join", { body: { invitation, name, password: "a long password" } });
  assert.equal(joined.status, 200);
  return { cookie: cookieOf(joined), email, invitation, id: (await find(admin, email))!.id };
}

/** Pretends the assistant is deployed, for one test. */
export function connect(t: { after(run: () => void): void }, more: Record<string, string> = {}) {
  const env = { NEXT_PUBLIC_AGENT_URL: "https://agents.example/c/lc_test", LITTLEDB_USER_SECRET: "a secret for tests only", ...more };
  Object.assign(process.env, env);
  t.after(() => { for (const name of Object.keys(env)) delete process.env[name]; });
}
