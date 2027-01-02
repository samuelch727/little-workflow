/**
 * Connect a website to a LittleDB agent with its connection URL.
 *
 * ```ts
 * const patient = littleAgent("https://agents.example.com/c/lc_...");
 *
 * // React and AI SDK: the URL is the whole backend.
 * const chat = useChat({ id, transport: patient.transport({ tools, context: { caseId } }) });
 *
 * // No framework:
 * const chat = patient.chat({ tools, onChange: render });
 * await chat.send("Hello doctor");
 * ```
 *
 * Tools that change the page are defined here, next to the UI they change: `uiTool` gives the
 * model a description and an input schema, and `run` does the work in the browser. The agent's
 * turn waits for the result, so the model knows what happened.
 *
 * No dependencies (AI SDK's types only, nothing at runtime); also served by the service as
 * `/client.js` for pages without a bundler.
 */
import type { ChatTransport, JSONValue, UIMessage, UIMessageChunk as AIUIMessageChunk } from "ai";
import {
  PARAMS_REFRESH_CHUNK_TYPE, type ChatRequestBody, type ChatSummary as StoredChatSummary,
  type ConnectionInfo, type JsonSchema, type PageToolSpec, type ParamsRefreshBody, type ParamsRefreshResponse,
  type StopBody, type StopChatOptions, type ToolResultBody, type UploadFileResponse, type WireFilePart, type WireUIMessage,
} from "../protocol.js";
import {
  attachmentHash, decodeFileDataUrl, fitAttachment, isAttachmentUrl, messageBytes, prepareAttachment, prepareMessageAttachments, uploadBlob,
  type AgentUploadFile, type Attachment, type ResizeImages, type UploadFileOptions,
} from "./attachments.js";
import { chatFileKind } from "../chat-file-types.js";
import { retryAfterSeconds } from "../../retry-after.js";
import { AttachmentLimits, byteLimit, sha256, type LimitSource } from "./attachment-limits.js";
import { MAX_TOOL_INPUT_PREVIEW_LENGTH, parsePartialJson } from "./partial-json.js";
import { lostReply, repeated, steadyReply, untilSilent, type Connection, type ReplySource } from "./steady-reply.js";
import { answerOf } from "./tool-content.js";

export { toolContent, type ToolContent, type ToolContentPart } from "./tool-content.js";

export type { AgentUploadFile, ResizeImages, UploadFileOptions } from "./attachments.js";
export type { UploadFileResponse, WireFilePart } from "../protocol.js";
export type { AgentLimitError, AgentLimitErrorCode, ConnectionInfo, GitHubPullRequestContext, StopChatOptions } from "../protocol.js";

/** How long to wait before a tool's result is sent once more. */
const RESULT_RETRY_AFTER_MS = [500, 2_000, 5_000];

/** An HTTP error from the service, including limit details a page can use to offer a retry. */
export class LittleAgentError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly maxBytes: number | undefined;
  readonly maxMessageBytes: number | undefined;
  readonly maxBytesWithSha256: number | undefined;

  constructor(message: string, status: number, details: {
    code?: string | undefined;
    retryAfterSeconds?: number | undefined;
    maxBytes?: number | undefined;
    maxMessageBytes?: number | undefined;
    maxBytesWithSha256?: number | undefined;
  } = {}) {
    super(message);
    this.name = "LittleAgentError";
    this.status = status;
    this.code = details.code;
    this.retryAfterSeconds = details.retryAfterSeconds;
    this.maxBytes = details.maxBytes;
    this.maxMessageBytes = byteLimit(details.maxMessageBytes);
    this.maxBytesWithSha256 = byteLimit(details.maxBytesWithSha256);
  }
}

/** A Standard Schema with JSON Schema output (Zod 4, Valibot, ArkType), or plain JSON Schema. */
export type ToolInputSchema<T> =
  | {
      readonly "~standard": {
        readonly validate: (value: unknown) => { value: T; issues?: undefined } | { issues: readonly { message: string }[] } | Promise<{ value: T; issues?: undefined } | { issues: readonly { message: string }[] }>;
        readonly jsonSchema?: { readonly input: (options: { target: string }) => JsonSchema };
      };
    }
  | JsonSchema;

export type ToolRunContext = {
  readonly toolCallId: string;
  readonly chatId: string;
  readonly signal: AbortSignal | undefined;
};

/** A tool the page defines: the model sees `description` and `input`, the browser runs `run`. */
export type UITool<TInput = any, TOutput = unknown> = {
  readonly kind: "ui-tool";
  readonly description: string;
  readonly input: ToolInputSchema<TInput> | undefined;
  readonly run: (input: TInput, context: ToolRunContext) => TOutput | Promise<TOutput>;
};

/** What `tools` takes: page-defined `uiTool`s, and plain functions that run the agent's own client tools. */
export type PageTools = Readonly<Record<string, UITool | ((input: any, context: ToolRunContext) => unknown)>>;

export function uiTool<TInput = any, TOutput = unknown>(definition: {
  description: string;
  input?: ToolInputSchema<TInput>;
  run: (input: TInput, context: ToolRunContext) => TOutput | Promise<TOutput>;
}): UITool<TInput, TOutput> {
  return { kind: "ui-tool", description: definition.description, input: definition.input, run: definition.run };
}

export type LittleAgentOptions = {
  /**
   * Who the user is. A signed token from your backend, or a function returning one.
   * The client calls a function again when the agent asks to refresh session parameters.
   * Omit it for anonymous visitors: a random id kept in this browser.
   */
  readonly user?: string | (() => string | Promise<string>) | undefined;
  readonly fetch?: typeof fetch | undefined;
  /**
   * The client asks for the chat's limits before its first upload. The browser uses
   * the smaller of the service's image edge and your maxSide, if either is set,
   * and fits to the service's byte limits. Pass false to disable both fits.
   */
  readonly resizeImages?: ResizeImages | undefined;
};

export type ChatOptions = {
  /** Tools this page runs. */
  readonly tools?: PageTools | undefined;
  /** Sent with every message; the agent's code reads it as `extraBody` (a case id, the current page). */
  readonly context?: Readonly<Record<string, unknown>> | (() => Readonly<Record<string, unknown>>) | undefined;
  /**
   * Run `tools` also for a reply that `reconnectToStream` reads. Without it only the page that sent the message runs
   * them, so a page that is loaded again doesn't run them twice. Turn it on where somebody else sent the message, such
   * as in a server that runs the tools of a chat an agent started. The reply is read from its start, so a call that has
   * its result already comes again: go by its `toolCallId`. The first result of a call counts.
   */
  readonly runToolsOnReconnect?: boolean | undefined;
};

/** The parts of an AI SDK `UIMessageChunk` this client reads. */
export type UIMessageChunk = { readonly type: string; readonly [key: string]: unknown };

