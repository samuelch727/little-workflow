import { createMCPClient } from "@ai-sdk/mcp";
import { tool, type ToolSet } from "ai";
import { InMemoryFs } from "just-bash";
import { AsyncLocalStorage } from "node:async_hooks";
import { HarnessInputError } from "./errors.js";
import type { RunCodeHookHostPhase } from "./execution/code-hook-host-phase.js";
import type { UnsavedFolderChanges } from "./execution/turn-journal.js";
import type { CodeToolSnapshot, HarnessExecutionSnapshot, SnapshotDigest, SnapshotToolDefinition } from "./execution-snapshot.js";
import { digest, hash, json, object } from "./harness-contract-v1/harness.js";
import { createFsFileWriter } from "./files/fs-file-writer.js";
import type { HumanInputOptions, HumanInputQuestion } from "./human-input/types.js";
import { createMemoryFileTools } from "./memory/file-tools.js";
import { buildMemorySystemContext, canonicalizePersistentHarnessDir } from "./memory/memory.js";
import { ATTACHED_MEMORY_MODE, attachedMemoryToolDefinitions, mountSnapshotAttachedMemory,
  type SnapshotAttachedMemoryInstallation } from "./memory/snapshot-attached-memory.js";
import type { HarnessEventInput, ResolvedHarnessMemoryConfig } from "./types.js";

export type SnapshotCapabilityContext = Readonly<{
  snapshot: HarnessExecutionSnapshot | CodeToolSnapshot;
  sessionId: string;
  extraBody?: unknown;
  signal?: AbortSignal | undefined;
  /** Absolute expiry of the current host phase, when a managed hook opts in. */
  deadlineAtMs?: number;
  continuationId?: string;
}>;

export type SnapshotMcpOperation = Readonly<{
  alias: string;
  server: string;
  operation: string;
  endpoint: string;
  transport: "http";
  signIn: "none" | "agent";
  binding: SnapshotDigest;
  effect: "read";
  policy: SnapshotDigest;
  schema: SnapshotDigest;
}>;

export type SnapshotMcpInstallation = Readonly<{
  operations: readonly Readonly<{
    identity: SnapshotMcpOperation;
    description: string;
    inputSchema: ToolSet[string]["inputSchema"];
    outputSchema: NonNullable<ToolSet[string]["outputSchema"]>;
  }>[];
  /** The managed gateway's current finite operation policy, obtained without MCP discovery. */
  currentCatalog(context: SnapshotCapabilityContext): Promise<readonly SnapshotMcpOperation[]>;
  /**
   * Return the host's raw deployment-scoped LittleDB MCP gateway fetch binding. It checks the
   * turn and this operation again right before it forwards each request.
   */
  gatewayFetch(context: SnapshotCapabilityContext, operation: SnapshotMcpOperation): Promise<typeof fetch>;
}>;

export type SnapshotMemoryLayer = Readonly<{
  id: string;
  harnessDir: string;
  maxIndexBytes: number;
  instructions?: string;
}>;

export type SnapshotMemoryView = Readonly<{
  id: string;
  harnessDir: string;
  /** Opaque backend identifier for this exact authorized view. Runtime state only. */
  receipt: string;
  files: Record<string, string>;
  index?: readonly string[];
  pins?: readonly import("./types.js").HarnessMemoryPin[];
  maxPinned?: number;
  maxPinnedBytes?: number;
}>;

export type SnapshotMemoryInstallation = Readonly<{
  policy: SnapshotDigest;
  layers: readonly SnapshotMemoryLayer[];
  load(context: SnapshotCapabilityContext, turnId: string): Promise<readonly SnapshotMemoryView[]>;
}>;

export type SnapshotHumanInputInstallation = Readonly<{
  policy: SnapshotDigest;
  options: HumanInputOptions & { readonly tool: false };
  /** Installed write-effect tools allowed to ask or deliver a question. */
  tools: readonly string[];
}>;

