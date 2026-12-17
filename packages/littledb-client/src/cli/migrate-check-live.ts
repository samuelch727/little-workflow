import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { LittleAgentError } from "../agents/client/index.js";
import type { WireUIMessage } from "../agents/protocol.js";
import { EXPORTER_FLUSH_INTERVAL_MS, EXPORTER_MAX_ATTEMPTS, exporterRetryDelayMs } from "../exporter.js";
import { safeMessage } from "../network-diagnostics.js";
import { ApiError } from "./service-api.js";
import type { MigrationCheckCode, Outcome } from "./migrate-check.js";

export const liveCheckIds = ["deployed", "turn", "trace"] as const;
export type LiveCheckId = (typeof liveCheckIds)[number];
export type LiveOptions = ({ branch: string; agent?: string; message?: string } | { trace: string }) & { waitMs: number };

export type MigrationAgent = {
  productionBranch: string;
  branches: readonly {
    name: string;
    url: string;
    deployment: { id: string; number: number } | null;
  }[];
  deployments?: readonly { id: string; git?: { commit?: string; dirty?: boolean } | null }[];
};

export type MigrationLiveDependencies = {
  readAgent: (name: string) => Promise<MigrationAgent | undefined>;
  sendTurn: (url: string, chatId: string, message: string) => Promise<{
    version?: number;
    users?: "anonymous" | "signed";
    reply?: WireUIMessage;
    error?: Error;
  }>;
  readTrace: (id: string, signal: AbortSignal) => Promise<{
    agent?: string;
    version?: number;
    spans: number;
  } | undefined>;
  sleep: (ms: number) => Promise<void>;
  headCommit: (folder: string) => string | undefined;
};

const retryDelays = Array.from({ length: EXPORTER_MAX_ATTEMPTS - 1 }, (_, index) => exporterRetryDelayMs(index + 1));
const exporterDeliveryMs = retryDelays.reduce((total, delay) => total + delay, EXPORTER_FLUSH_INTERVAL_MS);
export const defaultTraceWaitMs = Math.ceil(2 * exporterDeliveryMs / 1_000) * 1_000;
const defaultMessage = "Reply with the single word: ready.";
const signedInFix = "Send a message from the app as a signed-in user, then run littledb migrate check --live --trace <id>.";

