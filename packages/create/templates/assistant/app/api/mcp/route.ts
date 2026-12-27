import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { personOfAppToken } from "../../../lib/app-token.ts";
import { db } from "../../../lib/db.ts";
import { activePerson, type Person } from "../../../lib/people.ts";
import { orderNote } from "../../../lib/schema.ts";

/**
 * This app's own MCP server, for what a person keeps here. The assistant reaches it through LittleDB, which sends the
 * key `userToken` signed for that person. So each call is for one person, and sees only what is theirs. LittleDB needs
 * the app at a public address for this: `APP_URL` in `agents/assistant/agent.ts`.
 */
function serverFor(person: Person) {
  const server = new McpServer({ name: "assistant-app", version: "1.0.0" });

  server.registerTool("order_notes", {
    description: "The notes this person allowed the assistant to write on orders, newest first.",
    inputSchema: { order: z.string().optional().describe("Only the notes on this order, such as PB-3107") },
    annotations: { readOnlyHint: true },
  }, ({ order }) => {
    const notes = db().select({ order: orderNote.order, note: orderNote.note, at: orderNote.at }).from(orderNote)
      .where(and(eq(orderNote.person, person.id), order ? eq(orderNote.order, order) : undefined))
      .orderBy(desc(orderNote.at), desc(orderNote.id)).limit(50).all();
    const answer = { notes: notes.map(({ at, ...note }) => ({ ...note, at: at.toISOString() })) };
    return { content: [{ type: "text" as const, text: JSON.stringify(answer) }] };
  });

  return server;
}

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
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await serverFor(person).connect(transport);
  return transport.handleRequest(request);
}
