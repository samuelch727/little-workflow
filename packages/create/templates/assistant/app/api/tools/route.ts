import { remoteToolHandler, serveRemoteTools } from "@little-stack/harness/remote-tools";
import { calendarContract, readPerson } from "../../../agents/assistant/calendar.ts";
import { activePerson } from "../../../lib/people.ts";
import calendar from "../../../world/calendar.json" with { type: "json" };

/** Tools that run here, next to your database. The assistant calls this address, never the browser. */
export const POST = serveRemoteTools({
  authenticate: async request => {
    const secret = process.env.APP_TOOL_SECRET;
    const id = secret && await readPerson(secret, request.headers.get("x-person"));
    return id ? activePerson(id) : undefined;
  },
  tools: [remoteToolHandler(calendarContract, ({ from, through }, { principal }) => ({
    today: calendar.today,
    events: calendar.events.filter(({ date, who }) =>
      (who === "everyone" || who === principal.team) && (!from || date >= from) && (!through || date <= through)),
  }))],
});
