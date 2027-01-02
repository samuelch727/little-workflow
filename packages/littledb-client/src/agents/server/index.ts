import { parseMemoryRoles } from "../../memory-roles.js";

const encoder = new TextEncoder();
const connectionPattern = /^[A-Za-z0-9_-]{1,100}$/;
const identifierPattern = /^[A-Za-z0-9_-]{8,100}$/;
const groupPattern = /^[a-z][a-z0-9_-]{0,31}$/u;
/** Memory and spend already use these names for something of their own. */
const takenGroups = ["user", "person", "agent", "scope", "model", "purpose"];
// Matches the managed service's lut4 verifier. HMAC-SHA384 takes 64 base64url characters.
const maxTokenLength = 24_000;
const invalidClaims = "Invalid lut4 token claims.";
const invalidGroups = `groups takes up to 20 names with a text value each, such as { org: "acme" }. A name has up to 32 lowercase letters, digits, "_" or "-". A value has up to 200 characters, without "/". These names are taken: ${takenGroups.join(", ")}.`;
const keysAreGroups = "Pass groups instead of keys.";
const paramsTooLarge = "The signed user token would exceed the token size limit. Pass fewer or smaller params.";
const sealedInfo = "littledb/user-token/lut4/sealed/v1";
const paramsRefreshInfo = "littledb/user-token/params-refresh/v1";
const turnCallbackInfo = "littledb/user-token/turn-callback/v1";
const signedRequestWindowMs = 300_000;
const signedBodyDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type AgentEventData = null | boolean | number | string | readonly AgentEventData[] | { readonly [key: string]: AgentEventData };

type UserTokenParam = null | boolean | number | string | readonly UserTokenParam[] |
  { readonly [key: string]: UserTokenParam | undefined };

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
  const url = connectionRoute(connectionUrl, "/webhooks/http");
  const body = JSON.stringify({ id: event.id, event: event.event, data: event.data, userToken: event.userToken });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-384" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${timestamp}.${body}`)));
  const signature = Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  return (options.fetch ?? fetch)(url, { method: "POST", redirect: "manual", body,
    headers: { "content-type": "application/json", "x-littledb-timestamp": timestamp, "x-littledb-signature": `sha384=${signature}` },
    ...(options.signal === undefined ? {} : { signal: options.signal }) });
}

