import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, mkdir, rmdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { directory, info, MigrationError, regularFile, type Agent } from "./migrate-files.js";

const logName = "run.jsonl";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validSession = (value: unknown): value is string => typeof value === "string" && uuid.test(value);
type Usage = { costUsd: number } | { inputTokens: number; outputTokens: number; cachedInputTokens?: number };
export type RunEvent =
  | { type: "session"; sessionId: string }
  | { type: "progress"; activity: "file" | "tool" | "response" | "error" }
  | { type: "command" }
  | { type: "usage"; usage: Usage };

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? value as Record<string, unknown> : {};
}

function decode(line: string) {
  try { return object(JSON.parse(line)); } catch { return {}; }
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// Construct every record from an allowlist. Never forward event fields or raw JSON lines.
export function summarizeEvent(agent: Agent, raw: string): RunEvent[] {
  const event = decode(raw);
  if (agent === "claude") {
    if (event.type === "system" && event.subtype === "init" && validSession(event.session_id)) {
      return [{ type: "session", sessionId: event.session_id }];
    }
    if (event.type === "result") {
      const result: RunEvent[] = [];
      if (validSession(event.session_id)) result.push({ type: "session", sessionId: event.session_id });
      if (typeof event.total_cost_usd === "number" && Number.isFinite(event.total_cost_usd) && event.total_cost_usd >= 0) {
        result.push({ type: "usage", usage: { costUsd: event.total_cost_usd } });
      }
      if (event.is_error === true) result.push({ type: "progress", activity: "error" });
      return result;
    }
    const content = object(event.message).content;
    if (event.type === "assistant" && Array.isArray(content)) {
      return content.flatMap((item): RunEvent[] => {
        const { type, name } = object(item);
        if (type === "text") return [{ type: "progress", activity: "response" }];
        if (type === "tool_use") return [name === "Bash" ? { type: "command" } : { type: "progress", activity: "tool" }];
        return [];
      });
    }
    return [];
  }
  if (event.type === "thread.started" && validSession(event.thread_id)) {
    return [{ type: "session", sessionId: event.thread_id }];
  }
  if (event.type === "turn.completed") {
    const { input_tokens, cached_input_tokens, output_tokens } = object(event.usage);
    if (tokenCount(input_tokens) && tokenCount(output_tokens)) {
      return [{ type: "usage", usage: {
        inputTokens: input_tokens, outputTokens: output_tokens,
        ...(tokenCount(cached_input_tokens) ? { cachedInputTokens: cached_input_tokens } : {}),
      } }];
    }
  }
  if (event.type === "error" || event.type === "turn.failed") return [{ type: "progress", activity: "error" }];
  const type = object(event.item).type;
  if (event.type === "item.started") {
    if (type === "command_execution") return [{ type: "command" }];
    if (type === "file_change") return [{ type: "progress", activity: "file" }];
    if (type === "mcp_tool_call") return [{ type: "progress", activity: "tool" }];
  }
  if (event.type === "item.completed" && type === "agent_message") return [{ type: "progress", activity: "response" }];
  return [];
}

export function usageSummary(usage: Usage) {
  if ("costUsd" in usage) return `Agent-reported cost: $${usage.costUsd.toFixed(4)}.`;
  const cached = usage.cachedInputTokens === undefined ? "" : ` (${usage.cachedInputTokens} cached)`;
  return `Agent-reported tokens: ${usage.inputTokens} input${cached}, ${usage.outputTokens} output.`;
}

type GitState = (kind: "tracked" | "ignored") => Promise<boolean | undefined>;

async function ensureIgnored(dir: string, gitState: GitState | undefined) {
  if (gitState && await gitState("tracked") !== false) {
    throw new MigrationError("Could not confirm that the migration log is untracked. Use the skill interactively.");
  }
  const path = join(dir, ".gitignore");
  const current = (await regularFile(path, 64 * 1024))?.toString("utf8");
  if (current === undefined || !/(?:^|\n)\/?run\.jsonl\r?\n?$/.test(current)) {
    const file = await open(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      | (current === undefined ? constants.O_CREAT | constants.O_EXCL : constants.O_APPEND), 0o600);
    try {
      const entry = await file.stat();
      if (!entry.isFile() || entry.nlink !== 1) throw new MigrationError("The migration .gitignore must be a regular file.");
      await file.writeFile((current && !current.endsWith("\n") ? "\n" : "") + "/run.jsonl\n");
    } finally {
      await file.close();
    }
  }
  if (gitState && await gitState("ignored") !== true) {
    throw new MigrationError("Git does not ignore the migration log. Add /run.jsonl to littledb-migration/.gitignore before running.");
  }
}

async function priorSession(file: FileHandle, agent: Agent, workspace: string) {
  let selected = false;
  let session: string | undefined;
  for await (const line of file.readLines({ start: 0, autoClose: false })) {
    const event = decode(line);
    if (event.type === "littledb.run") {
      selected = event.agent === agent && event.workspace === workspace && event.trustProject === true;
      if (selected) session = validSession(event.sessionId) ? event.sessionId : undefined;
    } else if (selected && event.type === "session" && validSession(event.sessionId)) {
      session = event.sessionId;
    }
  }
  return session;
}

type LogOptions = {
  agent: Agent;
  agentVersion: string | null;
  skillVersion: string;
  continue: boolean;
  gitState: GitState | undefined;
};

export async function withMigrationLog<T>(
  folder: string,
  { agent, agentVersion, skillVersion, continue: resume, gitState }: LogOptions,
  run: (log: { session: string | undefined; start: () => Promise<void>; append: (event: RunEvent | { type: "exit"; code: number; endedAt: string }) => Promise<void> }) => Promise<T>,
) {
  const dir = join(folder, "littledb-migration");
  if (!await directory(dir, !resume)) throw new MigrationError("No saved migration session for this agent in this folder.");
  const lock = join(dir, ".run.lock");
  await mkdir(lock, { mode: 0o700 }).catch(() => {
    throw new MigrationError("Could not lock the migration log. Check for another migration run.");
  });
  try {
    const path = join(dir, logName);
    const before = await info(path);
    if (resume && !before) throw new MigrationError("No saved migration session for this agent in this folder.");
    if (before && (!before.isFile() || before.nlink !== 1)) throw new MigrationError("The migration log must be a regular file without links.");
    await ensureIgnored(dir, gitState);
    await directory(dir);
    const file = await open(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK
      | (before ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
    try {
      const entry = await file.stat();
      if (!entry.isFile() || entry.nlink !== 1 || entry.uid !== process.getuid?.()
        || (entry.mode & 0o077) !== 0 || (before && (entry.ino !== before.ino || entry.dev !== before.dev))) {
        throw new MigrationError("The migration log must be owned by you and private (mode 0600).");
      }
      const project = await info(folder);
      if (!project?.isDirectory()) throw new MigrationError("The migration folder changed.");
      const workspace = createHash("sha256").update(JSON.stringify([folder, project.dev, project.ino])).digest("hex");
      if (resume && entry.size > 16 * 1024 * 1024) {
        throw new MigrationError("The migration log is too large to resume. Use the agent's interactive session controls.");
      }
      const session = resume ? await priorSession(file, agent, workspace) : undefined;
      if (resume && !session) throw new MigrationError("No saved migration session for this agent in this folder.");
      const append = async (event: object) => { await file.writeFile(JSON.stringify(event) + "\n"); };
      const start = async () => {
        if (entry.size) {
          const last = Buffer.alloc(1);
          await file.read(last, 0, 1, entry.size - 1);
          if (last[0] !== 10) await file.writeFile("\n");
        }
        await append({
          type: "littledb.run", agent, agentVersion, skillVersion, workspace,
          startedAt: new Date().toISOString(), continue: resume, trustProject: true,
          ...(session ? { sessionId: session } : {}),
        });
      };
      return await run({ session, append, start });
    } finally {
      await file.close();
    }
  } finally {
    if (await directory(lock)) await rmdir(lock);
  }
}