/** AI SDK's `ChatTransport`, what `useChat({ transport })` takes. */
export type LittleChatTransport = ChatTransport<UIMessage>;

export type ChatSummary = StoredChatSummary & {
  /** The app's saved JSON metadata, when present. */
  readonly metadata?: JSONValue;
};

export type ChatPageOptions = {
  /** Omit for the first page. Pass the previous page's cursor to continue. */
  readonly cursor?: string | null | undefined;
  /** Maximum number of chats to return, up to 100. */
  readonly limit?: number | undefined;
};

export type ChatPage = {
  readonly chats: ChatSummary[];
  /** The cursor for the next page, or null at the end. */
  readonly cursor: string | null;
};

export type ChatUpdate = {
  /** At most 200 characters. */
  readonly title?: string | undefined;
  /** At most 4 KB when serialized to JSON. */
  readonly metadata?: JSONValue | undefined;
};

/** One check of a trigger. The page gets how it ended, never what it read. */
export type AgentTriggerCheck = { readonly at: string; readonly result: "quiet" | "fired" | "failed" };

/** Something the agent watches for the signed-in user, or does at a time they asked for. */
export type AgentTrigger = {
  readonly id: string;
  /** The chat it answers in, or null when it opens a new one each time. */
  readonly chatId: string | null;
  readonly description: string | null;
  /** `pending` waits for approval. `disarmed` is over, such as a reminder that has fired. */
  readonly status: "armed" | "paused" | "pending" | "disarmed" | "suspended" | "failed";
  readonly when:
    | { readonly kind: "every"; readonly every: string }
    | { readonly kind: "cron"; readonly cron: string; readonly timezone: string }
    | { readonly kind: "at"; readonly at: string }
    | { readonly kind: "event" };
  readonly nextAt: string | null;
  readonly lastCheck: AgentTriggerCheck | null;
  readonly lastFiredAt: string | null;
  /** A spending cap skips its checks until then. */
  readonly skippedUntil: string | null;
  /** The last seven days, in UTC, oldest first. A day without a check is left out. */
  readonly days: readonly { readonly date: string; readonly checks: number; readonly fires: number }[];
};

export type AgentTriggerDetails = AgentTrigger & {
  /** The last checks, newest first. */
  readonly checks: readonly AgentTriggerCheck[];
};

export type AgentTriggerPage = {
  /** False when the agent can't set triggers. True with an empty list means none are set yet. */
  readonly enabled: boolean;
  readonly triggers: readonly AgentTrigger[];
  /** Pass it to `list` for the next page, or null at the end. */
  readonly nextCursor: string | null;
};

/** The signed-in user's own triggers. An unknown id is a `LittleAgentError` with status 404. */
export type AgentTriggers = {
  list(options?: { readonly cursor?: string | null | undefined }): Promise<AgentTriggerPage>;
  get(id: string): Promise<AgentTriggerDetails>;
  pause(id: string): Promise<AgentTriggerDetails>;
  resume(id: string): Promise<AgentTriggerDetails>;
  remove(id: string): Promise<void>;
};

/** One run of a workflow. The page gets the user's own runs only. */
export type AgentWorkflowRun = {
  readonly id: string;
  /** The chat it ran in. */
  readonly chatId: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly status: "running" | "completed" | "failed" | "stopped";
  readonly input: unknown;
  readonly output?: unknown;
  readonly error?: string;
  readonly steps: readonly AgentWorkflowRunStep[];
  /** The steps it followed, where they differ from the workflow's steps of now. */
  readonly planned?: readonly AgentWorkflowStep[];
};

export type AgentWorkflowRunStep = {
  /** The step's id. Inside a parallel or repeated step, it starts with that step's own path. */
  readonly path: string;
  readonly id: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly status: AgentWorkflowRun["status"];
  readonly input?: unknown;
  readonly output?: unknown;
  readonly error?: string;
};

export type AgentWorkflowStep = {
  readonly id: string;
  /** Such as `tool.call`, `ai.generate`, `code.run`, `parallel` or `decision`. */
  readonly uses: string;
  /** The steps it waits for. */
  readonly needs: readonly string[];
  readonly tool?: string;
  readonly model?: string;
  /** What a model step is asked to do. */
  readonly prompt?: string;
  /** Its input, with `{{ }}` where a value comes from the run or an earlier step. */
  readonly input?: unknown;
  readonly steps?: readonly AgentWorkflowStep[];
};

/** A workflow that the agent made for the signed-in user, or that someone shares with them. */
export type AgentWorkflow = {
  /** The name of its tool, such as `monday_briefing`. */
  readonly name: string;
  readonly id: string;
  /** Says exactly which version this is. A better version that LittleDB proposes names in `from` the one that it improves. */
  readonly hash?: string;
  readonly description: string;
  readonly revision: number;
  readonly changedAt: string;
  /** The agent's tools that it may use. */
  readonly tools: readonly string[];
  /** The user's own last run. */
  readonly lastRun: { readonly at: string; readonly status: AgentWorkflowRun["status"] } | null;
  /** The agent that made it and runs it. */
  readonly agent: string;
  /** Who shares it with this user. Null for their own. */
  readonly from: { readonly name: string | null } | null;
  /** A file in the agent's `workflows/` folder, so everyone who talks with the agent has it. Nobody shares or removes it here. */
  readonly builtIn?: true;
  /** Whom the user shares it with, and the revision those people have. Set by `shareWorkflow` on your server. */
  readonly shared: {
    readonly people: "everyone" | Readonly<Record<string, string>> | null;
    /** The groups that it reaches across, as `shareWorkflow` got them. */
    readonly across?: readonly string[];
    readonly agents: readonly string[];
    readonly revision: number;
  } | null;
};

export type AgentWorkflowDetails = AgentWorkflow & {
  readonly inputSchema: unknown;
  readonly outputSchema: unknown;
  /** The rules that its runs keep to, in the agent's words. */
  readonly policy?: string;
  /** Null until its first run has planned them, and for a `builtIn` one until the user has run it. */
  readonly steps: readonly AgentWorkflowStep[] | null;
  /** The user's own last runs, newest first. */
  readonly runs: readonly AgentWorkflowRun[];
};

/** The workflows that the signed-in user can run in a chat. An unknown name is a `LittleAgentError` with status 404. */
export type AgentWorkflows = {
  list(): Promise<readonly AgentWorkflow[]>;
  get(name: string): Promise<AgentWorkflowDetails>;
  /** Delete one of the user's own. The people they shared it with lose it too. */
  remove(name: string): Promise<void>;
};

