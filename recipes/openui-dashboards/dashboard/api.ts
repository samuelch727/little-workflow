/** What the page and the server say to each other about people and saved dashboards. */

export type Viewer = {
  id: string;
  name: string;
  /** Their job, shown under the name. */
  title: string;
  /** Whose data they may see, in words. The HR tools enforce it; the page only shows it. */
  sees: string;
};

/** One dashboard as stored: the layout an agent wrote, never the numbers in it. */
export type SavedDashboard = {
  id: string;
  title: string;
  /** The OpenUI program. Everyone who opens it runs its queries as themselves. */
  ui: string;
  owner: { id: string; name: string };
  shared: boolean;
  updatedAt: string;
};

/**
 * Routes, all answered as the signed-in viewer:
 *   POST /api/viewer               { id }                 -> 204     demo sign-in, sets a cookie
 *   POST /api/hr/<tool>            the tool's input       -> the tool's output
 *   GET  /api/dashboards                                  -> SavedDashboard[]   own and shared
 *   POST /api/dashboards           { id?, ui }            -> SavedDashboard     create, or save over your own
 *   POST /api/dashboards/<id>/share { shared }            -> SavedDashboard     owner only
 *   POST /api/chat                 { id, messages, dashboard? } -> UI message stream   local mode
 *   POST /api/agent-token                                 -> { token }          connected mode
 * A refusal is a 4xx with { error }, one plain sentence the page may show.
 */
export type ApiError = { error: string };

/** The agent's two drawing tools. Apply the checked output after the tool call succeeds. */
export type RenderDashboardInput = { ui: string };
export type EditDashboardInput = { changes: string };
/** `ui` is the full checked dashboard after the call; `problems` is what the agent must fix. */
export type DashboardToolOutput = { ok: true; ui: string } | { ok: false; problems: string[] };
