import { HarnessInputError } from "../errors.js";
import type {
  CreateHarnessOptions,
  HarnessEventInput,
  HarnessMemoryOptions,
  HarnessTurnMemory,
  PersistentDir,
  ResolvedHarnessConfig,
} from "../types.js";
import { normalizeHarnessPrefix } from "../files/path-policy.js";
import { resolveMemoryLayer } from "./memory.js";

const turnDirs = new WeakSet<object>();

export function isTurnMemoryDir(dir: PersistentDir<any>): boolean {
  return turnDirs.has(dir);
}

export function splitMemoryOptions<TExtraBody>(input: CreateHarnessOptions<any, TExtraBody>["memory"]) {
  const entries = Array.isArray(input)
    ? input as readonly (HarnessTurnMemory<TExtraBody> | HarnessMemoryOptions<TExtraBody>)[]
    : input === undefined ? [] : [input as HarnessTurnMemory<TExtraBody> | HarnessMemoryOptions<TExtraBody>];
  const fixed: HarnessMemoryOptions<TExtraBody>[] = [];
  const turn: HarnessTurnMemory<TExtraBody>[] = [];
  for (const entry of entries) {
    if ("forTurn" in entry) {
      if (typeof entry.forTurn !== "function") throw new HarnessInputError("Memory forTurn must be a function.");
      turn.push(entry);
    } else {
      fixed.push(entry);
    }
  }
  return { fixed, turn };
}

export async function resolveTurnMemory<TExtraBody, TConfig extends ResolvedHarnessConfig<any, TExtraBody>>(
  config: TConfig,
  context: Parameters<HarnessTurnMemory<TExtraBody>["forTurn"]>[0],
  diagnostics: HarnessEventInput[],
): Promise<TConfig> {
  if (!config.turnMemory?.length) return config;
  const memory = [...config.memory];
  const persistentDirs = [...config.persistentDirs];
  const occupied = persistentDirs.map(({ harnessDir }) => normalizeHarnessPrefix(harnessDir));
  const reported = new Set<string | undefined>();
  function report(reason: string, harnessDir?: string) {
    if (reported.has(harnessDir)) return;
    reported.add(harnessDir);
    diagnostics.push({
      type: "harness.memory.turn.warning",
      metadata: { reason, ...(harnessDir === undefined ? {} : { harnessDir }) },
    });
  }

  for (const resolver of config.turnMemory) {
    context.abortSignal?.throwIfAborted();
    let entries: readonly HarnessMemoryOptions<TExtraBody>[];
    try {
      entries = await resolver.forTurn(context);
      if (!Array.isArray(entries)) throw new TypeError();
    } catch {
      context.abortSignal?.throwIfAborted();
      report("resolver_failed");
      return config;
    }
    context.abortSignal?.throwIfAborted();
    for (const entry of entries) {
      let harnessDir: string | undefined;
      try {
        const resolved = resolveMemoryLayer(entry);
        const folder = resolved.config.harnessDir;
        harnessDir = folder;
        if (!entry.backend || entry.sourceDir !== undefined || resolved.config.commit === "manual") {
          report("unsupported_mount", harnessDir);
          continue;
        }
        if (occupied.some((dir) => dir === folder ||
            dir.startsWith(folder + "/") || folder.startsWith(dir + "/"))) {
          report("overlapping_mount", harnessDir);
          continue;
        }
        occupied.push(harnessDir);
        turnDirs.add(resolved.persistentDir);
        memory.push(resolved.config);
        persistentDirs.push(resolved.persistentDir);
      } catch {
        report("invalid_mount", harnessDir);
      }
    }
  }
  return { ...config, memory, persistentDirs };
}
