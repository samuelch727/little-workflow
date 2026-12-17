import { parseMemoryRoles } from "../../memory-roles.js";

const encoder = new TextEncoder();
const connectionPattern = /^[A-Za-z0-9_-]{1,100}$/;
const identifierPattern = /^[A-Za-z0-9_-]{8,100}$/;
const memoryKeyPattern = /^[a-z][a-z0-9_-]{0,31}$/u;
const reservedMemoryKeys = new Set(["person", "agent", "scope"]);
// Matches the managed service's lut4 verifier. HMAC-SHA384 takes 64 base64url characters.
const maxTokenLength = 24_000;
const invalidClaims = "Invalid lut4 token claims.";

export type AgentEventData = null | boolean | number | string | readonly AgentEventData[] | { readonly [key: string]: AgentEventData };

export type AgentEvent = {
  readonly id: string;
  readonly event: string;
  readonly data: AgentEventData;
  readonly userToken?: string;
};

/** Sign and send one event from a server. Reuse the same ID and payload when retrying. */
export async function sendAgentEvent(
  connectionUrl: string | URL,
  secret: string,
  event: AgentEvent,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Response> {
  if (!secret) throw new TypeError("A non-empty WEBHOOK_SECRET is required.");
  const url = new URL(connectionUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("Use an HTTP or HTTPS connection URL.");
  if (url.username || url.password || url.search || url.hash) throw new TypeError("Use the connection URL without credentials, query or fragment.");
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/webhooks/http`;
  const body = JSON.stringify({ id: event.id, event: event.event, data: event.data, userToken: event.userToken });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-384" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`)));
  const signature = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  return (options.fetch ?? fetch)(url, { method: "POST", redirect: "error", body,
    headers: { "content-type": "application/json", "x-littledb-timestamp": timestamp, "x-littledb-signature": `sha384=${signature}` },
    ...(options.signal === undefined ? {} : { signal: options.signal }) });
}

export type SignUserTokenOptions = {
  user: string;
  connection: string;
  expiresInSeconds?: number;
  jti?: string;
  use?: "chat" | "delete";
  op?: string;
  /** Layer keys from the application's authenticated backend. */
  keys?: Readonly<Record<string, string>> | undefined;
  /** Memory roles verified by your backend. Token holders can read these names. */
  roles?: readonly string[] | undefined;
  /**
   * Display name the person is known by, 1 to 200 characters without control characters.
   * Never use a private name. The SDK signs the token without encrypting it, so anyone
   * who holds it, including the browser, can read its claims.
   *
   * When a managed chat loads personal memory, the planned integration will use this name
   * in the personal folder description in the person's own chat and as their label in
   * LittleDB's People view for authorized members of the project team.
   */
  name?: string | undefined;
};

function checkedMemoryKeys(value: SignUserTokenOptions["keys"]): SignUserTokenOptions["keys"] {
  if (value === undefined) return undefined;
  if (value === null || Object.prototype.toString.call(value) !== "[object Object]") throw new Error(invalidClaims);
  const entries = Object.entries(value);
  if (entries.length > 20 || entries.some(([key, text]) =>
    !memoryKeyPattern.test(key) || reservedMemoryKeys.has(key) ||
    typeof text !== "string" || text.length < 1 || text.length > 200 || /[\/\p{Cc}]/u.test(text)
  )) throw new Error(invalidClaims);
  return Object.fromEntries(entries);
}

function isIdentifier(value: unknown): value is string {
  return typeof value === "string" && identifierPattern.test(value);
}

function isWholeSecond(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Sign a user token for one connection on a backend with Web Crypto. */
export async function signUserToken(
  secret: string,
  options: SignUserTokenOptions,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("A non-empty lut4 secret is required.");
  }

  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new Error(invalidClaims);
  }
  const { user, connection, expiresInSeconds = 300, jti, use = "chat", op, name } = options;
  const roles = parseMemoryRoles(options);
  if (
    roles === null ||
    typeof user !== "string" || user.length < 1 || user.length > 200 ||
    typeof connection !== "string" || !connectionPattern.test(connection) ||
    Object.hasOwn(options, "chat") || Object.hasOwn(options, "sealed") ||
    !isWholeSecond(nowSeconds) || !isWholeSecond(expiresInSeconds) ||
    expiresInSeconds < 1 || expiresInSeconds > 3_600 ||
    (jti !== undefined && !isIdentifier(jti)) ||
    (use !== "chat" && use !== "delete") ||
    (use === "delete" ? !isIdentifier(op) : op !== undefined) ||
    (name !== undefined && (typeof name !== "string" || name.length < 1 || name.length > 200 || /\p{Cc}/u.test(name)))
  ) {
    throw new Error(invalidClaims);
  }
  const expiresAt = nowSeconds + expiresInSeconds;
  if (!Number.isSafeInteger(expiresAt)) {
    throw new Error(invalidClaims);
  }

  const payload = base64url(encoder.encode(JSON.stringify({
    sub: user,
    aud: connection,
    iat: nowSeconds,
    exp: expiresAt,
    jti,
    use: use === "delete" ? use : undefined,
    op,
    keys: checkedMemoryKeys(options.keys),
    name,
    roles,
  })));
  const message = `lut4.${payload}`;
  if (message.length + 65 > maxTokenLength) throw new Error(invalidClaims);
  const subtle = globalThis.crypto.subtle;
  const material = await subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  const key = await subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-384",
      salt: new Uint8Array(0),
      info: encoder.encode("littledb/user-token/lut4/v1"),
    },
    material,
    { name: "HMAC", hash: "SHA-384", length: 384 },
    false,
    ["sign"],
  );
  const signature = await subtle.sign("HMAC", key, encoder.encode(message));
  return `${message}.${base64url(new Uint8Array(signature))}`;
}
