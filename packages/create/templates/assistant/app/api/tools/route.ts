import { remoteToolHandler, serveRemoteTools } from "@little-stack/harness/remote-tools";
import { calendarContract, readPerson } from "../../../agents/assistant/calendar.ts";
import { activePerson } from "../../../lib/people.ts";
import { eventsFor } from "../../../lib/sources.ts";

/** Tools that run here, next to your database. The assistant calls this address, never the browser. */
export const POST = serveRemoteTools({
  authenticate: async request => {
    const secret = process.env.APP_TOOL_SECRET;
    const id = secret && await readPerson(secret, request.headers.get("x-person"));
    return id ? activePerson(id) : undefined;
  },
  tools: [remoteToolHandler(calendarContract, (dates, { principal }) => eventsFor(principal.team as string, dates))],
});
