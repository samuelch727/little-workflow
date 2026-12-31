import { remoteToolHandler } from "@little-stack/harness/remote-tools";
import { checkInput } from "@little-ui/ai-sdk";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { z } from "zod";
import type { sources } from "../agents/assistant/company.ts";
import { people, whom } from "../agents/assistant/contracts.ts";
import type { Change } from "./allow.ts";
import type { Answer } from "./ask-tool.ts";
import { listPeople, type Person } from "./people.ts";

// What the app answers about your company. So far that is only who uses this app.

/**
 * What the interfaces show, for the person who looks at them. The assistant wrote the query and nobody checked it, so
 * check it here, answer only what this person may see, and change nothing. `agents/assistant/company.ts` describes them.
 */
export const answers: Record<keyof typeof sources, Answer> = {
  people: async query => find(await checkInput(whom, query)),
};

const find = ({ name = "", team = "" }: z.infer<typeof whom>) => ({
  people: listPeople()
    .filter(each => each.state === "active" && each.name.toLowerCase().includes(name.toLowerCase()) && (!team || each.team.toLowerCase() === team.toLowerCase()))
    .map(({ id, name, team }) => ({ id, name, team })),
});

/** The tools of `agents/assistant/contracts.ts`. The second value of each has `principal`, the person whose turn it is. */
export const toolHandlers = [remoteToolHandler(people, find)];

/** What happens after Allow, for each tool that asks first. Check here what this person may change, and write to your own system. */
export const changes: Record<string, Change> = {};

/** What the app's own MCP server has for one person, `app/api/mcp`. Add a tool with `server.registerTool`, and say in `appServer` what it has. */
export function addTools(_server: McpServer, _person: Person) {}
