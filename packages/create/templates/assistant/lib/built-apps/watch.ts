import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { watchCall } from "../../agents/assistant/built-apps.ts";
import { activePerson, type Person } from "../people.ts";
import { Refused } from "../refused.ts";
import { appOf, appsFor, callsOf } from "./apps.ts";
import { callApp } from "./call.ts";

// What an app that somebody built says while nobody is here: for the check of a trigger, the turn that it starts, and a
// workflow. Nobody could allow anything then, and LittleDB can make a call again to test a change. So it makes only the
// calls that read, and those that a person lets out alone.

type Asked = { app: string; call: string; input?: Record<string, unknown> };

async function watch(person: Person, asked: Asked) {
  const app = appOf(person, asked.app), call = callsOf(app.id).find(({ name }) => name === asked.call);
  if (call?.asks) throw new Refused(403, `${call.title} asks the person first, so it works only in a conversation.`);
  if (call && !call.alone) throw new Refused(403, `${call.title} can change something, so it works only in a conversation. Whoever built ${app.title} can change that in the panel beside the chat.`);
  const answer = await callApp(person, asked);
  return "signIn" in answer ? { ...answer, note: `Tell the person in one sentence that they have to sign in to ${answer.app}${answer.signIn === "again" ? " again" : ""}. A button for it stands beside your words.` } : answer;
}

/** For the assistant on this computer. */
export async function watchApp(id: string, asked: Asked) {
  const person = activePerson(id);
  if (!person) return { error: "This person can't use the app now." };
  return watch(person, asked).catch(error => { if (error instanceof Refused) return { error: error.message }; throw error; });
}

/** For LittleDB, on this app's own MCP server. */
export function addWatchCall(server: McpServer, person: Person) {
  const tool = server.registerTool(watchCall.name, { description: watchCall.description, inputSchema: watchCall.input, annotations: { readOnlyHint: true } }, async asked => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await watch(person, asked)) }] };
    } catch (error) {
      if (error instanceof Refused) return { isError: true, content: [{ type: "text" as const, text: error.message }] };
      throw error;
    }
  });
  if (!appsFor(person).length) tool.disable();
}
