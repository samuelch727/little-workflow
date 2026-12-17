import type { HarnessEvent, PersistenceStatus, ResolvedHarnessConfig } from "../types.js";
import type { CodeFlowCaller, CodeFlowTurn } from "./types.js";
import { runPinnedCodeFlow } from "./run.js";

type TurnOptions = {
  readonly output?: unknown;
  readonly type?: unknown;
  readonly inbox?: unknown;
  readonly connector?: unknown;
  readonly connectorTools?: unknown;
  readonly toolPolicy?: unknown;
  readonly prepareStep?: unknown;
};

export function assertCodeFlowTurnSupported(options: TurnOptions, config: ResolvedHarnessConfig<any, any>): void {
  if (options.output !== undefined ||
      options.type !== undefined || options.inbox !== undefined || options.connector !== undefined ||
      options.connectorTools !== undefined || options.toolPolicy !== undefined || options.prepareStep !== undefined ||
      config.persistentDirs.length || config.memory.length || config.turnMemory?.length || config.mcp || config.agentGroups ||
      config.workflows?.length || config.dynamicWorkflows || config.checkpoints || config.humanInput ||
      config.taskTools || config.workflowTools || config.skills.length) {
    throw new Error("Pinned code flow requires an inline turn with owner-bound capabilities.");
  }
}

export const codeFlowTurnPersistence: PersistenceStatus = { status: "not-configured" };

export async function runTurnCodeFlow(
  flow: CodeFlowTurn,
  options: {
    runId: string;
    caller: CodeFlowCaller;
    signal: AbortSignal | undefined;
    beforeUse: () => Promise<void>;
    beforeDelivery: () => Promise<void>;
    emit: (event: Omit<HarnessEvent, "timestamp" | "sessionId">) => Promise<void>;
  },
) {
  const output = await runPinnedCodeFlow(flow.admission, flow.input, {
    runId: options.runId,
    caller: options.caller,
    signal: options.signal,
    beforeUse: options.beforeUse,
    beforeDelivery: options.beforeDelivery,
    trace: (event) => options.emit({ type: "harness.code_flow.step", metadata: event }),
  });
  const text = typeof output === "string"
    ? output
    : output !== null && typeof output === "object" && !Array.isArray(output) && typeof output.text === "string"
      ? output.text
      : "";
  return { text, output };
}
