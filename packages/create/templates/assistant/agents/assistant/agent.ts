import { createHarness, virtualHost, type HarnessMcpServerConfig } from "@little-stack/harness";
import type { RemoteToolClientCall } from "@little-stack/harness/remote-tools";
import { generativeUI } from "@little-ui/little-harness";
import { z } from "zod";
import { inApp } from "./app-address.ts";
import { appTools } from "./app-tools.ts";
import { appInstructions, builtAppTools, watchServer, type YourApps } from "./built-apps.ts";
import { appServer } from "./company.ts";
import { databaseTools } from "./databases.ts";
import { documentTools } from "./documents.ts";
import { functionTools } from "./functions.ts";
import { inputTools } from "./inputs.ts";
import { groupGate } from "./group.ts";
import { isHelper } from "./helper-chat.ts";
import { helperGate, type HelperAccess } from "./helpers.ts";
import { clockOf, instructions, workplace } from "./instructions.ts";
import { catalog, liveActions, liveSources } from "./interfaces.ts";
import { lookTools } from "./look.ts";
import { workflows } from "./made-workflows.ts";
import { addresses, addressInstructions, network } from "./network.ts";
import { readOnlyInstructions, sharedInstructions, type SharedRole } from "./shared.ts";
import { tryTools } from "./try.ts";
import { whoInstructions, type Who } from "./who.ts";

/** LittleDB keeps this text, tests changes to it and sends the current version with every turn. */
export const managed = { bootstrap: { instructions }, schema: z.object({ instructions: z.string() }) };

type Context = {
  littledb?: { content?: { instructions?: string } };
  /**
   * What the app says about the person, from `userToken` in lib/littledb.ts. A turn that a trigger starts has only
   * what `app/api/agent-params` gives it, and none when LittleDB doesn't know that address.
   */
  params?: { company?: string; who?: Who; timeZone?: string; appToken?: string; helpers?: HelperAccess; shared?: SharedRole; writers?: string; apps?: YourApps };
};

/**
 * MCP servers. LittleDB connects to them for the assistant, so each needs an address on the internet. The assistant
 * finds their tools with `mcp_find_tools` and calls them with `mcp_call_tool`, as those of the apps that people connect
 * on the Apps page. It picks a server by its `description`, so say there who uses it for what.
 */
const servers: HarnessMcpServerConfig[] = [];

// This app's own server, `app/api/mcp`, for what each person keeps in it and for the apps they can use. LittleDB sends it the key that the app
// signed for that person, `params.appToken`, so the app never gives LittleDB a secret. LittleDB connects only to the
// servers it saw at the deploy, so `npm run deploy` deploys with APP_URL. While the app runs on your computer,
// `npm start` passes these calls on to it.
if (process.env.APP_URL) servers.push({
  id: "app",
  description: [appServer, watchServer].filter(Boolean).join(" "),
  transport: { type: "http", url: inApp("/api/mcp") },
  auth: { param: { bearer: "appToken" } },
  // Its marks say which tools only read, so a check of a trigger can call those.
  tools: { trustToolAnnotations: true },
});

// A server that needs your company's own account. LittleDB keeps the key as a secret of the agent,
// `npx littledb secrets set assistant LINEAR_TOKEN`, and adds it to each request:
// servers.push({
//   id: "linear",
//   description: "The company's issues in Linear",
//   transport: { type: "http", url: "https://mcp.linear.app/mcp" },
//   auth: { agent: { bearer: "LINEAR_TOKEN" } },
//   // Only a tool that you mark as a read can be called by a check, so that a trigger can watch it.
//   tools: { effects: { list_issues: "read" } },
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
    ...generativeUI({ catalog, sources: liveSources, actions: liveActions }).tools({ pages: "client" }),
    // Word, Excel, PowerPoint, PDF and Markdown. The browser hands these to the app too.
    ...documentTools,
    ...lookTools,
    ...tryTools,
    // Pages with functions of their own, which read the addresses in `network.ts` or go by who looks.
    ...functionTools,
    // What something outside sends to them, such as a shortcut on a phone.
    ...inputTools,
    // What people enter in those pages, for questions and for Excel files.
    ...databaseTools,
    // Apps that people built. The browser hands each call to the app, so no key and no token comes near the assistant.
    ...builtAppTools,
    // Their code runs in your app, so the assistant has them only once LittleDB knows the app's address.
    ...process.env.APP_URL && appTools(personIn),
  },
  ...addresses.length > 0 && { runtime: { network: network() } },
  triggers: true,
  dynamicWorkflows: workflows(),
  // The page shows what the model thinks, as it comes. It can repeat what a tool found and what the assistant remembers,
  // and in a group chat everyone sees it. Without this line LittleDB sends none of it.
  sendReasoning: true,
  turnOptions: ({ sessionId, extraBody }) => {
    const system = [extraBody?.littledb?.content?.instructions ?? managed.bootstrap.instructions];
    const { company, who, timeZone, shared, writers, apps } = extraBody?.params ?? {};
    if (company) system.push(workplace(company));
    system.push(addressInstructions());
    system.push(clockOf(timeZone));
    if (who) system.push(whoInstructions(who));
    if (shared) system.push(sharedInstructions(shared, writers));
    else if (writers) system.push(readOnlyInstructions(writers));
    if (apps) system.push(appInstructions(apps));
    const toolGate = shared?.group ? groupGate : isHelper(sessionId) ? helperGate : undefined;
    return { system: system.join("\n\n"), ...toolGate && { toolGate } };
  },
  // This app's own tools are always in view. They have `app_` in front.
  ...servers.length > 0 && { mcp: { servers, gateway: { aliases: { servers: ["app"] } } } },
});
