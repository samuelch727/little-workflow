import { MockLanguageModelV4 } from "ai/test";
import guide from "../agents/hr-dashboards/guide.generated.ts";

export const program = guide.split("## Example\n\n")[1].trim();

export function localRequest(path: string, body?: unknown, cookie?: string, headers?: Record<string, string>) {
  const host = "localhost:3000";
  return new Request(`http://${host}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      host, ...(body === undefined ? {} : { origin: `http://${host}`, "content-type": "application/json" }),
      ...(cookie === undefined ? {} : { cookie }), ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

type Call = [name: string, input: object];
export function scriptedAgentModel(calls: Call[]) {
  let step = 0;
  return new MockLanguageModelV4({
    async doGenerate(): Promise<Awaited<ReturnType<MockLanguageModelV4["doGenerate"]>>> {
      const call = calls[step++];
      return {
        content: call ? [{ type: "tool-call", toolCallId: `call_${step}`, toolName: call[0], input: JSON.stringify(call[1]) }]
          : [{ type: "text", text: "Done." }],
        finishReason: { unified: call ? "tool-calls" : "stop", raw: undefined },
        usage: {
          inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 0, text: 0, reasoning: 0 },
        },
        warnings: [],
      };
    },
  });
}
