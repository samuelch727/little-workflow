import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { personOfAppToken } from "../../../lib/app-token.ts";
import { addWatchCall } from "../../../lib/built-apps/watch.ts";
import { addTools } from "../../../lib/company-data.ts";
import { activePerson } from "../../../lib/people.ts";

/**
 * This app's own MCP server, for what a person keeps here. The assistant reaches it through LittleDB, which sends the
 * key `userToken` signed for that person. So each call is for one person, and sees only what is theirs. LittleDB finds
 * the app at `APP_URL`, which `agents/assistant/agent.ts` uses. Its tools are in `lib/company-data.ts`, and
 * the one for apps that people built is in `lib/built-apps/watch.ts`.
 */
export async function POST(request: Request) {
  const [scheme, token] = (request.headers.get("authorization") ?? "").split(" ");
  const id = scheme?.toLowerCase() === "bearer" ? personOfAppToken(token) : undefined;
  // A blocked or removed person's key stops working at once, even before it ends.
  const person = id ? activePerson(id) : undefined;
  if (!person) {
    return Response.json({ message: "This key is wrong, old, or for a person who can't use the app now." }, {
      status: 401, headers: { "www-authenticate": "Bearer" },
    });
  }
  // A new server for each request: nothing is kept between calls, and nothing is shared between people.
  const server = new McpServer({ name: "assistant-app", version: "1.0.0" });
  addTools(server, person);
  addWatchCall(server, person);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
