import { browserSession } from "../../../server/browser.ts";
import { connectedConnection, connectedToken } from "../../../server/connected.ts";
import { noStore, refused } from "../../../server/http.ts";

export async function POST(request: Request) {
  const session = browserSession(request);
  if (!session) return refused(401, "Select a demo viewer first.");
  const connection = connectedConnection(process.env.NEXT_PUBLIC_AGENT_URL);
  const secret = process.env.LITTLEDB_USER_SECRET;
  if (!connection || !secret) return refused(503, "The connected demo is unavailable.");
  try {
    return Response.json({ token: await connectedToken(session, connection, secret) }, { headers: noStore });
  } catch {
    return refused(503, "The connected demo is unavailable.");
  }
}