export type LittleAgent = {
  readonly url: string;
  /** Which agent, branch and version the URL serves, and the client tools it declares. */
  info(): Promise<ConnectionInfo>;
  /** For AI SDK's `useChat({ transport })` (React, Vue, Svelte). */
  transport(options?: ChatOptions): LittleChatTransport;
  /** A chat without a framework. */
  chat(options?: ChatOptions & { id?: string; onChange?: (messages: WireUIMessage[], status: ChatStatus) => void }): LittleChat;
  /** A page of the user's chats with this agent, newest first. */
  chats(options: ChatPageOptions): Promise<ChatPage>;
  /** Update the supplied title or metadata on an existing chat. */
  updateChat(chatId: string, update: ChatUpdate): Promise<void>;
  /** A chat's messages, to show it again (`useChat({ messages })`). Traced replies carry `metadata.littledb.traceId`. */
  history(chatId: string): Promise<UIMessage[]>;
  deleteChat(chatId: string): Promise<void>;
  /**
   * The user pressed Stop: the chat's reply ends at once, for every page that reads it. `messageId` is
   * the user message whose reply it is. Left out, it is the reply that runs.
   *
   * With `useChat`, call it beside `stop()`. That alone only ends the page's reading: the agent works
   * on for ten seconds, because `useChat` does the same when a page is only drawn again.
   *
   * What the agent wrote until it hears of the Stop is a little more than the page shows. With `shown`
   * the chat keeps only that. With `steer` the user writes more to their question, and didn't give it up.
   */
  stopChat(chatId: string, messageId?: string, options?: StopChatOptions): Promise<void>;
  /** What the agent watches for this user: list, pause, resume and remove. */
  readonly triggers: AgentTriggers;
  /** The workflows this user can run: list, open and remove. */
  readonly workflows: AgentWorkflows;
  /** Upload a file to this chat and return the part to put in a message. */
  uploadFile(chatId: string, file: AgentUploadFile, options?: UploadFileOptions): Promise<WireFilePart>;
  /** Read a file reference back with the same user identity as this chat. */
  readFile(chatId: string, part: { readonly url: string }): Promise<Blob>;
};

export type ChatStatus = "ready" | "streaming" | "error";

export type LittleChat = {
  readonly id: string;
  /** Traced assistant replies carry `metadata.littledb.traceId`, including partial stopped replies. */
  readonly messages: readonly WireUIMessage[];
  readonly status: ChatStatus;
  readonly error: string | undefined;
  /** The original error. HTTP refusals expose the code and any retryAfterSeconds or attachment limits. */
  readonly errorDetails: Error | undefined;
  /** Sends a user message and resolves when the agent's turn ends. */
  send(message: string | { readonly text?: string; readonly files?: readonly AgentUploadFile[] }): Promise<void>;
  /** Loads the chat's earlier messages from the service. */
  load(): Promise<void>;
  /** Ends the reply at once. A page that is only closed doesn't: its reply goes on, and `load` shows it later. */
  stop(): void;
};

