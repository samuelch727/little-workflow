import { z } from "zod";
import { checkDashboard } from "../../../dashboard/check.ts";
import { browserSession } from "../../../server/browser.ts";
import { dashboardStore } from "../../../server/dashboards.ts";
import { jsonBody, noStore, refused } from "../../../server/http.ts";

export function GET(request: Request) {
  const session = browserSession(request);
  if (!session) return refused(401, "Select a demo viewer first.");
  return Response.json(dashboardStore().list(session.viewer.id), { headers: noStore });
}

export async function POST(request: Request) {
  const session = browserSession(request);
  if (!session) return refused(401, "Select a demo viewer first.");
  const body = z.strictObject({ id: z.string().optional(), ui: z.string() }).safeParse(await jsonBody(request));
  if (!body.success) return refused(400, "Send a dashboard program and an optional dashboard ID.");
  const checked = checkDashboard(body.data.ui);
  if (!checked.ok) return refused(400, "The dashboard program is invalid.");
  const saved = dashboardStore().save(session.viewer.id, checked.ui, body.data.id);
  return saved ? Response.json(saved, { headers: noStore }) : refused(404, "No dashboard of yours has that ID.");
}
