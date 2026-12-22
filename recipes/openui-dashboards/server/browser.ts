import { randomBytes, randomUUID } from "node:crypto";
import { findViewer, viewerCookie, type DemoViewer } from "../hr/viewers.ts";

const sessionCookie = "hr-session";
const sessionAgeSeconds = 8 * 60 * 60;
type BrowserSession = { id: string; viewer: DemoViewer; expiresAt: number };

const runtime = globalThis as typeof globalThis & {
  pebbleDemoAuth?: { sessions: Map<string, BrowserSession>; cookies: Map<string, string>; toolKey: Uint8Array };
};
const state = runtime.pebbleDemoAuth ??= {
  sessions: new Map(),
  cookies: new Map(),
  toolKey: randomBytes(32),
};
export const toolKey = state.toolKey;

export function localBrowserRequest(request: Request) {
  const host = request.headers.get("host");
  if (process.env.NODE_ENV === "production" || !host ||
    !/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/u.test(host)) return false;
  const origin = request.headers.get("origin");
  return (request.method === "GET" && origin === null) || origin === `http://${host}`;
}

export function sessionById(id: string | undefined) {
  const session = id === undefined ? undefined : state.sessions.get(id);
  if (!session || session.expiresAt <= Date.now()) return undefined;
  return session;
}

function cookieId(request: Request) {
  return /(?:^|;\s*)hr-session=([A-Za-z0-9_-]+)(?:;|$)/u.exec(request.headers.get("cookie") ?? "")?.[1];
}

export function browserSession(request: Request) {
  const cookie = cookieId(request);
  return localBrowserRequest(request) && cookie ? sessionById(state.cookies.get(cookie)) : undefined;
}

export function selectViewer(request: Request, id: string) {
  if (!localBrowserRequest(request)) return undefined;
  const viewer = findViewer(id);
  if (!viewer) return undefined;
  const previous = cookieId(request);
  if (previous) {
    const id = state.cookies.get(previous);
    if (id) state.sessions.delete(id);
    state.cookies.delete(previous);
  }
  for (const [cookie, id] of state.cookies) {
    if (!sessionById(id)) {
      state.cookies.delete(cookie);
      state.sessions.delete(id);
    }
  }
  const session: BrowserSession = {
    id: randomUUID(),
    viewer,
    expiresAt: Date.now() + sessionAgeSeconds * 1000,
  };
  const cookie = randomBytes(32).toString("base64url");
  state.sessions.set(session.id, session);
  state.cookies.set(cookie, session.id);
  const attributes = `Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionAgeSeconds}`;
  return [`${viewerCookie}=${viewer.id}; ${attributes}`, `${sessionCookie}=${cookie}; ${attributes}`];
}