export function littleAgent(url: string, options: LittleAgentOptions = {}): LittleAgent {
  // Resolve relative URLs once. A later change to the page base must never
  // redirect an upload or its digest. Query strings and fragments would
  // swallow the attachment route appended below.
  const connection = new URL(url, globalThis.document?.baseURI ?? globalThis.location?.href);
  if (!["http:", "https:"].includes(connection.protocol) || connection.username || connection.password || /[?#]/.test(connection.href)) {
    throw new Error("Invalid agent connection URL.");
  }
  const base = connection.href.replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  const fromDestination = (response: Response, path: string) =>
    !response.redirected && (!response.url || response.url === new URL(`${base}${path}`).href);
  type Session = { user: string; limits: AttachmentLimits };
  let current: Session | undefined;
  let anonymous: string | undefined;

  // Capture the identity once per operation. An in-flight response for an old
  // identity can update only its own detached limits.
  const session = async (): Promise<Session> => {
    const supplied = typeof options.user === "function" ? await options.user() : options.user;
    const user = supplied ?? anonymousId(base) ?? (anonymous ??= `anon:${randomId("v").slice(2)}`);
    if (current?.user !== user) current = { user, limits: new AttachmentLimits() };
    return current;
  };
  const fetchResponse = async (path: string, init: RequestInit, user: string, attachment: boolean): Promise<Response> => {
    const target = `${base}${path}`;
    let response: Response;
    try {
      response = await doFetch(target, {
        ...init,
        // Workers, and so agents on LittleDB, refuse "error" before they send anything. "manual" follows no redirect
        // either, and its answer counts as refused.
        ...(init.redirect === "error" ? { redirect: "manual" as const } : {}),
        headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), "x-little-user": user, ...(init.headers as Record<string, string> | undefined) },
      });
      // Also honor a pinned destination with custom fetch implementations.
      if (init.redirect === "error" && !fromDestination(response, path)) {
        throw new Error("The service changed the request destination.");
      }
    } catch (error) {
      if (!attachment) throw error;
      throw new Error(init.signal?.aborted ? "The attachment request was stopped." : "The attachment request failed.");
    }
    return response;
  };
  const requestForSession = async (
    path: string, init: RequestInit, { user, limits }: Session, attachmentRequest: boolean, learn?: LimitSource,
  ): Promise<Response> => {
    const response = await fetchResponse(path, init, user, attachmentRequest);
    if (!response.ok) {
      const value: unknown = await response.json().catch(() => ({}));
      const body = value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
      const code = typeof body.code === "string" ? body.code : undefined;
      const maxBytes = byteLimit(body.maxBytes);
      const maxMessageBytes = byteLimit(body.maxMessageBytes);
      const maxBytesWithSha256 = byteLimit(body.maxBytesWithSha256);
      let offer: number | undefined;
      if (learn && response.status === 413 && code === "attachment_too_large") {
        if (learn.source !== "turn") limits.learnImageEdge(learn.chatId, body.imageEdge);
        offer = limits.learn(learn, maxBytes, maxMessageBytes, maxBytesWithSha256);
      }
      const attachment = attachmentErrorMessage(code, offer ?? maxBytes);
      const message = attachment ?? (attachmentRequest ? "The attachment request was refused." :
        typeof body.error === "string" ? body.error : `${response.status} ${response.statusText}`);
      throw new LittleAgentError(message, response.status, {
        code,
        retryAfterSeconds: (response.status === 429 ? retryAfterSeconds(response.headers) : undefined) ??
          (typeof body.retryAfterSeconds === "number" && Number.isFinite(body.retryAfterSeconds) && body.retryAfterSeconds >= 0 ? body.retryAfterSeconds : undefined),
        maxBytes, maxMessageBytes, maxBytesWithSha256,
      });
    }
    return response;
  };
  const request = async (path: string, init: RequestInit = {}, attachmentUser?: Session, learn?: LimitSource): Promise<Response> =>
    requestForSession(path, init, attachmentUser ?? await session(), attachmentUser !== undefined, learn);

  async function askAttachmentLimits(chatId: string, owner: Session, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const path = attachmentPath(chatId);
    const pending = owner.limits.ask(chatId, () => fetchResponse(path, {
      method: "GET", cache: "no-store", redirect: "error", ...(signal === undefined ? {} : { signal }),
    }, owner.user, true));
    if (pending !== undefined) await waitForAttachmentLimits(pending, signal);
    signal?.throwIfAborted();
  }

  async function uploadFile(chatId: string, file: AgentUploadFile, upload: UploadFileOptions = {}): Promise<WireFilePart> {
    upload.signal?.throwIfAborted();
    const owner = await session();
    await askAttachmentLimits(chatId, owner, upload.signal);
    const resize = upload.resizeImages ?? options.resizeImages;
    return (await postAttachment(chatId, uploadBlob(file), owner, resize, upload.signal)).part;
  }

  async function postAttachment(
    chatId: string, original: Attachment, owner: Session, resize: ResizeImages | undefined,
    signal: AbortSignal | undefined, prepared?: Attachment,
  ): Promise<{ part: WireFilePart; sentBytes: number }> {
    const path = attachmentPath(chatId);
    const kind = chatFileKind(original.blob.type, original.filename);
    const post = async ({ blob, filename }: Attachment, hash: boolean) => {
      signal?.throwIfAborted();
      const query = filename ? `?${new URLSearchParams({ name: filename })}` : "";
      const headers: Record<string, string> = { "content-type": blob.type || "application/octet-stream" };
      if (hash) {
        headers["x-littledb-sha256"] = await sha256(blob).catch(() => {
          throw new Error("Could not compute the attachment hash.");
        });
        signal?.throwIfAborted();
      }
      return request(path + query, {
        method: "POST", body: blob, headers, redirect: "error",
        ...(signal === undefined ? {} : { signal }),
      }, owner, { chatId, source: kind, hashed: hash });
    };
    signal?.throwIfAborted();
    const maxSide = imageMaxSide(resize, owner.limits.imageEdge(chatId));
    const file = prepared ?? await prepareAttachment(original, maxSide);
    const known = owner.limits.file(chatId, kind);
    const cachedLimit = resize === false ? undefined : known?.maxBytesWithSha256 ?? known?.maxBytes;
    const first = (cachedLimit === undefined ? undefined : await fitAttachment(file, cachedLimit)) ?? file;
    const hashed = known?.maxBytesWithSha256 !== undefined && first.blob.size > known.maxBytes;
    let sent = first;
    let response: Response;
    try {
      response = await post(first, hashed);
    } catch (error) {
      if (!(error instanceof LittleAgentError) || error.status !== 413 ||
          error.code !== "attachment_too_large" || error.maxBytes === undefined) throw error;
      const updated = owner.limits.file(chatId, kind);
      const offered = updated?.maxBytesWithSha256 !== undefined;
      const limit = updated?.maxBytesWithSha256 ?? error.maxBytes;
      const retryMaxSide = imageMaxSide(resize, owner.limits.imageEdge(chatId));
      const edgeChanged = retryMaxSide !== maxSide;
      signal?.throwIfAborted();
      let retry = edgeChanged ? await prepareAttachment(original, retryMaxSide) : first;
      if (retry.blob.size > limit) {
        if (resize === false || (!edgeChanged && limit === cachedLimit)) throw error;
        signal?.throwIfAborted();
        const fitted = await fitAttachment(edgeChanged ? retry : file, limit);
        signal?.throwIfAborted();
        if (!fitted) throw error;
        retry = fitted;
      } else if (retry.blob === first.blob && (!offered || hashed)) {
        throw error;
      }
      response = await post(retry, offered);
      sent = retry;
    }
    const result = await response.json().catch(() => undefined) as UploadFileResponse | undefined;
    if (!result || typeof result.url !== "string" || !isAttachmentUrl(result.url) ||
        typeof result.mediaType !== "string" || !Number.isSafeInteger(result.bytes) || result.bytes < 0 ||
        (result.filename !== undefined && typeof result.filename !== "string")) {
      throw new Error("The service returned an invalid attachment reference.");
    }
    if (response.status === 201) owner.limits.learnImageEdge(chatId, result.imageEdge);
    const part: WireFilePart = { type: "file", url: result.url, mediaType: result.mediaType,
      ...(result.filename === undefined ? {} : { filename: result.filename }) };
    return { part, sentBytes: sent.blob.size };
  }

  async function answerParamsRefresh(
    chatId: string, id: string, signal: AbortSignal | undefined, lastUsedToken: () => string,
  ): Promise<string | undefined> {
    signal?.throwIfAborted();
    const loader = options.user;
    let freshToken: string | undefined;
    if (typeof loader === "function") {
      try {
        const loaded = await loader();
        if (typeof loaded === "string" && loaded.trim() !== "") freshToken = loaded;
      } catch {
        // Try reporting unavailable with the credential already used on this stream.
      }
    }
    signal?.throwIfAborted();
    const user = freshToken ?? lastUsedToken();
    if (typeof user !== "string" || user.trim() === "") return;
    if (freshToken === undefined && typeof loader === "function" && user.trimStart().startsWith("anon:")) return;
    const body: ParamsRefreshBody = freshToken === undefined ? { id, unavailable: true } : { id };
    const response = await fetchResponse(`/chats/${encodeURIComponent(chatId)}/params-refresh`, {
      method: "POST", redirect: "error", body: JSON.stringify(body), signal: signal ?? null,
    }, user, false);
    if (freshToken === undefined || !response.ok) {
      await response.body?.cancel();
      return;
    }
    const result = await response.json() as ParamsRefreshResponse | null;
    return result?.delivered === true ? freshToken : undefined;
  }

  /** One connection to a reply. */
  function connectionOf(response: Response, path: string, chatId: string, signal: AbortSignal | undefined, streamUser: string): Connection {
    if (response.body === null) throw new Error("The service sent no stream.");
    const canRefresh = fromDestination(response, path);
    // Keep the credential of this stream and its acknowledged refreshes in the stream only.
    let lastUsedToken = streamUser;
    let requestNumber = 0;
    let deliveredRequest = 0;
    let over = false;
    return { over: () => over, chunks: sseChunks(untilSilent(response.body), () => { over = true; }).pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        if (chunk.type === PARAMS_REFRESH_CHUNK_TYPE) {
          const { data } = chunk;
          if (canRefresh && chunk.transient === true && data !== null && typeof data === "object" &&
              Object.keys(data).length === 1 && Object.hasOwn(data, "id") && "id" in data &&
              typeof data.id === "string" && data.id.length !== 0) {
            const number = ++requestNumber;
            void answerParamsRefresh(chatId, data.id, signal, () => lastUsedToken).then(token => {
              if (token !== undefined && number > deliveredRequest) {
                lastUsedToken = token;
                deliveredRequest = number;
              }
            }).catch(() => undefined);
          }
          return;
        }
        if (chunk.type === "finish" || chunk.type === "abort" || chunk.type === "error") over = true;
        controller.enqueue(chunk);
      },
    })) };
  }

  /**
   * Where a page whose connection broke finds its reply. `message` is the one that the reply answers. Only a new one
   * tells the reply in the chat from an earlier one.
   */
  function replySource(chatId: string, signal: AbortSignal | undefined, message?: { readonly id: string; readonly isNew: boolean }): ReplySource & { readonly kept: boolean } {
    const chat = `/chats/${encodeURIComponent(chatId)}`;
    const path = `${chat}/stream?${new URLSearchParams({ cursor: "0", ...(message === undefined ? {} : { message: message.id }) })}`;
    const init: RequestInit = { method: "GET", signal: signal ?? null };
    let kept = false;
    return {
      signal,
      /** Whether the reply is over and comes from the chat. */
      get kept() { return kept; },
      refused: (error) => error instanceof LittleAgentError && error.status < 500 && error.status !== 408 && error.status !== 429,
      again: async (replyId) => {
        const owner = await session();
        const response = await requestForSession(path, init, owner, false).catch((error: unknown) => {
          // Its start is gone, because it is long. Its end will be in the chat.
          if (error instanceof LittleAgentError && error.status === 409) return undefined;
          throw error;
        });
        if (response === undefined) return "later";
        if (response.status !== 204) return connectionOf(response, path, chatId, signal, owner.user);
        const saved = await requestForSession(chat, init, owner, false).catch((error: unknown) => {
          // The first message of the chat can still be on its way.
          if (replyId === undefined && error instanceof LittleAgentError && error.status === 404) return undefined;
          throw error;
        });
        if (saved === undefined) return;
        const messages = uiMessages(((await saved.json()) as { messages?: unknown }).messages);
        const asked = message?.isNew ? messages.findIndex(({ id }) => id === message.id) : -1;
        const reply = messages.find(({ id, role }, index) => role === "assistant" && (replyId === undefined ? asked !== -1 && index > asked : id === replyId));
        if (reply === undefined) return;
        kept = true;
        return { chunks: repeated(reply), over: () => true };
      },
    };
  }

  /** The chunks of a reply. It goes on when the page's connection breaks. */
  const replyChunks = (first: Connection, source: ReturnType<typeof replySource>, ended: () => void, onChunk?: (chunk: UIMessageChunk) => void) =>
    steadyReply(first, source).pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        if (!source.kept) onChunk?.(chunk);
      },
      flush: ended,
    }));

  /** `keepalive`: the user can press Stop and leave at once. */
  const stopRequest = (chatId: string, body: StopBody): [path: string, init: RequestInit] =>
    [`/chats/${encodeURIComponent(chatId)}/stop`, { method: "POST", keepalive: true, body: JSON.stringify(body) }];

  /**
   * Tells the service when the page stops a reply. A page that is only closed doesn't abort its
   * signal, and its reply goes on. Returns what ends the listening.
   */
  function tellStop(chatId: string, signal: AbortSignal | undefined, owner: Session, body: () => StopBody): () => void {
    const stop = async () => {
      const stopped = body();
      const { user } = await session().catch(() => owner);
      const response = await fetchResponse(...stopRequest(chatId, stopped), user, false);
      await response.body?.cancel();
    };
    // A service without this route ends the reply by itself, because its last reader has left.
    const onAbort = () => void stop().catch(() => undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    return () => signal?.removeEventListener("abort", onAbort);
  }

  /** Runs the tools whose calls arrive in a reply, and posts their results. */
  const toolRunner = (chatId: string, tools: PageTools, signal: AbortSignal | undefined, owner?: Session) => {
    const runTool = async (chunk: UIMessageChunk, entry: PageTools[string]) => {
      const toolCallId = String(chunk.toolCallId);
      let result: Omit<ToolResultBody, "toolCallId">;
      try {
        const run = typeof entry === "function" ? entry : entry.run;
        const input = typeof entry === "function" ? chunk.input : await validate(entry.input, chunk.input);
        result = await answerOf(await run(input, { toolCallId, chatId, signal }));
      } catch (error) {
        result = { error: error instanceof Error ? error.message : String(error) };
      }
      await postResult({ toolCallId, ...result }).catch(() => undefined);
    };
    /** The agent waits for the result, and counts the first one that arrives. So one that may be lost is sent again. */
    const postResult = async (result: ToolResultBody) => {
      const body = JSON.stringify(result);
      for (const wait of [...RESULT_RETRY_AFTER_MS, undefined]) {
        try {
          const response = await request(`/chats/${encodeURIComponent(chatId)}/tool-results`, { method: "POST", body }, owner);
          await response.body?.cancel();
          return;
        } catch (error) {
          const refused = error instanceof LittleAgentError && error.status < 500;
          if (refused || wait === undefined || signal?.aborted) throw error;
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
      }
    };
    return (chunk: UIMessageChunk) => {
      const entry = chunk.type === "tool-input-available" && typeof chunk.toolName === "string" ? tools[chunk.toolName] : undefined;
      if (entry !== undefined) void runTool(chunk, entry);
    };
  };

  /** Posts one turn and returns its chunks, running the page's tools as their calls arrive. */
  const turn = async (chatId: string, message: WireUIMessage, chatOptions: ChatOptions, signal: AbortSignal | undefined, attachmentUser?: Session, shown?: () => number, isNew = true): Promise<ReadableStream<UIMessageChunk>> => {
    const tools = chatOptions.tools ?? {};
    const context = typeof chatOptions.context === "function" ? chatOptions.context() : chatOptions.context;
    const body: ChatRequestBody = {
      chatId,
      message,
      tools: pageToolSpecs(tools),
      implements: Object.entries(tools)
        .filter(([, value]) => typeof value === "function")
        .map(([name]) => name),
      ...(context === undefined ? {} : { context }),
      explicitStop: true,
    };
    const init: RequestInit = { method: "POST", body: JSON.stringify(body), ...(signal === undefined ? {} : { signal }) };
    if (attachmentUser !== undefined) init.redirect = "error";
    const owner = attachmentUser ?? await session();
    const ended = tellStop(chatId, signal, owner, () => ({ messageId: message.id, ...(shown ? { now: true, shown: shown() } : {}) }));
    const source = replySource(chatId, signal, { id: message.id, isNew });
    const first = await requestForSession("/chat", init, owner, attachmentUser !== undefined, { chatId, source: "turn" }).then(
      (response) => connectionOf(response, "/chat", chatId, signal, owner.user),
      (error: unknown) => {
        if (error instanceof LittleAgentError || signal?.aborted) throw error;
        return lostReply(source, error);
      });
    const runTool = toolRunner(chatId, tools, signal, attachmentUser);
    return replyChunks(first, source, ended, (chunk) => {
      // When the agent restarts, its reply comes again. A call that the agent no longer waits for is then only there to be shown.
      if (chunk.providerExecuted !== true) runTool(chunk);
    });
  };

  async function chats(options: ChatPageOptions): Promise<ChatPage> {
    const params = new URLSearchParams();
    if (options.cursor != null) params.set("cursor", options.cursor);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const query = params.toString();
    const response = await request(query === "" ? "/chats" : `/chats?${query}`);
    const page = (await response.json()) as { chats: ChatSummary[]; cursor?: string | null };
    return { chats: page.chats, cursor: page.cursor ?? null };
  }

  const triggerPath = (id: string, action = "") => `/triggers/${encodeURIComponent(id)}${action}`;
  const readTrigger = async (path: string, method = "GET") => (await (await request(path, { method })).json()) as AgentTriggerDetails;

  const workflowPath = (name: string) => `/workflows/${encodeURIComponent(name)}`;

  const agent: LittleAgent = {
    url: base,
    info: async () => (await (await request("")).json()) as ConnectionInfo,
    chats,
    updateChat: async (chatId, { title, metadata }) => {
      await request(`/chats/${encodeURIComponent(chatId)}`, { method: "PATCH", body: JSON.stringify({ title, metadata }) });
    },
    history: async (chatId) => uiMessages(((await (await request(`/chats/${encodeURIComponent(chatId)}`)).json()) as { messages?: unknown }).messages),
    deleteChat: async (chatId) => {
      await request(`/chats/${encodeURIComponent(chatId)}`, { method: "DELETE" });
    },
    stopChat: async (chatId, messageId, { shown, steer } = {}) => {
      await request(...stopRequest(chatId, { messageId, now: true, shown, steer }));
    },
    triggers: {
      list: async ({ cursor } = {}) =>
        (await (await request(cursor == null ? "/triggers" : `/triggers?${new URLSearchParams({ cursor })}`)).json()) as AgentTriggerPage,
      get: (id) => readTrigger(triggerPath(id)),
      pause: (id) => readTrigger(triggerPath(id, "/pause"), "POST"),
      resume: (id) => readTrigger(triggerPath(id, "/resume"), "POST"),
      remove: async (id) => {
        await request(triggerPath(id), { method: "DELETE" });
      },
    },
    workflows: {
      list: async () => ((await (await request("/workflows")).json()) as { workflows: AgentWorkflow[] }).workflows,
      get: async (name) => (await (await request(workflowPath(name))).json()) as AgentWorkflowDetails,
      remove: async (name) => {
        await request(workflowPath(name), { method: "DELETE" });
      },
    },
    uploadFile: (chatId, file, upload) => uploadFile(chatId, file, upload),
    readFile: async (chatId, part) => {
      const hash = attachmentHash(part.url);
      if (hash === undefined) throw invalidAttachment("Pass an uploaded attachment reference.");
      const response = await request(`${attachmentPath(chatId)}/${hash}`, { method: "GET", redirect: "error" }, await session());
      return response.blob().catch(() => { throw new Error("The attachment request failed."); });
    },
    transport: (chatOptions = {}) => ({
      sendMessages: async ({ chatId, messages, messageId, abortSignal }) => {
        const last = messages[messages.length - 1];
        if (last === undefined || last.role !== "user") throw new Error("The last message must be the user's.");
        // Validate every part before starting any upload.
        const parts = last.parts.map(part => part.type === "file" ? transportFile(part) : { part });
        const owner = last.parts.some(part => part.type === "file") ? await session() : undefined;
        if (owner !== undefined && parts.some(entry => "file" in entry)) {
          await askAttachmentLimits(chatId, owner, abortSignal);
        }
        const wireParts: unknown[] = [];
        let position = 0;
        for (const entry of parts) {
          wireParts.push("file" in entry
            ? await uploadOne(++position, async () => (await postAttachment(
              chatId, uploadBlob(entry.file), owner!, options.resizeImages, abortSignal,
            )).part)
            : entry.part);
          if ("part" in entry && entry.part.type === "file") position += 1;
        }
        // The service streams AI SDK's own chunks (createUIMessageStreamResponse).
        // With a `messageId` it answers a message of the chat once more.
        return (await turn(chatId, { ...last, parts: wireParts }, chatOptions, abortSignal, owner, undefined, messageId === undefined)) as ReadableStream<AIUIMessageChunk>;
      },
      reconnectToStream: async ({ chatId, abortSignal }) => {
        const path = `/chats/${encodeURIComponent(chatId)}/stream?cursor=0`;
        const owner = await session();
        // A page that came back doesn't know which message the reply answers.
        const ended = tellStop(chatId, abortSignal, owner, () => ({}));
        const response = await requestForSession(path, { method: "GET", signal: abortSignal ?? null }, owner, false);
        if (response.status === 204) {
          ended();
          return null;
        }
        // A fresh page needs the full reply. The page that sent the message runs its tools, unless the app says otherwise.
        const onChunk = chatOptions.runToolsOnReconnect ? toolRunner(chatId, chatOptions.tools ?? {}, abortSignal) : undefined;
        return replyChunks(connectionOf(response, path, chatId, abortSignal, owner.user), replySource(chatId, abortSignal), ended, onChunk) as ReadableStream<AIUIMessageChunk>;
      },
    }),
    chat: (chatOptions = {}) => {
      const id = chatOptions.id ?? randomId("chat");
      let messages: WireUIMessage[] = [];
      let status: ChatStatus = "ready";
      let error: string | undefined;
      let errorDetails: Error | undefined;
      let controller: AbortController | undefined;
      let sent = 0;
      const changed = () => chatOptions.onChange?.(messages, status);
      const chat: LittleChat = {
        id,
        get messages() {
          return messages;
        },
        get status() {
          return status;
        },
        get error() {
          return error;
        },
        get errorDetails() {
          return errorDetails;
        },
        load: async () => {
          const at = sent;
          const loaded = await agent.history(id);
          // A message sent while the history loaded wins: the history is older.
          if (at !== sent) return;
          messages = loaded;
          changed();
        },
        stop: () => controller?.abort(),
        send: async (message) => {
          if (status === "streaming") throw new Error("A chat turn is already running.");
          const { text = "", files = [] } = typeof message === "string" ? { text: message } : message;
          sent += 1;
          const before = messages;
          status = "streaming";
          error = undefined;
          errorDetails = undefined;
          controller = new AbortController();
          const signal = controller.signal;
          const assistant = new MessageBuilder(randomId("msg"));
          // Text-only messages retain the original shape, including an empty text part.
          const parts: ({ type: "text"; text: string } | WireFilePart)[] =
            text !== "" || files.length === 0 ? [{ type: "text", text }] : [];
          const user: WireUIMessage = { id: randomId("msg"), role: "user", parts };
          if (files.length === 0) messages = [...before, user];
          changed();
          try {
            const attachmentUser = files.length ? await session() : undefined;
            if (attachmentUser !== undefined) {
              await askAttachmentLimits(id, attachmentUser, signal);
              const { maxBytes, maxMessageBytes } = attachmentUser.limits.message(id);
              const originals = files.map(uploadBlob);
              const resize = options.resizeImages;
              let remainingBytes = maxBytes;
              let prepared: Attachment[] | undefined;
              let preparedFrom = 0;
              let preparedEdge: number | undefined;
              for (const [index, original] of originals.entries()) {
                const maxSide = imageMaxSide(resize, attachmentUser.limits.imageEdge(id));
                if (remainingBytes !== undefined && resize !== false && (prepared === undefined || maxSide !== preparedEdge)) {
                  // A preceding upload can change the edge for the rest of the message.
                  prepared = await prepareMessageAttachments(originals.slice(index), maxSide, remainingBytes, signal);
                  if (prepared === undefined) {
                    throw new LittleAgentError(attachmentTooLargeMessage(maxBytes), 413, {
                      code: "attachment_too_large", maxBytes, maxMessageBytes,
                    });
                  }
                  preparedFrom = index;
                  preparedEdge = maxSide;
                }
                const { part, sentBytes } = await uploadOne(index + 1, () => postAttachment(
                  id, original, attachmentUser, resize, signal, prepared?.[index - preparedFrom],
                ));
                parts.push(part);
                if (remainingBytes !== undefined) remainingBytes -= messageBytes(sentBytes, part.mediaType, part.filename);
              }
              signal.throwIfAborted();
              messages = [...before, user];
              changed();
            }
            // Only the user's `stop` ends this signal, and never a framework.
            const chunks = await turn(id, user, chatOptions, signal, attachmentUser, () => textLength(assistant.message));
            const reader = chunks.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value.type === "error") {
                error = files.length ? "The agent could not process the attachment." : String(value.errorText ?? "The agent failed.");
                errorDetails = new Error(error);
              }
              assistant.apply(value);
              messages = [...before, user, assistant.message];
              changed();
            }
            status = error === undefined ? "ready" : "error";
          } catch (caught) {
            status = "error";
            errorDetails = caught instanceof Error ? caught : new Error(String(caught));
            error = errorDetails.message;
          } finally {
            controller = undefined;
          }
          changed();
        },
      };
      return chat;
    },
  };
  return agent;
}

