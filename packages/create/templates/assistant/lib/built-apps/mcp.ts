import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { titleFrom } from "../../agents/assistant/app-words.ts";
import type { Input } from "../../agents/assistant/built-apps.ts";
import { freeName, nameFrom, type Call } from "./describe.ts";
import { fetchOutside, Inside, Unreachable } from "./outside.ts";

// An MCP server that wants to be signed in to in a way of its own. One with the standard sign-in of MCP belongs on the Apps page, as an app that LittleDB connects.

/** The server didn't take the request, with its HTTP status. */
export class McpRefused extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Talks to a server with these headers, and hangs up. */
async function talk<T>(url: URL, headers: Record<string, string>, work: (client: Client) => Promise<T>) {
  const client = new Client({ name: "pebble", version: "1.0.0" });
  let problem: unknown, refused: number | undefined;
  const ask: typeof fetch = async (input, init) => {
    const response = await fetchOutside(input, init).catch(error => { problem = error; throw error; });
    // A server need not offer a stream of its own, and says 405 then.
    if (!response.ok && init?.method === "POST") refused = response.status;
    return response;
  };
  try {
    await client.connect(new StreamableHTTPClientTransport(url, { fetch: ask, requestInit: { headers } }));
    return await work(client);
  } catch (error) {
    if (problem instanceof Inside || problem instanceof Unreachable) throw problem;
    if (refused !== undefined) throw new McpRefused(refused, `It answered ${refused}.`);
    if (error instanceof StreamableHTTPError && error.code) throw new McpRefused(error.code, `It answered ${error.code}.`);
    throw new Unreachable(`${url.host} doesn't answer as an MCP server: ${(error as Error).message}`);
  } finally {
    await client.close().catch(() => {});
  }
}

/** What the server has, as calls. Only a tool that says so itself counts as one that only reads. */
export function toolsOf(url: URL, headers: Record<string, string>) {
  return talk(url, headers, async client => {
    const calls: (Call & { tool: string })[] = [], names = new Set<string>();
    for (let cursor: string | undefined; ;) {
      const { tools, nextCursor } = await client.listTools(cursor ? { cursor } : {});
      for (const { name: tool, title, description = "", inputSchema, annotations } of tools) {
        const name = freeName(nameFrom(tool) || "tool", names);
        names.add(name);
        const { properties = {}, required } = inputSchema as Input;
        calls.push({ name, tool, title: title ?? annotations?.title ?? titleFrom(name), about: description.slice(0, 1000), method: "MCP", path: tool, input: { type: "object", properties, ...required?.length && { required } }, places: {}, asks: annotations?.readOnlyHint !== true });
      }
      if (!nextCursor) return { title: client.getServerVersion()?.title ?? client.getServerVersion()?.name, note: client.getInstructions(), calls };
      cursor = nextCursor;
    }
  });
}

/** Makes one call. `failed` means that the tool itself says so. */
export function callTool(url: URL, headers: Record<string, string>, tool: string, input: Record<string, unknown>) {
  return talk(url, headers, async client => {
    const { content, structuredContent, isError } = await client.callTool({ name: tool, arguments: input }, undefined, { timeout: 100_000 });
    const text = (content as { type: string; text?: string }[] | undefined)?.map(part => part.text ?? `(${part.type})`).join("\n") ?? "";
    return { failed: isError === true, text: structuredContent ? JSON.stringify(structuredContent) : text };
  });
}
