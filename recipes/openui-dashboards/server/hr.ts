import { RemoteToolError, remoteToolHandler, serveRemoteTools, type RemoteToolContract, type ServeRemoteToolsOptions } from "@little-stack/harness/remote-tools";
import { headcount, attrition, leaveTaken, openRoles } from "../hr/contracts.ts";
import { answers, DepartmentRefused } from "../hr/answers.ts";
import { hrScope } from "../hr/remote.ts";
import type { DemoViewer } from "../hr/viewers.ts";
import { hrPrincipal } from "./hr-token.ts";
import { noStore, refused } from "./http.ts";

type Principal = NonNullable<Awaited<ReturnType<typeof hrPrincipal>>>;
type ToolRoute = {
  route(viewer: DemoViewer, raw: unknown): Promise<Response>;
  remote: ServeRemoteToolsOptions<Principal>["tools"][number];
};
function implementation<I, O>(
  contract: RemoteToolContract<I, O>,
  answer: (viewer: DemoViewer, input: I, asOf: Date) => O,
  now: () => Date,
) {
  return {
    route: async (viewer: DemoViewer, raw: unknown) => {
      const parsed = await contract.inputSchema.validate!(raw);
      if (!parsed.success) return refused(400, `Invalid arguments for ${contract.name}.`);
      try {
        return Response.json(answer(viewer, parsed.value, now()), { headers: noStore });
      } catch (error) {
        if (error instanceof DepartmentRefused) return refused(403, error.message);
        throw error;
      }
    },
    remote: remoteToolHandler<I, O, Principal>(contract, (input, { principal, call }) => {
      if (call.scope !== hrScope ||
        (principal.chatSessionId !== undefined && call.sessionId !== principal.chatSessionId)) {
        throw new RemoteToolError("This credential does not belong to this chat session.", "forbidden");
      }
      try {
        return answer(principal.viewer, input, now());
      } catch (error) {
        if (error instanceof DepartmentRefused) throw new RemoteToolError(error.message, "forbidden");
        throw error;
      }
    }),
  };
}

export function createHrApi(now = () => new Date()) {
  const routes = new Map<string, ToolRoute>([
    [headcount.name, implementation(headcount, answers.headcount, now)],
    [attrition.name, implementation(attrition, answers.attrition, now)],
    [leaveTaken.name, implementation(leaveTaken, answers.leave_taken, now)],
    [openRoles.name, implementation(openRoles, answers.open_roles, now)],
  ]);
  return {
    request: async (viewer: DemoViewer, tool: string, raw: unknown) => {
      const route = routes.get(tool);
      return route ? route.route(viewer, raw) : refused(404, "Unknown HR tool.");
    },
    remote: serveRemoteTools({ tools: [...routes.values()].map(route => route.remote), authenticate: hrPrincipal }),
  };
}

export const hrApi = createHrApi();
