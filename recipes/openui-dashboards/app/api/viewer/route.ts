import { z } from "zod";
import { localBrowserRequest, selectViewer } from "../../../server/browser.ts";
import { jsonBody, noStore, refused } from "../../../server/http.ts";

export async function POST(request: Request) {
  if (!localBrowserRequest(request)) return refused(403, "Demo sign-in is available on localhost.");
  const body = z.object({ id: z.string() }).safeParse(await jsonBody(request));
  const cookies = body.success && selectViewer(request, body.data.id);
  if (!cookies) return refused(400, "Select a demo viewer.");
  const headers = new Headers(noStore);
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 204, headers });
}