function textLength({ parts }: WireUIMessage): number {
  return parts.reduce<number>((length, part) => {
    const { type, text } = part as { type?: unknown; text?: unknown };
    return type === "text" && typeof text === "string" ? length + text.length : length;
  }, 0);
}

function attachmentTooLargeMessage(maxBytes: number | undefined): string {
  return maxBytes === undefined ? "The attachment is too large." :
    `The attachment is too large. The limit is ${(maxBytes / 1024 ** 2).toFixed(1)} MB.`;
}

function attachmentErrorMessage(code: string | undefined, maxBytes: number | undefined): string | undefined {
  switch (code) {
    case "attachment_hash_mismatch": return "The file changed on the way to the service. Try again.";
    case "unsupported_attachment_type": return "This attachment format is unsupported.";
    case "attachment_too_large": return attachmentTooLargeMessage(maxBytes);
    case "invalid_attachment": return "The attachment reference is invalid for this chat.";
    case "attachments_unavailable": return "Attachments are unavailable for this agent.";
    case "model_cannot_read_images": return "The selected model cannot read images.";
    case "model_cannot_read_pdfs": return "The selected model cannot read PDFs.";
  }
}

function invalidAttachment(message: string): LittleAgentError {
  return new LittleAgentError(message, 400, { code: "invalid_attachment" });
}