// The trace ID is an opaque path segment and can come from an external host.
export function validTraceId(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= 200 &&
    value !== "." && value !== ".." && !/[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function shellWord(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : "'" + value.replace(/'/g, "'\\''") + "'";
}

type LiveContext = MigrationLiveDependencies & {
  folder: string;
  folderArgument: string;
  now: () => number;
  redact: (value: string) => Promise<string>;
};

export function liveChecks(options: LiveOptions, context: LiveContext): Record<LiveCheckId, () => Promise<Outcome>> {
  const branch = "branch" in options ? options.branch : undefined;
  const agentName = ("agent" in options ? options.agent : undefined) ?? basename(context.folder).toLowerCase();
  const customMessage = "message" in options ? options.message : undefined;
  const message = customMessage ?? defaultMessage;
  let privateText = branch === undefined ? [] : [message];
  let turn: { version?: number; traceId?: string } | undefined;

  const redact = async (value: string) => {
    // Redact both the literal transcript and the forms a service error may have escaped.
    const privateForms = privateText.flatMap((part) => [part, JSON.stringify(part).slice(1, -1)]);
    for (const part of [...new Set(privateForms)].sort((a, b) => b.length - a.length)) {
      if (!part) continue;
      value = value.split(part).join("[redacted]");
      if (!/[\uD800-\uDFFF]/u.test(part)) value = safeMessage(value, [part]);
    }
    return context.redact(value);
  };
  const failure = async (error: unknown, reason: MigrationCheckCode, fallback: string, fix?: string): Promise<Outcome> => {
    const code = error instanceof LittleAgentError
      ? error.code ?? `HTTP ${error.status}`
      : error instanceof ApiError ? `HTTP ${error.status}` : undefined;
    // JSON parser errors can contain response fragments, including parts of a transcript.
    let message = error instanceof Error && !(error instanceof SyntaxError) ? error.message : fallback;
    if (error instanceof ApiError) message = message.replace(new RegExp(`^(?:LittleDB )?${error.status}: `), "");
    const detail = await redact(code === undefined ? message : `${code}: ${message}`);
    return { status: "fail", code: reason, detail, ...(fix === undefined ? {} : { fix }) };
  };

  const folderArgument = context.folderArgument.startsWith("-") ? `./${context.folderArgument}` : context.folderArgument;
  const deploy = `littledb deploy ${shellWord(folderArgument)} --branch ${branch}${"agent" in options && options.agent !== undefined ? ` --name ${options.agent}` : ""}`;
  const readDeployment = async () => {
    const agent = await context.readAgent(agentName);
    if (agent === undefined) return { found: false as const, detail: `No agent named ${agentName}.` };
    const target = agent.branches.find(({ name }) => name === branch);
    if (!target?.url || !target.deployment) {
      return { found: false as const, detail: `${agentName} has no deployment on ${branch}.` };
    }
    return { found: true as const, agent, target, deployment: target.deployment };
  };
  let deploymentRead: ReturnType<typeof readDeployment> | undefined;
  const deployment = () => deploymentRead ??= readDeployment();
  const traceModeSkip: Outcome = { status: "skip", code: "trace_mode", detail: "This check is skipped with --trace." };
  let deploymentFailed = false;

  return {
    deployed: async () => {
      if (branch === undefined) return traceModeSkip;
      try {
        const result = await deployment();
        if (!result.found) {
          deploymentFailed = true;
          return { status: "fail", code: "no_deployment", detail: await redact(result.detail), fix: await redact(deploy) };
        }
        const { agent, deployment: { id, number } } = result;
        const git = agent.deployments?.find((entry) => entry.id === id)?.git;
        const head = git?.commit ? context.headCommit(context.folder) : undefined;
        const differentCommit = head !== undefined && git?.commit !== head;
        let detail = `${agentName} v${number} is on ${branch}.`;
        if (agent.productionBranch === branch) detail += " This is the production branch. The check message is production traffic.";
        if (differentCommit) detail += " The deployment commit differs from this folder's HEAD.";
        if (git?.dirty) detail += " The deployment was made with uncommitted changes.";
        const redeploy = differentCommit || git?.dirty === true;
        if (redeploy) detail += " The deployed code may differ from this folder.";
        return {
          ...(redeploy || agent.productionBranch === branch
            ? { status: "warn" as const, code: redeploy ? "deployment_mismatch" as const : "production_branch" as const }
            : { status: "pass" as const }),
          detail: await redact(detail),
          ...(redeploy ? { fix: await redact(`Deploy again: ${deploy}`) } : {}),
        };
      } catch (error) {
        deploymentFailed = true;
        return failure(error, "deployment_read_failed", "Could not read the agent deployment.");
      }
    },
    turn: async () => {
      if (branch === undefined) return traceModeSkip;
      if (deploymentFailed) return { status: "skip", code: "deployment_failed", detail: "The deployment check failed." };
      try {
        const result = await deployment();
        if (!result.found) return { status: "fail", code: "no_deployment", detail: await redact(result.detail), fix: await redact(deploy) };
        const response = await context.sendTurn(result.target.url, `migrate-check-${randomUUID()}`, message);
        const parts = (response.reply?.role === "assistant" ? response.reply.parts : []).map(record);
        const textParts = parts.flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []);
        const text = textParts.join("");
        privateText = [...privateText, text, ...textParts];
        if (response.error !== undefined) {
          const error = response.error;
          const signedOnly = error instanceof LittleAgentError && error.status === 401 &&
            (response.users === "signed" || error.message === "This agent needs a signed user token from your backend.");
          return failure(error, signedOnly ? "signed_user_required" : "turn_failed", "The turn failed.", signedOnly ? signedInFix : undefined);
        }
        if (!text.trim()) return { status: "fail", code: "no_reply", detail: "The turn ended without an assistant reply containing text." };
        const metadata = record(record(response.reply?.metadata)?.littledb);
        const traceId = metadata?.traceId;
        turn = {
          ...(response.version === undefined ? {} : { version: response.version }),
          ...(validTraceId(traceId) ? { traceId } : {}),
        };
        const toolNames = parts.flatMap((part) => {
          if (part?.type === "dynamic-tool" && typeof part.toolName === "string") return [part.toolName];
          return typeof part?.type === "string" && part.type.startsWith("tool-") ? [part.type.slice(5)] : [];
        });
        const tools = await Promise.all([...new Set(toolNames)].map(redact));
        const detail = `Replied with ${text.length} characters and ${tools.length ? `called ${tools.join(", ")}` : "no tool calls"}.`;
        return customMessage === undefined && tools.length > 0
          ? { status: "warn", code: "unexpected_tools", detail, fix: "Review what the tool call did. Use --message to choose a different check message." }
          : { status: "pass", detail };
      } catch (error) {
        // A send failure is final, even if the service may already have started the turn.
        const signedOnly = error instanceof LittleAgentError && error.status === 401 &&
          error.message === "This agent needs a signed user token from your backend.";
        return failure(error, signedOnly ? "signed_user_required" : "turn_failed", "The turn failed.", signedOnly ? signedInFix : undefined);
      }
    },
    trace: async () => {
      if (branch !== undefined && turn === undefined) return { status: "skip", code: "no_turn", detail: "No successful turn to check for a trace." };
      const id = "trace" in options ? options.trace : turn?.traceId;
      if (id === undefined) {
        return {
          status: "fail", code: "no_trace_id",
          detail: "The reply has no trace ID. This deployment does not report to LittleDB.",
          fix: await redact(`Repair reporting (the old tracing key stops working): ${deploy} --rotate-tracing-key`),
        };
      }
      const shownId = await redact(id);
      const deadline = context.now() + options.waitMs;
      for (let attempt = 0; ; attempt += 1) {
        const remaining = deadline - context.now();
        if (remaining <= 0) break;
        const signal = AbortSignal.timeout(Math.min(Math.ceil(remaining), 2_147_483_647));
        let trace;
        try {
          trace = await context.readTrace(id, signal);
        } catch (error) {
          if (signal.aborted && context.now() >= deadline) break;
          return failure(error, "trace_read_failed", "Could not read the trace.");
        }
        if (context.now() >= deadline) break;
        if (trace !== undefined) {
          const namedAgent = trace.agent === undefined ? "" : ` ${await redact(trace.agent)}`;
          const version = trace.version === undefined ? "" : ` v${trace.version}`;
          const detail = `Trace ${shownId} arrived:${namedAgent}${version}${namedAgent || version ? "," : ""} ${trace.spans} ${trace.spans === 1 ? "span" : "spans"}.`;
          return turn?.version !== undefined && trace.version !== undefined && trace.version !== turn.version
            ? { status: "warn", code: "trace_version_mismatch", detail: `${detail} The agent connection reported v${turn.version}.` }
            : { status: "pass", detail };
        }
        const delay = retryDelays[Math.min(attempt, retryDelays.length - 1)] ?? exporterRetryDelayMs(1);
        await context.sleep(Math.max(0, Math.min(deadline - context.now(), delay)));
      }
      const traceFlag = shownId.startsWith("-") ? `--trace=${shellWord(shownId)}` : `--trace ${shellWord(shownId)}`;
      return {
        status: "fail", code: "trace_missing",
        detail: `Trace ${shownId} did not arrive after ${options.waitMs / 1_000} seconds. The sender may have dropped it.`,
        fix: `Run littledb migrate check --live ${traceFlag}. Check that littledb whoami shows the project the agent reports to.`,
      };
    },
  };
}
