import { createHarness, virtualHost, type HarnessMcpServerConfig } from "@little-stack/harness";
import type { RemoteToolClientCall } from "@little-stack/harness/remote-tools";
import { generativeUI } from "@little-ui/little-harness";
import { z } from "zod";
import { calendarTool } from "./calendar.ts";
import { isHelper } from "./helper-chat.ts";
import type { HelperAccess } from "./helpers.ts";
import { clockOf, helperInstructions, instructions } from "./instructions.ts";
import { catalog, sources } from "./interfaces.ts";
import { workflows } from "./made-workflows.ts";

/** LittleDB keeps this text, tests changes to it and sends the current version with every turn. */
export const managed = { bootstrap: { instructions }, schema: z.object({ instructions: z.string() }) };

type Context = {
  littledb?: { content?: { instructions?: string } };
  /**
   * What the app says about the person, from `userToken` in lib/littledb.ts. A turn that a trigger starts has only
   * what `app/api/agent-params` gives it, and none when LittleDB doesn't know that address.
   */
  params?: { timeZone?: string; appToken?: string; helpers?: HelperAccess };
};

/**
 * MCP servers. LittleDB connects to them for the assistant, so each needs an address on the internet. Their tools
 * have the server's name in front, such as `app_order_notes`. LittleDB asks each server for its tools when a turn
 * starts, and a server that refuses with no sign-in declared stops the turn. So add one only once it answers LittleDB.
 */
const servers: HarnessMcpServerConfig[] = [];

// This app's own server, `app/api/mcp`, for what each person keeps in it. LittleDB sends it the key that the app
// signed for that person, `params.appToken`, so the app never gives LittleDB a secret. Deploy with APP_URL set in your
// terminal too, the same address as the secret: LittleDB connects only to the servers it saw at the deploy.
if (process.env.APP_URL) servers.push({
  id: "app",
  description: "This app: what the person saved in it.",
  transport: { type: "http", url: new URL("/api/mcp", process.env.APP_URL).href },
  auth: { param: { bearer: "appToken" } },
});

// A public server needs no account, such as Exa's web search. Exa (exa.ai) gets what the assistant searches for and
// the addresses it opens. It is off, because LittleDB's requests to it were refused (HTTP 403) when this was written.
// servers.push({
//   id: "web",
//   description: "The public web, through Exa's search. Search only for what anyone could look up, never for a person or a customer.",
//   transport: { type: "http", url: "https://mcp.exa.ai/mcp" },
//   tools: { include: ["web_search_exa", "web_fetch_exa"], rename: { web_search_exa: "search", web_fetch_exa: "fetch" } },
// });

// A server that needs your company's own account. LittleDB keeps the key as a secret of the agent,
// `npx littledb secrets set assistant LINEAR_TOKEN`, and adds it to each request:
// servers.push({
//   id: "linear",
//   description: "Pebble Bikes' issues in Linear",
//   transport: { type: "http", url: "https://mcp.linear.app/mcp" },
//   auth: { agent: { bearer: "LINEAR_TOKEN" } },
// });

/** LittleDB says who is talking: `u:` and their id. */
function personIn({ harness }: RemoteToolClientCall) {
  const { userId } = (harness?.extraBody ?? {}) as { userId?: string };
  return userId?.startsWith("u:") ? userId.slice(2) : undefined;
}

/** The assistant as LittleDB runs it. Files in `tools/`, `skills/` and `triggers/` are added by themselves. */
export default createHarness<{}, Context>({
  host: virtualHost<Context>(),
  // Charts, tables and things to try, drawn in the chat by little-ui. The person's browser saves and opens pages, as that person.
  tools: {
    ...generativeUI({ catalog, sources }).tools({ pages: "client" }),
    // Its code runs in your app, so the assistant has it only once LittleDB knows the app's address.
    ...process.env.APP_URL && { company_calendar: calendarTool(personIn) },
  },
  triggers: true,
  dynamicWorkflows: workflows(),
  turnOptions: ({ sessionId, extraBody }) => {
    const system = [extraBody?.littledb?.content?.instructions ?? managed.bootstrap.instructions];
    const timeZone = extraBody?.params?.timeZone;
    if (timeZone) system.push(clockOf(timeZone));
    if (isHelper(sessionId)) system.push(helperInstructions);
    return { system: system.join("\n\n") };
  },
  ...servers.length > 0 && { mcp: { servers, gateway: { listToolName: false, callToolName: false, aliases: {} } } },
});