export type SnapshotCapabilityUse =
  | { readonly kind: "turn" }
  | { readonly kind: "mcp"; readonly operation: SnapshotMcpOperation; readonly phase: "disclose" }
  | { readonly kind: "mcp"; readonly operation: SnapshotMcpOperation; readonly phase: "dispatch" | "result"; readonly args: Readonly<Record<string, unknown>> }
  | { readonly kind: "memory"; readonly layer: SnapshotMemoryLayer; readonly phase: "load" | "disclose" }
  | { readonly kind: "human-input"; readonly question: HumanInputQuestion; readonly phase: "request" | "deliver" | "answer" }
  | { readonly kind: "human-input"; readonly phase: "disclose" };

export type SnapshotManagedCapabilities = Readonly<{
  /** Stable owner installation identity, including its project and deployment, with no user data. */
  installation: SnapshotDigest;
  /**
   * Resolve current authority for the principal and for every use listed, all on one read made
   * for this call. Return false if any use is refused, or a stable opaque scope identifier
   * (never a credential) for this authenticated session. The SDK asks right before the model
   * is called, before a tool acts and before its result is shown. It never keeps an answer.
   */
  authorize(context: SnapshotCapabilityContext, uses: readonly SnapshotCapabilityUse[]): string | false | Promise<string | false>;
  mcp?: SnapshotMcpInstallation;
  memory?: SnapshotMemoryInstallation;
  attachedMemory?: SnapshotAttachedMemoryInstallation;
  humanInput?: SnapshotHumanInputInstallation;
}>;

// The established managed gateway protocol. The host owns sign-in and secrets.
const GATEWAY_HEADER = "x-little-mcp-gateway";
const SERVER_HEADER = "x-little-mcp-server";
const PREFLIGHT_HEADER = "x-little-mcp-preflight";

function fail(message: string): never {
  throw new HarnessInputError(message);
}

function sortedCatalog(operations: readonly SnapshotMcpOperation[]) {
  return [...operations].sort((a, b) => a.alias < b.alias ? -1 : a.alias === b.alias ? 0 : 1);
}

function installedOperation(raw: SnapshotMcpOperation): SnapshotMcpOperation {
  object(raw, "/mcp/operation", ["alias", "server", "operation", "endpoint", "transport", "signIn", "binding", "effect", "policy", "schema"]);
  const endpoint = URL.parse(raw.endpoint);
  if (!endpoint || endpoint.protocol !== "https:" || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || raw.endpoint !== endpoint.href ||
      raw.transport !== "http" || (raw.signIn !== "none" && raw.signIn !== "agent") ||
      raw.effect !== "read" || !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(raw.alias) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(raw.server) || !/^[A-Za-z0-9_.-]{1,128}$/.test(raw.operation)) {
    fail("Snapshot MCP requires a named, installed read-only managed HTTPS operation.");
  }
  for (const field of ["binding", "policy", "schema"] as const) hash(raw[field], "/mcp/" + field);
  return Object.freeze({ ...raw });
}

