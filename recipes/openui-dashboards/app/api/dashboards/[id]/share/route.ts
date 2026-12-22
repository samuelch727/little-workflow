import { z } from "zod";
import { browserSession } from "../../../../../server/browser.ts";
import { dashboardStore } from "../../../../../server/dashboards.ts";
import { jsonBody, noStore, refused } from "../../../../../server/http.ts";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = browserSession(request);
  if (!session) return refused(401, "Select a demo viewer first.");
  const body = z.strictObject({ shared: z.boolean() }).safeParse(await jsonBody(request));
  if (!body.success) return refused(400, "Specify whether to share the dashboard.");
  const saved = dashboardStore().share(session.viewer.id, (await params).id, body.data.shared);
  return saved ? Response.json(saved, { headers: noStore }) : refused(404, "No dashboard of yours has that ID.");
}
