import { signUserToken } from "@little-stack/littledb/agents/server";
import { type browserSession } from "./browser.ts";
import { signHrToken } from "./hr-token.ts";

type Session = NonNullable<ReturnType<typeof browserSession>>;

export function connectedConnection(address: string | undefined) {
  if (!address) return undefined;
  try {
    const url = new URL(address);
    const connection = /^\/c\/([\w-]+)\/?$/u.exec(url.pathname)?.[1];
    if (!connection || url.username || url.password || url.search || url.hash) return undefined;
    if (url.protocol === "https:" || url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return connection;
  } catch { /* Invalid configuration is handled by the route. */ }
  return undefined;
}

export async function connectedToken(session: Session, connection: string, secret: string) {
  const hrToken = await signHrToken(session);
  return signUserToken(secret, {
    // A fresh identity per demo sign-in isolates connected chats on viewer switches.
    user: session.id,
    connection,
    expiresInSeconds: 120,
    params: { hrToken },
  });
}
