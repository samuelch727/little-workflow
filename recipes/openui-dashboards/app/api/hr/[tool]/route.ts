import { browserSession } from "../../../../server/browser.ts";
import { hrApi } from "../../../../server/hr.ts";
import { jsonBody, refused } from "../../../../server/http.ts";

export async function POST(request: Request, { params }: { params: Promise<{ tool: string }> }) {
  const session = browserSession(request);
  if (!session) return refused(401, "Select a demo viewer first.");
  return hrApi.request(session.viewer, (await params).tool, await jsonBody(request));
}