function attachmentPath(chatId: string): string {
  if (!chatId || chatId === "." || chatId === "..") throw invalidAttachment("A valid chat ID is required.");
  return `/chats/${encodeURIComponent(chatId)}/files`;
}

function imageMaxSide(resize: ResizeImages | undefined, edge: number | null | undefined): number | undefined {
  if (resize === false) return;
  const maxSide = byteLimit(resize?.maxSide);
  if (edge == null) return maxSide;
  return maxSide === undefined ? edge : Math.min(maxSide, edge);
}

function waitForAttachmentLimits(pending: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return pending;
  signal.throwIfAborted();
  // A caller sharing the read can stop waiting without cancelling another upload.
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

function transportFile({ type, url, mediaType, filename }: Extract<UIMessage["parts"][number], { type: "file" }>):
  { part: WireFilePart } | { file: AgentUploadFile } {
  if (typeof url !== "string" || typeof mediaType !== "string" ||
      (filename !== undefined && typeof filename !== "string")) throw invalidAttachment("Invalid attachment part.");
  const part = { type, url, mediaType, ...(filename === undefined ? {} : { filename }) };
  if (isAttachmentUrl(url)) return { part: { ...part, url } };
  if (!/^data:/i.test(url)) throw invalidAttachment("Pass the file itself or an uploaded attachment reference.");
  try {
    return { file: decodeFileDataUrl(part) };
  } catch {
    throw invalidAttachment("Invalid attachment data URL.");
  }
}

async function uploadOne<T>(position: number, upload: () => Promise<T>): Promise<T> {
  try {
    return await upload();
  } catch (error) {
    const message = `Could not upload attachment ${position}.`;
    if (!(error instanceof LittleAgentError)) throw new Error(message);
    throw new LittleAgentError(`${message} ${error.message}`, error.status, error);
  }
}

/**
 * A chat's history as AI SDK messages. The service keeps them as the turns sent and streamed
 * them. A malformed message or part is left out before returning the history to the page.
 */
function uiMessages(value: unknown): UIMessage[] {
  if (!Array.isArray(value)) throw new Error("The service sent no messages.");
  const record = (item: unknown): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item);
  return value.flatMap((message: unknown) => {
    if (!record(message) || typeof message.id !== "string" || !Array.isArray(message.parts)) return [];
    if (message.role !== "user" && message.role !== "assistant" && message.role !== "system") return [];
    const parts = message.parts.filter((part: unknown) => record(part) && typeof part.type === "string");
    return [{ ...message, parts } as UIMessage];
  });
}