function connectionRoute(connectionUrl: string | URL, path: string): URL {
  const url = new URL(connectionUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new TypeError("Use an HTTP or HTTPS connection URL.");
  if (url.username || url.password || url.search || url.hash) throw new TypeError("Use the connection URL without credentials, query or fragment.");
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`;
  return url;
}

export type ShareWorkflowOptions = {
  /** The signed-in user, whose own workflow it is. */
  readonly user: string;
  /** The user's groups, as in their chat token. */
  readonly groups?: Readonly<Record<string, string>> | undefined;
  /** The name that people see beside the workflow. */
  readonly name?: string | undefined;
  /** The workflow's name, as `agent.workflows.list()` gives it. */
  readonly workflow: string;
  /**
   * Who may use it: everyone who uses the agent, the people in these groups, or nobody else (`null`).
   * A user can share only with groups that they are in themselves.
   */
  readonly people: "everyone" | Readonly<Record<string, string>> | null;
  /**
   * Groups that `people` reaches across, such as `["team"]` for every team of the user's customer. People share a
   * workflow only with those who have the same groups as they do. That holds for each group that keeps things apart in
   * your project, unless you name it here. Name the group that is your customer only if a workflow may reach all customers.
   */
  readonly across?: readonly string[] | undefined;
  /** Other agents of the project that may offer it to those people. */
  readonly agents?: readonly string[] | undefined;
};

/**
 * Share a user's workflow, or change who may use it. With `people: null` and no agents, it is the user's own again.
 * Call it from a server, after your own check that this user may share: a chat token can't do this.
 * The response is 409 while the user has not run the workflow yet, or when someone shares another one with this name.
 */
export async function shareWorkflow(
  connectionUrl: string | URL,
  secret: string,
  share: ShareWorkflowOptions,
  options: { fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<Response> {
  const { user, groups, name, workflow, people, across, agents = [] } = share;
  if ((share as { keys?: unknown }).keys !== undefined) throw new Error(keysAreGroups);
  const url = connectionRoute(connectionUrl, `/workflows/${encodeURIComponent(workflow)}/share`);
  const connection = /\/c\/([^/]+)\/workflows\/[^/]+\/share$/.exec(url.pathname)?.[1] ?? "";
  const token = await signUserToken(secret, { user, connection, use: "share", groups, name, expiresInSeconds: 60 });
  return (options.fetch ?? fetch)(url, { method: "POST", redirect: "manual", body: JSON.stringify({ people, agents, across }),
    headers: { "content-type": "application/json", "x-little-user": token },
    ...(options.signal === undefined ? {} : { signal: options.signal }) });
}

export type SignUserTokenOptions = {
  user: string;
  connection: string;
  expiresInSeconds?: number;
  jti?: string;
  /** What the token is good for: `chat` (the default), deleting the user's data, or sharing their workflows. */
  use?: "chat" | "delete" | "share";
  op?: string;
  /**
   * What this person belongs to, from your backend, such as `{ org: "acme", plan: "pro" }`. The names are yours.
   * `db.spend({ by: ["org", "user"] })` adds up what each combination cost, and a memory layer can keep one copy per group.
   */
  groups?: Readonly<Record<string, string>> | undefined;
  /** Memory roles verified by your backend. Token holders can read these names. */
  roles?: readonly string[] | undefined;
  /**
   * Display name the person is known by, 1 to 200 characters without control characters.
   * Never use a private name. Anyone who holds the token, including the browser,
   * can read every claim except the encrypted parameters.
   *
   * When a managed chat loads personal memory, the planned integration will use this name
   * in the personal folder description in the person's own chat and as their label in
   * LittleDB's People view for authorized members of the project team.
   */
  name?: string | undefined;
  /**
   * Backend-provided parameters for this chat turn, encrypted in transit through the browser.
   * Undefined object properties are omitted.
   */
  params?: Readonly<Record<string, UserTokenParam | undefined>> | undefined;
};

export type ParamsRefreshContext = {
  readonly user: string;
  readonly connection: string;
  readonly chatId: string;
  readonly reason: "tool" | "turn-start";
};

type ParamsRefreshOptions = Omit<SignUserTokenOptions, "user" | "connection" | "use" | "op"> &
  Partial<Pick<SignUserTokenOptions, "user" | "connection">>;

/** Verify a LittleDB refresh request and return a chat token from the developer's backend. */
export function paramsRefreshRoute(
  secret: string | readonly string[],
  handler: (context: ParamsRefreshContext) => ParamsRefreshOptions | null | Promise<ParamsRefreshOptions | null>,
): (request: Request) => Promise<Response> {
  const secrets = typeof secret === "string" ? [secret] : [...secret];
  return async (request) => {
    let verified: Awaited<ReturnType<typeof verifyRefreshRequest>>;
    try {
      verified = await verifyRefreshRequest(request, secrets);
    } catch {
      return new Response(null, { status: 401 });
    }
    if (verified === undefined) return new Response(null, { status: 401 });

    const { context, signingSecret } = verified;
    try {
      const options = await handler(context);
      const headers = { "cache-control": "no-store" };
      if (options === null) return Response.json({ signedOut: true }, { headers });
      if (typeof options !== "object" || Array.isArray(options)) return new Response(null, { status: 500 });
      const token = await signUserToken(signingSecret, {
        ...options, user: context.user, connection: context.connection, use: "chat",
      });
      return Response.json({ token }, { headers });
    } catch {
      return new Response(null, { status: 500 });
    }
  };
}

/** A turn that a trigger or a schedule started, once it has ended. */
export type TurnCallback = {
  /** Every try for one turn carries the same ID. */
  readonly id: string;
  readonly chatId: string;
  /** The person the turn ran for, as your backend signed them. A schedule or a developer trigger has none. */
  readonly user?: string;
  readonly startedBy: { readonly kind: "trigger" | "schedule"; readonly id: string };
  /** The deployment that ran the turn. */
  readonly version: {
    readonly agent: string; readonly branch: string; readonly id: string; readonly number: number; readonly production?: boolean;
  };
} & (
  | { readonly status: "completed"; readonly reply: string }
  | { readonly status: "failed" | "waiting"; readonly reply?: undefined }
);

/** Verify a LittleDB turn callback and hand it to your backend. LittleDB tries again when the handler throws. */
export function turnCallbackRoute(
  secret: string | readonly string[],
  handler: (turn: TurnCallback) => unknown,
): (request: Request) => Promise<Response> {
  const secrets = typeof secret === "string" ? [secret] : [...secret];
  return async (request) => {
    let turn: TurnCallback | undefined;
    try {
      turn = turnCallback((await verifySignedRequest(request, secrets, turnCallbackInfo))?.payload);
    } catch {
      return new Response(null, { status: 401 });
    }
    if (turn === undefined) return new Response(null, { status: 401 });
    try {
      await handler(turn);
      return new Response(null, { status: 204 });
    } catch {
      return new Response(null, { status: 500 });
    }
  };
}

function turnCallback(payload: Record<string, unknown> | undefined): TurnCallback | undefined {
  if (payload === undefined) return undefined;
  const { id, chatId, user, startedBy, status, reply, version } = payload;
  const starter = startedBy as Record<string, unknown> | null | undefined;
  if (typeof id !== "string" || id === "" || typeof chatId !== "string" || chatId === "" ||
      (user !== undefined && typeof user !== "string") ||
      (starter?.kind !== "trigger" && starter?.kind !== "schedule") || typeof starter.id !== "string" ||
      (status === "completed" ? typeof reply !== "string" : status !== "failed" && status !== "waiting") ||
      version === null || typeof version !== "object") return undefined;
  return Object.freeze(payload) as TurnCallback;
}

async function verifyRefreshRequest(
  request: Request,
  secrets: readonly string[],
): Promise<{ context: ParamsRefreshContext; signingSecret: string } | undefined> {
  const verified = await verifySignedRequest(request, secrets, paramsRefreshInfo);
  if (verified === undefined) return undefined;
  const { id, user, connection, chatId, reason } = verified.payload;
  if (typeof id !== "string" || id === "" || typeof chatId !== "string" || chatId === "" ||
      typeof user !== "string" || user.length < 1 || user.length > 200 || /\p{Surrogate}/u.test(user) ||
      typeof connection !== "string" || !connectionPattern.test(connection) ||
      (reason !== "tool" && reason !== "turn-start")) return undefined;
  return { context: Object.freeze({ user, connection, chatId, reason }), signingSecret: verified.signingSecret };
}

/** The JSON object of a request that LittleDB signed with one of the user secrets in the last five minutes. */
async function verifySignedRequest(
  request: Request,
  secrets: readonly string[],
  info: string,
): Promise<{ payload: Record<string, unknown>; signingSecret: string } | undefined> {
  if (request.method !== "POST") return undefined;
  const timestamp = request.headers.get("x-littledb-timestamp");
  const hex = /^sha384=([0-9a-f]{96})$/i.exec(request.headers.get("x-littledb-signature") ?? "")?.[1];
  if (hex === undefined || timestamp === null || !/^\d{1,12}$/.test(timestamp) ||
      Math.abs(Date.now() - Number(timestamp) * 1000) > signedRequestWindowMs) return undefined;

  const body = await request.arrayBuffer();
  const prefix = encoder.encode(`${timestamp}.`);
  const message = new Uint8Array(prefix.length + body.byteLength);
  message.set(prefix);
  message.set(new Uint8Array(body), prefix.length);
  const signature = Uint8Array.from(hex.match(/../g)!, byte => Number.parseInt(byte, 16));
  const subtle = globalThis.crypto.subtle;
  let signingSecret: string | undefined;
  for (const candidate of secrets) {
    if (typeof candidate !== "string" || candidate === "" || /\p{Surrogate}/u.test(candidate)) continue;
    const material = await subtle.importKey("raw", encoder.encode(candidate), "HKDF", false, ["deriveKey"]);
    const key = await deriveUserHmacKey(subtle, material, info, "verify");
    if (await subtle.verify("HMAC", key, signature, message)) {
      signingSecret = candidate;
      break;
    }
  }
  if (signingSecret === undefined) return undefined;

  const payload: unknown = JSON.parse(signedBodyDecoder.decode(body));
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return { payload: payload as Record<string, unknown>, signingSecret };
}

function checkedGroups(value: SignUserTokenOptions["groups"]): SignUserTokenOptions["groups"] {
  if (value === undefined) return undefined;
  if (value === null || Object.prototype.toString.call(value) !== "[object Object]") throw new Error(invalidGroups);
  const entries = Object.entries(value);
  if (entries.length > 20 || entries.some(([key, text]) =>
    !groupPattern.test(key) || takenGroups.includes(key) ||
    typeof text !== "string" || text.length < 1 || text.length > 200 || /[\/\p{Cc}]/u.test(text)
  )) throw new Error(invalidGroups);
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype === null || prototype === Object.prototype) return true;
  const constructor = Object.getOwnPropertyDescriptor(prototype, "constructor")?.value;
  return Object.getPrototypeOf(prototype) === null && typeof constructor === "function" &&
    Function.prototype.toString.call(constructor) === Function.prototype.toString.call(Object);
}

function encodeParams(params: unknown): Uint8Array<ArrayBuffer> {
  let json = '{"params":';
  const active = new Set<object>();
  const stack: { value: object; keys: (string | symbol)[]; index: number; array: boolean; wroteEntry: boolean }[] = [];

  function write(text: string): void {
    json += text;
    // Once the plaintext exceeds the token limit, the encoded envelope cannot fit.
    if (json.length > maxTokenLength) throw new Error(paramsTooLarge);
  }

  // Walk data properties without invoking accessors or toJSON. Use a stack so the
  // token size limit is the only depth bound, and native JSON escaping for each leaf.
  function append(value: unknown): void {
    if (value === null || typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))) {
      write(Object.is(value, -0) ? "-0" : JSON.stringify(value));
      return;
    }
    const array = Array.isArray(value);
    if (!(array || isPlainObject(value)) || active.has(value)) throw new Error(invalidClaims);
    const keys = Reflect.ownKeys(value);
    // Arrays must have exactly their indices and length as own properties.
    if (array && keys.length !== value.length + 1) throw new Error(invalidClaims);
    active.add(value);
    stack.push({ value, keys, index: 0, array, wroteEntry: false });
    write(array ? "[" : "{");
  }

  try {
    if (!isPlainObject(params) || Array.isArray(params)) throw new Error(invalidClaims);
    append(params);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      if (frame.index === frame.keys.length - (frame.array ? 1 : 0)) {
        write(frame.array ? "]" : "}");
        active.delete(frame.value);
        stack.pop();
        continue;
      }
      const key = frame.array ? String(frame.index) : frame.keys[frame.index];
      frame.index++;
      if (typeof key !== "string") throw new Error(invalidClaims);
      const property = Object.getOwnPropertyDescriptor(frame.value, key);
      if (!property || !("value" in property) || (!frame.array && !property.enumerable)) throw new Error(invalidClaims);
      if (!frame.array && property.value === undefined) continue;
      if (frame.wroteEntry) write(",");
      if (!frame.array) write(`${JSON.stringify(key)}:`);
      append(property.value);
      frame.wroteEntry = true;
    }
  } catch (error) {
    if (json.length > maxTokenLength) throw error;
    throw new Error(invalidClaims);
  }
  return encoder.encode(`${json}}`);
}

async function sealParams(
  subtle: SubtleCrypto,
  material: CryptoKey,
  plaintext: Uint8Array<ArrayBuffer>,
  claims: { sub: string; aud: string; iat: number; exp: number },
): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-384", salt, info: encoder.encode(sealedInfo) },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const additionalData = encoder.encode(JSON.stringify([sealedInfo, claims.sub, claims.aud, claims.iat, claims.exp]));
  const ciphertextAndTag = new Uint8Array(await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData, tagLength: 128 }, key, plaintext,
  ));
  const bytes = new Uint8Array(salt.length + iv.length + ciphertextAndTag.length);
  bytes.set(salt);
  bytes.set(iv, salt.length);
  bytes.set(ciphertextAndTag, salt.length + iv.length);
  return base64url(bytes);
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
  // Without this check, old code would sign people into no group, and they would share one memory.
  if ((options as { keys?: unknown }).keys !== undefined) throw new Error(keysAreGroups);
  const { user, connection, expiresInSeconds = 300, jti, use = "chat", op, name, params } = options;
  const roles = parseMemoryRoles(options);
  if (
    roles === null ||
    typeof user !== "string" || user.length < 1 || user.length > 200 ||
    typeof connection !== "string" || !connectionPattern.test(connection) ||
    Object.hasOwn(options, "chat") || Object.hasOwn(options, "sealed") ||
    !isWholeSecond(nowSeconds) || !isWholeSecond(expiresInSeconds) ||
    expiresInSeconds < 1 || expiresInSeconds > 3_600 ||
    (jti !== undefined && !isIdentifier(jti)) ||
    (use !== "chat" && use !== "delete" && use !== "share") ||
    (use === "delete" ? !isIdentifier(op) : op !== undefined) ||
    (use !== "chat" && params !== undefined) ||
    (name !== undefined && (typeof name !== "string" || name.length < 1 || name.length > 200 || /\p{Cc}/u.test(name)))
  ) {
    throw new Error(invalidClaims);
  }
  const expiresAt = nowSeconds + expiresInSeconds;
  if (!Number.isSafeInteger(expiresAt)) {
    throw new Error(invalidClaims);
  }

  const claims = {
    sub: user,
    aud: connection,
    iat: nowSeconds,
    exp: expiresAt,
    jti,
    use: use === "chat" ? undefined : use,
    op,
    keys: checkedGroups(options.groups),
    name,
    roles,
  };
  const plaintext = params === undefined ? undefined : encodeParams(params);
  if (plaintext !== undefined && plaintext.length > maxTokenLength) throw new Error(paramsTooLarge);
  const subtle = globalThis.crypto.subtle;
  const material = await subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  const sealed = plaintext === undefined ? undefined : await sealParams(subtle, material, plaintext, claims);
  const payload = base64url(encoder.encode(JSON.stringify({ ...claims, sealed })));
  const message = `lut4.${payload}`;
  if (message.length + 65 > maxTokenLength) throw new Error(params === undefined ? invalidClaims : paramsTooLarge);
  const key = await deriveUserHmacKey(subtle, material, "littledb/user-token/lut4/v1", "sign");
  const signature = await subtle.sign("HMAC", key, encoder.encode(message));
  return `${message}.${base64url(new Uint8Array(signature))}`;
}

function deriveUserHmacKey(subtle: SubtleCrypto, material: CryptoKey, info: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-384",
      salt: new Uint8Array(0),
      info: encoder.encode(info),
    },
    material,
    { name: "HMAC", hash: "SHA-384", length: 384 },
    false,
    [usage],
  );
}
