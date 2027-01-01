import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { localHost } from "../local-host/local-host.js";
import type { HarnessMcpClient, HarnessMcpConfig } from "../mcp.js";
import { checkContext, readTriggerTools, runTriggerCheck } from "./check.js";
import { readTriggerMcpTool } from "./mcp-read.js";
import { loadTriggerSource, triggerSourcePath } from "./source.js";

const pulls = [{ number: 7, title: "Sort orders by date" }];
const answer = { content: [{ type: "text", text: JSON.stringify(pulls) }] };
const calls: unknown[] = [];
const close = vi.fn(async () => {});
const reads = { annotations: { readOnlyHint: true } };
const inputSchema = { type: "object", properties: { repo: { type: "string" } } };
const connected: string[] = [];
const createClient = async ({ id }: { id: string }): Promise<HarnessMcpClient> => {
  connected.push(id);
  if (id === "away") throw new Error("connect ECONNREFUSED");
  return {
    tools: async () => ({
      list_pulls: { inputSchema, metadata: reads, execute: async args => { calls.push(args); return answer; } },
      merge_pull: { inputSchema, metadata: { annotations: { destructiveHint: true } }, execute: async args => { calls.push(args); return answer; } },
      limited: { inputSchema, metadata: reads, execute: async () => ({ isError: true, content: [{ type: "text", text: "Rate limit reached." }] }) },
    }),
    close,
  };
};
const server = (id: string, tools?: HarnessMcpConfig["servers"][number]["tools"]) =>
  ({ id, description: "Pull requests", transport: { type: "http", url: `https://${id}.example.test/mcp` }, ...(tools && { tools }) }) as const;
const config: HarnessMcpConfig = {
  servers: [server("git", { trustToolAnnotations: true }), server("plain"), server("marked", { effects: { list_pulls: "read" } }), server("away", { trustToolAnnotations: true })],
  gateway: { aliases: {} },
};
const turn = { session: "chat", turnId: "check", extraBody: {} };
const read = (name: string, input: Parameters<typeof readTriggerMcpTool>[2] = { repo: "bikes/shop" }, mcp = config) =>
  readTriggerMcpTool(mcp, name, input, { turn, createClient });

beforeEach(() => { calls.length = connected.length = 0; close.mockClear(); });

describe("an MCP tool in a trigger's check", () => {
  it("is called by the name the model sees, on its own server only", async () => {
    expect(await read("git_list_pulls")).toEqual({ status: "ok", value: answer });
    expect(await read("marked_list_pulls")).toEqual({ status: "ok", value: answer });
    expect(await read("mcp_call_tool", { server: "git", tool: "list_pulls", args: { repo: "bikes/shop" } }, { servers: config.servers })).toEqual({ status: "ok", value: answer });
    expect(calls).toEqual(Array(3).fill({ repo: "bikes/shop" }));
    expect(connected).toEqual(["git", "marked", "git"]);
    expect(close).toHaveBeenCalledTimes(3);
  });

  it("is refused unless the developer counts it as a read", async () => {
    for (const [name, input] of [
      ["git_merge_pull"], ["plain_list_pulls"], ["marked_limited"], ["git_absent"], ["nobody_list_pulls"], ["list_pulls"],
      ["mcp_call_tool", { server: "plain", tool: "list_pulls" }], ["mcp_call_tool", { server: "git", tool: "merge_pull" }],
      ["mcp_call_tool", { server: "git", tool: "absent" }], ["mcp_call_tool", { server: "nobody", tool: "list_pulls" }], ["mcp_call_tool", null],
    ] as const) expect(await read(name, input), name).toEqual({ status: "refused" });
    expect(await read("git_list_pulls", {}, { servers: config.servers })).toEqual({ status: "refused" });
    expect(await read("git_list_pulls", {}, { ...config, gateway: { aliases: { servers: ["plain"] } } })).toEqual({ status: "refused" });
    expect(await read("mcp_call_tool", { server: "git", tool: "merge_pull" }, { servers: config.servers })).toEqual({ status: "refused" });
    expect(await readTriggerMcpTool(undefined, "git_list_pulls", {}, { turn })).toEqual({ status: "refused" });
    expect(calls).toEqual([]);
  });

  it("says why it failed", async () => {
    expect(await read("git_limited")).toEqual({ status: "failed", message: "MCP tool git_limited answered with an error: Rate limit reached." });
    expect(await read("away_list_pulls")).toEqual({ status: "failed", message: expect.stringContaining("MCP server away is unavailable.") });
  });

  it("stops before the call when the check may not go on", async () => {
    await expect(readTriggerMcpTool(config, "git_list_pulls", {}, { turn, createClient, beforeCall: async () => { throw new Error("over"); } })).rejects.toThrow("over");
    expect(calls).toEqual([]);
    expect(close).toHaveBeenCalledOnce();
  });

  it("reaches a check on a local host", async () => {
    const dir = await mkdtemp(join(process.cwd(), ".trigger-mcp-"));
    try {
      const session = await localHost({ dataDir: join(dir, "data") }).sessions.getOrCreate({ id: "chat" });
      const post = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== "POST") return new Response(null, { status: 405 });
        const { id, method } = JSON.parse(String(init.body)) as { id?: number; method: string };
        if (id === undefined) return new Response(null, { status: 202 });
        const result = {
          initialize: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "git", version: "1" } },
          "tools/list": { tools: [{ name: "list_pulls", inputSchema, annotations: { readOnlyHint: true } }, { name: "merge_pull", inputSchema }] },
          "tools/call": answer,
        }[method];
        return Response.json({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "Unknown method" } }) });
      });
      const git = server("git", { trustToolAnnotations: true });
      const tools = readTriggerTools({}, { session, files: session.files, artifacts: session.artifacts },
        { mcp: { servers: [{ ...git, transport: { ...git.transport, fetch: post } }], gateway: { aliases: {} } } });
      await writeFile(join(dir, "check.js"), `export default async ({ tools, args, state }) => {
        const seen = state ?? 0;
        const fresh = JSON.parse((await tools[args.tool]({ repo: "bikes/shop" })).content[0].text).filter(({ number }) => number > seen);
        return { fire: fresh.length > 0, data: fresh, state: Math.max(seen, ...fresh.map(({ number }) => number)) };
      };`);
      const location = triggerSourcePath("agent:check.js", dir);
      const { program } = await loadTriggerSource(dir, location.entry, location.read);
      const check = (tool: string, state: number | null) => runTriggerCheck(program, checkContext("pulls", new Date().toISOString(), { args: { tool }, state }), tools);
      expect(await check("git_list_pulls", 6)).toMatchObject({ record: { status: "ok", result: { fire: true, data: pulls } }, state: 7 });
      expect(await check("git_list_pulls", 7)).toMatchObject({ record: { status: "ok", result: { fire: false } }, state: 7 });
      expect(await check("git_merge_pull", 7)).toMatchObject({ record: { status: "failed", error: { reason: "tool_refused", message: expect.stringContaining("tools.effects") } } });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