/** The page tools a request declares: only `uiTool`s; plain functions implement the agent's own. */
function pageToolSpecs(tools: PageTools): PageToolSpec[] {
  const specs: PageToolSpec[] = [];
  for (const [name, entry] of Object.entries(tools)) {
    if (typeof entry === "function") continue;
    specs.push({ name, description: entry.description, inputSchema: toJsonSchema(entry.input) });
  }
  return specs;
}

function toJsonSchema(schema: ToolInputSchema<unknown> | undefined): JsonSchema {
  if (schema === undefined) return { type: "object", properties: {} };
  const standard = (schema as { "~standard"?: { jsonSchema?: { input: (o: { target: string }) => JsonSchema } } })["~standard"];
  if (standard !== undefined) {
    if (standard.jsonSchema === undefined) throw new Error("This schema library does not produce JSON Schema; pass a JSON Schema object instead.");
    return standard.jsonSchema.input({ target: "draft-07" });
  }
  return schema as JsonSchema;
}

async function validate<T>(schema: ToolInputSchema<T> | undefined, input: unknown): Promise<T> {
  const standard = (schema as { "~standard"?: { validate: (v: unknown) => unknown } } | undefined)?.["~standard"];
  if (standard === undefined) return input as T;
  const result = (await standard.validate(input)) as { value?: T; issues?: readonly { message: string }[] };
  if (result.issues !== undefined) throw new Error(`Invalid input: ${result.issues.map((issue) => issue.message).join("; ")}`);
  return result.value as T;
}