export function installSnapshotCapabilities(options: SnapshotManagedCapabilities, runtime: SnapshotDigest) {
  const installation = hash(options.installation, "/installation");
  const check = options.authorize;
  if (typeof check !== "function") fail("Snapshot capabilities need a current authorization check.");
  const authorize = async (context: SnapshotCapabilityContext, uses: readonly SnapshotCapabilityUse[]) => {
    context.signal?.throwIfAborted();
    let allowed: string | false;
    try {
      allowed = await check(context, uses);
    } catch {
      fail("Current snapshot capability authorization is unavailable.");
    }
    if (!validReceipt(allowed)) fail("Current snapshot capability authorization was refused.");
    context.signal?.throwIfAborted();
    return allowed;
  };

  const mcp = options.mcp;
  const operations = new Map<string, SnapshotMcpOperation>();
  const definitions: Record<string, SnapshotToolDefinition> = Object.create(null);
  const expectedSchemas = new Map<string, SnapshotDigest>();
  for (const entry of mcp?.operations ?? []) {
    const identity = installedOperation(entry.identity);
    if (operations.has(identity.alias)) fail("Duplicate snapshot MCP tool alias.");
    operations.set(identity.alias, identity);
    expectedSchemas.set(identity.alias, identity.schema);
    definitions[identity.alias] = {
      tool: tool({
        description: entry.description,
        inputSchema: entry.inputSchema,
        outputSchema: entry.outputSchema,
        execute: async () => fail("Snapshot MCP requires a managed turn binding."),
      }),
      implementationHash: digest(identity),
      effect: "read",
    };
  }
  if (mcp && (operations.size === 0 || typeof mcp.currentCatalog !== "function" || typeof mcp.gatewayFetch !== "function"))
    fail("Snapshot MCP requires an installed catalog and managed gateway binding.");
  const catalog = sortedCatalog([...operations.values()]);
  const catalogHash = digest(catalog);
  const currentCatalog = mcp?.currentCatalog;
  const gatewayFetch = mcp?.gatewayFetch;

  const memory = options.memory;
  const attached = options.attachedMemory === undefined ? undefined : Object.freeze({ ...options.attachedMemory });
  if (attached && (memory || typeof attached.load !== "function" || typeof attached.isCurrent !== "function"))
    fail("Turn-attached memory requires a distinct installed host binding.");
  const layers = (memory?.layers ?? []).map(layer => {
    object(layer, "/memory/layer", ["id", "harnessDir", "maxIndexBytes", "instructions"]);
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(layer.id) ||
        canonicalizePersistentHarnessDir(layer.harnessDir) !== layer.harnessDir ||
        !Number.isSafeInteger(layer.maxIndexBytes) || layer.maxIndexBytes < 1 || layer.maxIndexBytes > 64 * 1024 ||
        (layer.instructions !== undefined && (typeof layer.instructions !== "string" || layer.instructions.length > 4096)))
      fail("Invalid installed snapshot memory layer.");
    return Object.freeze({ ...layer });
  });
  if (memory && (layers.length === 0 || typeof memory.load !== "function" ||
      new Set(layers.map(layer => layer.id)).size !== layers.length ||
      layers.some((layer, i) => layers.slice(0, i).some(other =>
        layer.harnessDir === other.harnessDir || layer.harnessDir.startsWith(other.harnessDir + "/") ||
        other.harnessDir.startsWith(layer.harnessDir + "/"))))) {
    fail("Snapshot memory requires a complete, disjoint read-only attached-layer binding.");
  }
  const loadMemory = memory?.load;
  const memoryConfig = layers.map(({ harnessDir, maxIndexBytes, instructions }): ResolvedHarnessMemoryConfig =>
    Object.freeze({ harnessDir, maxIndexBytes, commit: "read-only", skill: false,
      ...(instructions === undefined ? {} : { instructions }) }));
  const attachedTools = attached === undefined ? {} : attachedMemoryToolDefinitions();
  const memoryTools = memory === undefined ? attachedTools : createMemoryFileTools(memoryConfig, false, true);
  for (const [name, memoryTool] of Object.entries(memoryTools)) {
    if (operations.has(name)) fail("Snapshot MCP and memory tool names collide.");
    const effect = name === "write_file" || name === "delete_file" ? "write" : "read";
    definitions[name] = { tool: memoryTool, effect, implementationHash: runtime };
  }

  const humanInput = options.humanInput;
  const deliver = humanInput?.options.deliver;
  const humanInputTools = new Set(humanInput?.tools);
  if (humanInput && (humanInputTools.size === 0 || humanInputTools.size !== humanInput.tools.length))
    fail("Snapshot human input requires a finite set of installed tool names.");
  if (humanInput && (humanInput.options.tool !== false || (deliver !== undefined && typeof deliver !== "function")))
    fail("Snapshot human input requires the installed-tool-only configuration.");

  const toolState = digest({
    installation,
    mcp: catalog,
    ...(attached === undefined ? {} : { memory: { mode: ATTACHED_MEMORY_MODE, tools: Object.keys(attachedTools).sort() } }),
    humanInput: humanInput === undefined ? null : {
      policy: hash(humanInput.policy, "/humanInput/policy"), delivery: deliver !== undefined, tools: [...humanInputTools].sort(),
    },
  });
  const memorySnapshot = digest({
    installation,
    policy: memory === undefined ? null : hash(memory.policy, "/memory/policy"),
    layers,
    ...(attached === undefined ? {} : { mode: ATTACHED_MEMORY_MODE }),
  });

  return {
    definitions,
    expectedSchemas,
    isAttachedMemoryTool: (name: string) => Object.hasOwn(attachedTools, name),
    humanInputTools: [...humanInputTools],
    canAsk: (name: string) => humanInputTools.has(name),
    pins: Object.freeze({ toolState, memorySnapshot }),
    validateHumanInput(actual: HumanInputOptions | undefined): void {
      if ((humanInput === undefined) !== (actual === undefined) ||
          (actual !== undefined && (actual.tool !== false || actual.deliver !== deliver)))
        fail("Snapshot installed-tool human input binding changed or is missing.");
    },
    forTurn(context: SnapshotCapabilityContext, savedReceipts: unknown, hostPhase?: RunCodeHookHostPhase) {
      Object.freeze(context);
      function withAuthority<T>(request: SnapshotCapabilityContext, operation: (context: SnapshotCapabilityContext) => Promise<T>) {
        return hostPhase
          ? hostPhase(io => operation(Object.freeze({ ...request, ...io })), request.signal)
          : operation(request);
      }
      const memoryReceipts: Record<string, string> = Object.create(null);
      let scope: string | undefined;
      let priorMemoryReceipts: Record<string, unknown> | undefined;
      let priorAttachedGrant: string | undefined;
      let checkout: { turnId: string; receipt: string; mount: Awaited<ReturnType<typeof mountSnapshotAttachedMemory>> } | undefined;
      const toolScopes = attached === undefined ? undefined : new AsyncLocalStorage<AbortSignal | undefined>();
      let attachmentRefused = false;
      if (context.continuationId !== undefined) {
        const saved = object(savedReceipts, "/continuation/snapshotReceipts", attached === undefined
          ? ["scope", "memory"] : ["scope", "memory", "attachedMemory"]);
        if (!validReceipt(saved.scope)) fail("The parked snapshot authority is missing.");
        scope = saved.scope;
        priorMemoryReceipts = object(saved.memory, "/continuation/snapshotReceipts/memory", layers.map(layer => layer.id));
        if (layers.some(layer => !validReceipt(priorMemoryReceipts?.[layer.id])))
          fail("The parked snapshot memory receipts are missing.");
        if (attached) {
          const receipt = object(saved.attachedMemory, "/continuation/snapshotReceipts/attachedMemory", ["mode", "grant"]);
          if (receipt.mode !== ATTACHED_MEMORY_MODE || !validReceipt(receipt.grant))
            fail("The parked snapshot attached memory receipt is missing.");
          priorAttachedGrant = receipt.grant;
        }
      }
      const checkUses = async (uses: readonly SnapshotCapabilityUse[], request = context) => {
        const current = await withAuthority(request, bound => authorize(bound, uses));
        if (scope === undefined) scope = current;
        if (current !== scope) fail("The authorized snapshot scope changed.");
      };
      const enabledOperations = catalog.filter(operation => context.snapshot.content.tools[operation.alias]?.enabled);
      const canDiscloseHumanInput = [...humanInputTools].some(name => context.snapshot.content.tools[name]?.enabled);
      const turnUses: readonly SnapshotCapabilityUse[] = Object.freeze([
        { kind: "turn" },
        ...layers.map(layer => ({ kind: "memory", layer, phase: "disclose" } as const)),
        ...enabledOperations.map(operation => ({ kind: "mcp", operation, phase: "disclose" } as const)),
        ...(canDiscloseHumanInput ? [{ kind: "human-input", phase: "disclose" } as const] : []),
      ]);
      /** One question for everything the turn can reach, plus the use about to happen. */
      const checkCurrent = async (signal?: AbortSignal, uses: readonly SnapshotCapabilityUse[] = [], reuseWithinTool = true) => {
        const request = signal ? { ...context, signal } : context;
        try {
          await Promise.all([
            checkUses(uses.length ? [...turnUses, ...uses] : turnUses, request),
            checkout && attached ? checkAttached(request, checkout.turnId, checkout.receipt,
              reuseWithinTool ? toolScopes?.getStore() : undefined) : undefined,
          ]);
        } catch (error) {
          if (checkout && attached) attachmentRefused = true;
          throw error;
        }
      };
      const checkAttached = async (request: SnapshotCapabilityContext, turnId: string, receipt: string, toolScope?: AbortSignal) => {
        if (attachmentRefused) fail("The turn's attached memory is no longer authorized.");
        request.signal?.throwIfAborted();
        toolScope?.throwIfAborted();
        let current: boolean;
        try { current = await attached!.isCurrent(request, turnId, receipt, toolScope); }
        catch { fail("The turn's attached memory is no longer authorized."); }
        if (current !== true) fail("The turn's attached memory is no longer authorized.");
        request.signal?.throwIfAborted();
        toolScope?.throwIfAborted();
      };
      const checkCatalog = async (request: SnapshotCapabilityContext) => {
        if (currentCatalog === undefined) return;
        let actual: readonly SnapshotMcpOperation[];
        try { actual = await withAuthority(request, currentCatalog); }
        catch { fail("The managed snapshot MCP catalog is unavailable."); }
        if (digest(sortedCatalog(actual.map(installedOperation))) !== catalogHash)
          fail("The installed snapshot MCP catalog changed or is missing.");
      };
      const openGateway = async (request: SnapshotCapabilityContext, operation: SnapshotMcpOperation) => {
        const binding = await gatewayFetch!(request, operation);
        if (typeof binding !== "function") fail("The managed snapshot MCP gateway is unavailable.");
        return binding;
      };
      const preflight = async (operation: SnapshotMcpOperation) => {
        try {
          const binding = await openGateway(context, operation);
          const response = await binding(operation.endpoint, {
            headers: { [SERVER_HEADER]: operation.server, [PREFLIGHT_HEADER]: "1" },
            redirect: "manual",
            ...(context.signal === undefined ? {} : { signal: context.signal }),
          });
          void response.body?.cancel().catch(() => {});
          if (response.status !== 200 || response.headers.get(GATEWAY_HEADER) !== "1")
            fail("The managed snapshot MCP gateway refused its preflight.");
        } catch {
          fail("The managed snapshot MCP gateway was unavailable or refused.");
        }
      };
      const fs = new InMemoryFs();
      const readOnlyDirs = layers.map(layer => layer.harnessDir);
      const files = createFsFileWriter(fs, { getReadOnlyPersistentDirs: () => readOnlyDirs });
      const indexes = new Map<string, readonly string[]>();
      let mountedConfig = memoryConfig;
      const mountMemory = async (turnId: string, emit: (event: HarnessEventInput) => Promise<unknown>, unsaved?: UnsavedFolderChanges) => {
        if (attached) {
          await checkUses([{ kind: "turn" }]);
          let view: Awaited<ReturnType<SnapshotAttachedMemoryInstallation["load"]>>;
          try { view = await attached.load(context, turnId); }
          catch { fail("The authorized turn's attached memory is unavailable."); }
          if (!validReceipt(view.receipt) || (priorAttachedGrant !== undefined && view.receipt !== priorAttachedGrant))
            fail("The authorized parked attached memory grant is unavailable or changed.");
          // The files stay in this turn's private checkout. The checks before a model call and
          // around a tool cover this grant from here on.
          const mount = await mountSnapshotAttachedMemory(context, turnId, view.memory, emit, () => checkCurrent(undefined, [], false), unsaved);
          checkout = { turnId, receipt: view.receipt, mount };
          return;
        }
        if (loadMemory === undefined) return;
        await checkUses([{ kind: "turn" }, ...layers.map(layer => ({ kind: "memory", layer, phase: "load" } as const))]);
        let views: readonly SnapshotMemoryView[];
        try { views = await loadMemory(context, turnId); }
        catch { fail("The authorized snapshot memory view is unavailable."); }
        if (views.length !== layers.length || views.some((view, i) =>
          view.id !== layers[i]?.id || view.harnessDir !== layers[i]?.harnessDir || !validReceipt(view.receipt)))
          fail("The attached snapshot memory catalog changed or is incomplete.");
        if (priorMemoryReceipts !== undefined && views.some(view => priorMemoryReceipts?.[view.id] !== view.receipt))
          fail("The authorized parked memory view is unavailable or changed.");

        mountedConfig = memoryConfig.map((config, i) => {
          const { pins, maxPinned, maxPinnedBytes } = views[i]!;
          return { ...config, ...(pins === undefined ? {} : { pins }),
            ...(maxPinned === undefined ? {} : { maxPinned }), ...(maxPinnedBytes === undefined ? {} : { maxPinnedBytes }) };
        });
        // Keep the checkout inside the authorized turn. The session filesystem and
        // the ordinary persistence/commit lifecycle never receive these bytes.
        const mount = createFsFileWriter(fs);
        for (const [i, view] of views.entries()) {
          const layer = layers[i]!;
          await fs.mkdir(layer.harnessDir, { recursive: true });
          for (const [relative, content] of Object.entries(view.files)) {
            if (relative.split("/").some(part => !part || part === "." || part === "..") ||
                /[\\\u0000-\u001f]/u.test(relative) || typeof content !== "string")
              fail("The attached snapshot memory view contains an invalid file.");
            await mount.writeText(layer.harnessDir + "/" + relative, content);
          }
          memoryReceipts[layer.id] = view.receipt;
          if (view.index !== undefined) indexes.set(layer.harnessDir, [...view.index]);
          await emit({ type: "harness.persistent_dir.loaded", metadata: {
            harnessDir: layer.harnessDir, commit: "read-only", fileCount: Object.keys(view.files).length,
          } });
        }
      };

      return {
        hasMemory: attached !== undefined || layers.length > 0,
        mountMemory,
        files,
        withMemoryToolInvocation: toolScopes === undefined ? undefined :
          (name: string, signal: AbortSignal | undefined, run: () => Promise<unknown>) => {
            if (!Object.hasOwn(attachedTools, name)) return toolScopes.run(undefined, run);
            const lifetime = new AbortController();
            const scope = signal === undefined ? lifetime.signal : AbortSignal.any([lifetime.signal, signal]);
            return toolScopes.run(scope, async () => {
              try { return await run(); }
              finally { lifetime.abort(); }
            });
          },
        commitAttachedMemory: attached === undefined ? undefined : () => {
          if (!checkout) fail("The turn's attached memory is unavailable.");
          return checkout.mount.commit();
        },
        /** Edits in the turn's attached memory that wait for its end. */
        unsavedMemory: async () => checkout?.mount.changes(),
        releaseAttachedMemory() { checkout = undefined; },
        /** The caller asks right before this. */
        executeAttachedMemory(name: string, input: unknown, call: Parameters<NonNullable<ToolSet[string]["execute"]>>[1]) {
          if (!checkout || !Object.hasOwn(attachedTools, name)) fail("The turn's attached memory is unavailable.");
          return checkout.mount.execute(name, input, call);
        },
        async renderMemory() {
          if (checkout) return checkout.mount.render();
          return buildMemorySystemContext(mountedConfig, files, {
            readOnlyDirs, hasMemorySkill: false, indexFor: dir => indexes.get(dir),
          });
        },
        receipts(): SnapshotContinuationReceipts {
          if (scope === undefined || layers.some(layer => !validReceipt(memoryReceipts[layer.id])))
            fail("The snapshot turn has no complete continuation receipts.");
          if (attached && !checkout) fail("The snapshot turn has no attached memory receipt.");
          return { scope, memory: { ...memoryReceipts }, ...(checkout === undefined ? {} : {
            attachedMemory: { mode: ATTACHED_MEMORY_MODE, grant: checkout.receipt },
          }) };
        },
        async admit() {
          // Ask both at once. A refused turn says so, whichever answer comes first.
          const listed = checkCatalog(context);
          listed.catch(() => {});
          await checkCurrent();
          await listed;
          const servers = new Map(enabledOperations.map(operation => [digest({ server: operation.server, endpoint: operation.endpoint,
            binding: operation.binding, signIn: operation.signIn }), operation]));
          await Promise.all([...servers.values()].map(preflight));
        },
        checkCurrent,
        humanInput: humanInput === undefined ? undefined
          : (phase: "request" | "deliver" | "answer", question: HumanInputQuestion) =>
              checkUses([{ kind: "human-input", question, phase }]),
        /** Asks right before the call is sent. The caller asks about the uses `onDispatch` hands it before it shows the result. */
        async executeMcp(alias: string, input: unknown, onDispatch: (result: readonly SnapshotCapabilityUse[]) => void, signal?: AbortSignal,
          checkAccess: CheckAccess = uses => checkCurrent(signal, uses)) {
          const operation = operations.get(alias);
          if (operation === undefined) fail("Snapshot MCP operation is unavailable.");
          const args = object(json(input), "/mcp/input");
          const request = signal === undefined ? context : { ...context, signal };
          const dispatch = [{ kind: "mcp", operation, phase: "dispatch", args }] as const;
          try {
            await checkCatalog(request);
            const fetchThroughGateway = await openGateway(request, operation);
            const client = await createMCPClient({
              transport: {
                type: "http", url: operation.endpoint, redirect: "error",
                async fetch(url, init) {
                  const requested = url instanceof Request ? url.url : new URL(url).href;
                  if (requested !== operation.endpoint) fail("The installed snapshot MCP endpoint changed.");
                  // Opening the session sends nothing of the turn, and the gateway checks each request
                  // itself. The call carries the arguments, so ask again right before it.
                  if (callsTool(init?.body ?? (url instanceof Request ? url.body : undefined))) {
                    await checkAccess(dispatch);
                    onDispatch([{ kind: "mcp", operation, phase: "result", args }]);
                  }
                  const headers = new Headers(init?.headers ?? (url instanceof Request ? url.headers : undefined));
                  headers.delete(PREFLIGHT_HEADER);
                  headers.delete(GATEWAY_HEADER);
                  headers.set(SERVER_HEADER, operation.server);
                  const response = await fetchThroughGateway(url, { ...init, headers, redirect: "manual" });
                  if (response.headers.get(GATEWAY_HEADER) !== "1" || (response.status >= 300 && response.status < 400)) {
                    void response.body?.cancel().catch(() => {});
                    fail("The managed snapshot MCP gateway refused the request.");
                  }
                  return response;
                },
              },
            });
            let output: Awaited<ReturnType<typeof client.callTool>>;
            try {
              output = await client.callTool({
                name: operation.operation, arguments: args,
                ...(signal === undefined ? {} : { options: { signal } }),
              });
            } finally {
              await client.close();
            }
            if ("isError" in output && output.isError) fail("The managed snapshot MCP operation failed.");
            return output;
          } catch {
            fail("The managed snapshot MCP operation was unavailable or refused.");
          }
        },
      };
    },
  };
}

/** Ask for everything the turn can reach and the uses about to happen. */
export type CheckAccess = (uses?: readonly SnapshotCapabilityUse[]) => Promise<void>;

/** Every MCP message except the ones that open and close a session. An unreadable body counts as a call. */
function callsTool(body: unknown): boolean {
  if (body === undefined || body === null) return false;
  try {
    const { method } = JSON.parse(body as string) as { method?: unknown };
    return method !== "initialize" && method !== "notifications/initialized" && method !== "server/discover";
  } catch {
    return true;
  }
}

function validReceipt(receipt: unknown): receipt is string {
  return typeof receipt === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(receipt);
}

export type SnapshotContinuationReceipts = Readonly<{
  scope: string;
  memory: Record<string, string>;
  attachedMemory?: { mode: typeof ATTACHED_MEMORY_MODE; grant: string };
}>;

export type InstalledSnapshotCapabilities = ReturnType<typeof installSnapshotCapabilities>;
export type SnapshotTurnCapabilities = ReturnType<InstalledSnapshotCapabilities["forTurn"]>;
