import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { appSecret } from "../auth.ts";

// What an app gives Pebble for a person, and the app's own key, are kept sealed. Only this app opens them, with a key
// that it makes from BETTER_AUTH_SECRET. With another secret they can't be opened any more, and people sign in again.

const key = () => createHmac("sha256", appSecret()).update("built apps").digest();

/** `of` says whose it is. Moved to another place, it doesn't open. */
export function seal(value: unknown, of: string) {
  const start = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key(), start).setAAD(Buffer.from(of));
  const sealed = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return Buffer.concat([start, cipher.getAuthTag(), sealed]).toString("base64url");
}

export function unseal<T>(sealed: string, of: string): T | undefined {
  const bytes = Buffer.from(sealed, "base64url");
  try {
    const cipher = createDecipheriv("aes-256-gcm", key(), bytes.subarray(0, 12), { authTagLength: 16 }).setAAD(Buffer.from(of)).setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString("utf8")) as T;
  } catch {
    return undefined;
  }
}

/** For what stands in an address and must not be read back from the database. */
export const hashOf = (text: string) => createHash("sha256").update(text).digest("base64url");