/** Parses an SSE body of `data: <json>` events into chunks. `onDone` hears when the sender says that it was the last one. */
export function sseChunks(body: ReadableStream<Uint8Array>, onDone?: () => void): ReadableStream<UIMessageChunk> {
  const decoder = new TextDecoder();
  let buffer = "";
  return body.pipeThrough(
    new TransformStream<Uint8Array, UIMessageChunk>({
      transform(bytes, controller) {
        buffer += decoder.decode(bytes, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const event = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          const data = event
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (data === "[DONE]") onDone?.();
          if (data === "" || data === "[DONE]") continue;
          try {
            controller.enqueue(JSON.parse(data) as UIMessageChunk);
          } catch {
            // A malformed event: skip it rather than end the turn.
          }
        }
      },
    }),
  );
}

/** Builds an assistant `UIMessage` from its stream of chunks, the way AI SDK's `useChat` does. */
export class MessageBuilder {
  #id: string;
  #metadata: unknown;
  readonly #parts: Record<string, unknown>[] = [];
  readonly #open = new Map<string, Record<string, unknown>>();
  readonly #tools = new Map<string, Record<string, unknown>>();
  readonly #toolInputText = new Map<string, string>();

  constructor(id: string) {
    this.#id = id;
  }

  get message(): WireUIMessage {
    return { id: this.#id, role: "assistant", parts: this.#parts.map((part) => ({ ...part })), ...(this.#metadata === undefined ? {} : { metadata: this.#metadata }) };
  }

  apply(chunk: UIMessageChunk): void {
    switch (chunk.type) {
      case PARAMS_REFRESH_CHUNK_TYPE:
        return;
      case "start":
        if (typeof chunk.messageId === "string") this.#id = chunk.messageId;
        if (chunk.messageMetadata !== undefined) this.#metadata = chunk.messageMetadata;
        return;
      case "finish":
      case "message-metadata":
        if (chunk.type === "finish") this.#toolInputText.clear();
        if (chunk.messageMetadata !== undefined) this.#metadata = chunk.messageMetadata;
        return;
      case "start-step":
        this.#parts.push({ type: "step-start" });
        return;
      case "text-start":
      case "reasoning-start": {
        const part = { type: chunk.type === "text-start" ? "text" : "reasoning", text: "", state: "streaming" };
        this.#open.set(`${part.type}:${String(chunk.id)}`, part);
        this.#parts.push(part);
        return;
      }
      case "text-delta":
      case "reasoning-delta": {
        const part = this.#open.get(`${chunk.type === "text-delta" ? "text" : "reasoning"}:${String(chunk.id)}`);
        if (part !== undefined) part.text = String(part.text) + String(chunk.delta ?? "");
        return;
      }
      case "text-end":
      case "reasoning-end": {
        const part = this.#open.get(`${chunk.type === "text-end" ? "text" : "reasoning"}:${String(chunk.id)}`);
        if (part !== undefined) part.state = "done";
        return;
      }
      case "tool-input-start":
        if (typeof chunk.toolCallId !== "string" || this.#tools.has(chunk.toolCallId)) return;
        this.#toolInputText.set(chunk.toolCallId, "");
        this.#tool(chunk, { state: "input-streaming", input: undefined });
        return;
      case "tool-input-delta":
        this.#toolInputDelta(chunk);
        return;
      case "tool-input-available":
        this.#tool(chunk, { state: "input-available", input: chunk.input });
        return;
      case "tool-input-error":
        this.#tool(chunk, { state: "output-error", input: chunk.input, errorText: chunk.errorText });
        return;
      case "tool-output-available":
        this.#tool(chunk, { state: "output-available", output: chunk.output });
        return;
      case "tool-output-error":
        this.#tool(chunk, { state: "output-error", errorText: chunk.errorText });
        return;
      default:
        if (chunk.type.startsWith("data-") || chunk.type === "source-url" || chunk.type === "source-document" || chunk.type === "file") {
          const { type, ...rest } = chunk;
          this.#parts.push({ type, ...rest });
        }
    }
  }

  #toolInputDelta({ toolCallId, inputTextDelta }: UIMessageChunk): void {
    if (typeof toolCallId !== "string" || typeof inputTextDelta !== "string" || inputTextDelta.length === 0) return;
    const previous = this.#toolInputText.get(toolCallId);
    const part = this.#tools.get(toolCallId);
    if (previous === undefined || part === undefined) return;
    if (previous.length + inputTextDelta.length > MAX_TOOL_INPUT_PREVIEW_LENGTH) {
      this.#toolInputText.delete(toolCallId);
      return;
    }
    const text = previous + inputTextDelta;
    this.#toolInputText.set(toolCallId, text);
    const input = parsePartialJson(text);
    if (input !== undefined) part.input = input;
  }

  #tool(chunk: UIMessageChunk, update: Record<string, unknown>): void {
    const id = String(chunk.toolCallId);
    if (update.state !== "input-streaming") this.#toolInputText.delete(id);
    let part = this.#tools.get(id);
    if (part === undefined) {
      const dynamic = chunk.dynamic === true;
      part = dynamic ? { type: "dynamic-tool", toolName: chunk.toolName, toolCallId: id } : { type: `tool-${String(chunk.toolName)}`, toolCallId: id };
      this.#tools.set(id, part);
      this.#parts.push(part);
    }
    Object.assign(part, update);
  }
}

/** An anonymous visitor's id, kept in this browser per agent URL. */
function anonymousId(base: string): string | undefined {
  const key = `little-agent-user:${base}`;
  try {
    const storage = globalThis.localStorage;
    if (storage) {
      const existing = storage.getItem(key);
      if (existing != null) return existing;
      const created = `anon:${randomId("v").slice(2)}`;
      storage.setItem(key, created);
      return created;
    }
  } catch {
    // Fall back to a client-local identity when storage is unavailable.
  }
}

function randomId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return `${prefix}_${[...bytes].map((b) => b.toString(36).padStart(2, "0")).join("").slice(0, 20)}`;
}
