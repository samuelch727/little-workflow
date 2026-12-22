import { createHarness, harnessToolContext, virtualHost } from "@little-stack/harness";
import { RemoteToolError, remoteTools, type RemoteToolClientOptions } from "@little-stack/harness/remote-tools";
import { tool, type LanguageModel, type ToolExecutionOptions } from "ai";
import { z } from "zod";
import type { DashboardToolOutput } from "../../dashboard/api.ts";
import { checkDashboard, editDashboard } from "../../dashboard/check.ts";
import { hrTools } from "../../hr/contracts.ts";
import { hrScope, type HrAgentContext } from "../../hr/remote.ts";
import guide from "./guide.generated.ts";

function initialDashboard(dashboard: unknown): DashboardToolOutput {
  if (dashboard === undefined || dashboard === null || dashboard === "") {
    return { ok: false, problems: ["There is no dashboard on screen."] };
  }
  if (typeof dashboard !== "string") return { ok: false, problems: ["Send the dashboard as OpenUI program text."] };
  return checkDashboard(dashboard);
}

function drawingTools() {
  // Harness creates a file writer for each turn. Keying on it preserves edits across
  // tool calls in the same turn, including when the SDK refreshes extraBody.params.
  const turns = new WeakMap<object, { current: DashboardToolOutput }>();
  function state(options: ToolExecutionOptions<unknown>) {
    const { files, extraBody } = harnessToolContext<HrAgentContext>(options);
    let turn = turns.get(files);
    if (!turn) {
      turn = { current: initialDashboard(extraBody?.dashboard) };
      turns.set(files, turn);
    }
    return turn;
  }

  return {
    render_dashboard: tool({
      description: "Check and publish a whole new OpenUI dashboard.",
      inputSchema: z.object({ ui: z.string() }),
      execute({ ui }, options) {
        const turn = state(options);
        const result = checkDashboard(ui);
        if (result.ok) turn.current = result;
        return result;
      },
    }),
    edit_dashboard: tool({
      description: "Merge changed OpenUI statements into the current dashboard and publish the checked result.",
      inputSchema: z.object({ changes: z.string() }),
      execute({ changes }, options) {
        const turn = state(options);
        if (!turn.current.ok) return turn.current;
        const result = editDashboard(turn.current.ui, changes);
        if (result.ok) turn.current = result;
        return result;
      },
    }),
    read_dashboard: tool({
      description: "Read the current checked OpenUI dashboard program.",
      inputSchema: z.object({}),
      execute(_input, options) {
        return state(options).current;
      },
    }),
  };
}

export function createDashboardAgent(endpoint: RemoteToolClientOptions["endpoint"], model?: LanguageModel) {
  const hr = remoteTools(hrTools, {
    endpoint,
    scope: hrScope,
    headers(call) {
      const params = (call.harness?.extraBody as HrAgentContext | undefined)?.params;
      const token = params?.hrToken;
      if (typeof token !== "string" || !token) {
        throw new RemoteToolError("Sign in before requesting HR data.", "unauthorized");
      }
      return { authorization: `Bearer ${token}` };
    },
  });
  const { render_dashboard, edit_dashboard, read_dashboard } = drawingTools();
  const tools = { ...hr, render_dashboard, edit_dashboard, read_dashboard };
  return createHarness<typeof tools, HrAgentContext>({
    host: virtualHost<HrAgentContext>(), model, tools, system: guide,
    // The model has no clock, and people ask for "this year".
    turnOptions: () => ({ system: `${guide}\nToday is ${new Date().toISOString().slice(0, 10)}.` }),
    runtime: { bash: false },
  });
}

export default createDashboardAgent({
  fetch(request) {
    const endpoint = process.env.PEBBLE_HR_TOOLS_URL;
    if (!endpoint) return Response.json({ error: "The demo HR tool service is unavailable." }, { status: 503 });
    const url = new URL(endpoint);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/api/agent-tools" ||
      !(url.protocol === "https:" || url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) {
      return Response.json({ error: "The demo HR tool service is unavailable." }, { status: 503 });
    }
    return fetch(new Request(url, request));
  },
});
