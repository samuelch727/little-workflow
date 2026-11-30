const encoder = new TextEncoder();
const connectionPattern = /^[A-Za-z0-9_-]{1,100}$/;
const identifierPattern = /^[A-Za-z0-9_-]{8,100}$/;
const memoryKeyPattern = /^[a-z][a-z0-9_-]{0,31}$/u;
const reservedMemoryKeys = new Set(["person", "agent", "scope"]);
// Matches the managed service's lut3 verifier. HMAC-SHA256 takes 43 base64url characters.
const maxTokenLength = 24_000;
const invalidClaims = "Invalid lut3 token claims.";

export type SignUserTokenOptions = {
  user: string;
  connection: string;
  expiresInSeconds?: number;
  jti?: string;
  use?: "chat" | "delete";
  op?: string;
  /** Layer keys from the application's authenticated backend. */
  keys?: Readonly<Record<string, string>> | undefined;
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
    throw new Error("A non-empty lut3 secret is required.");
  }

  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new Error(invalidClaims);
  }
  const { user, connection, expiresInSeconds = 300, jti, use = "chat", op, name } = options;
  if (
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
  })));
  const message = `lut3.${payload}`;
  if (message.length + 44 > maxTokenLength) throw new Error(invalidClaims);
  const subtle = globalThis.crypto.subtle;
  const material = await subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  const key = await subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: encoder.encode("littledb/user-token/lut3/v1"),
    },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  const signature = await subtle.sign("HMAC", key, encoder.encode(message));
  return `${message}.${base64url(new Uint8Array(signature))}`;
}
