import { generateText, tool, type ToolSet } from "ai";
import { json } from "../json-value.js";
import { isStoredToolContent, toolContentLines } from "../tool-content.js";
import type { AgentRunner, AgentRunnerIO, ResolvedAgentRun } from "./contract.js";
import { validateOutput } from "./definitions.js";

type InProcessAgentRunnerIO = Omit<AgentRunnerIO, "callTool"> & {
  callTool(name: string, args: ReturnType<typeof json>, sourceCallId: string): ReturnType<AgentRunnerIO["callTool"]>;
};

export const IN_PROCESS_RUNNER_ID = "lh.in-process-sub-agent.v1";

export function inProcessAgentRunner(granted: ToolSet): Omit<AgentRunner, "run"> & {
  run(run: ResolvedAgentRun, io: InProcessAgentRunnerIO): ReturnType<AgentRunner["run"]>;
} {
  return {
    identity: IN_PROCESS_RUNNER_ID,
    async run(run: ResolvedAgentRun, io: InProcessAgentRunnerIO) {
      await io.assertCurrent();
      const parse = validateOutput(run.output);
      const tools: ToolSet = Object.fromEntries(run.tools.map(name => {
        const definition = granted[name]!;
        return [name, tool({
          inputSchema: definition.inputSchema,
          ...(definition.description === undefined ? {} : { description: definition.description }),
          execute: (input: unknown, { toolCallId }) => io.callTool(name, json(input), toolCallId),
          // A sub-agent's model is not shown a tool's file: it reads the text and the fixed line.
          toModelOutput: ({ output }) => {
            const value = (output as { status?: unknown; value?: unknown } | undefined)?.value;
            return (output as { status?: unknown })?.status === "ok" && isStoredToolContent(value)
              ? { type: "text", value: toolContentLines(value) }
              : { type: "json", value: json(output ?? null) };
          },
        })];
      }));
      const effort = run.effort.level;
      const format = run.output.mode === "text" ? "" : run.output.mode === "choice"
        ? `\n\nReturn exactly one of these strings, without quotes unless the string includes them: ${JSON.stringify(run.output.values)}`
        : `\n\nReturn only valid JSON${"schema" in run.output && run.output.schema !== undefined
          ? ` matching this schema: ${JSON.stringify(run.output.schema)}` : ""}.`;
      const result = await generateText({
        model: io.model,
        instructions: run.instructions + format,
        prompt: typeof run.prompt === "string" ? run.prompt : JSON.stringify(run.prompt),
        tools,
        ...(typeof effort === "string" && effort !== "default" ? {
          reasoning: effort as Parameters<typeof generateText>[0]["reasoning"] & string,
        } : {}),
        abortSignal: io.signal,
        maxRetries: 0,
        stopWhen: ({ steps }) => run.kind === "generate" || steps.at(-1)?.toolResults.length === 0,
      });
      await io.assertCurrent();
      if (result.finishReason === "content-filter") return { status: "error", reason: "refused", repairAttempts: 0 };
      if (result.finishReason !== "stop") return { status: "error", reason: "invalid_output", repairAttempts: 0 };
      try {
        return { status: "ok", text: result.text, output: parse(result.text), repairAttempts: 0 };
      } catch {
        return { status: "error", reason: "invalid_output", repairAttempts: 0 };
      }
    },
  };
}
