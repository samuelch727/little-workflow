import { createHash } from "node:crypto";
import { harnessToolContext, withEffect } from "@little-stack/harness";
import { tool, type ModelMessage, type ToolExecutionOptions } from "ai";
import { z } from "zod";
import { isHelper } from "./helper-chat.ts";

/**
 * The public web, through Parallel (parallel.ai). It gets what the assistant searches for and the addresses it opens,
 * and nothing about who asks. It answers without an account, within limits. With one there are more searches: set
 * PARALLEL_API_KEY. To use another service, change `ask`. To do without the web, delete `search_web.ts` and
 * `read_web_page.ts` in `tools/`.
 */
const service = "https://search.parallel.ai/mcp";

type Found = { url: string; title: string | null; publish_date: string | null; excerpts: string[] | null; full_content?: string | null };
type Answer = { results?: Found[]; errors?: { http_status_code: number | null }[] };

/** Its answer, or what to tell the assistant when there is none. */
async function ask(name: "web_search" | "web_fetch", input: object, session: string, signal?: AbortSignal): Promise<Answer | { error: string }> {
  const key = process.env.PARALLEL_API_KEY;
  // Parallel counts the free searches of a conversation by this name. It can't tell from it whose conversation it is.
  const session_id = createHash("sha256").update(session).digest("hex");
  try {
    const response = await fetch(service, {
      method: "POST", signal,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...key && { authorization: `Bearer ${key}` } },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { ...input, session_id } } }),
    });
    if (response.status === 401) return { error: "The web search refuses this app's PARALLEL_API_KEY. The developer of this app has to look at it." };
    if (response.status === 429) return { error: "The web search has no more free searches right now. Try again in a few minutes. The developer of this app can set PARALLEL_API_KEY for more." };
    if (!response.ok) return { error: `The web search doesn't work right now (HTTP ${response.status}).` };
    const text = await response.text();
    // The answer is JSON, or the same JSON in a stream of events.
    const { result, error } = JSON.parse(/^data: (.+)$/mu.exec(text)?.[1] ?? text) as { result?: { isError?: boolean; content?: { text?: string }[]; structuredContent?: Answer }; error?: { message: string } };
    if (!result?.structuredContent || result.isError) return { error: error?.message ?? result?.content?.[0]?.text ?? "The web search gave no answer." };
    return result.structuredContent;
  } catch {
    signal?.throwIfAborted();
    return { error: "The web search can't be reached right now." };
  }
}

/** A longer result would go into a file, and the assistant would see only its first lines. */
const fits = (result: object) => Buffer.byteLength(JSON.stringify(result, null, 2)) <= 16_000;
const partsOf = ({ excerpts }: Found) => (excerpts ?? []).map(part => part.trim()).join("\n\n…\n\n");

export const searchWeb = () => withEffect(tool({
  description: "Search the public web. Gives pages, the best first, with the parts that matter. What you search for leaves the company.",
  inputSchema: z.object({
    question: z.string().describe("What you want to find out, in a sentence. Say here when it has to be recent, or from a certain kind of source."),
    searches: z.array(z.string()).min(1).describe("Two or three different searches for it, with three to six words each"),
  }),
  execute: async ({ question, searches }, options) => {
    const answer = await ask("web_search", { objective: question, search_queries: searches }, harnessToolContext(options).session.id, options.abortSignal);
    if ("error" in answer) return answer;
    const pages: object[] = [];
    for (const found of answer.results ?? []) {
      const page = { url: found.url, title: found.title ?? "", ...found.publish_date && { date: found.publish_date }, text: partsOf(found) };
      if (!fits({ pages: [...pages, page] })) break;
      pages.push(page);
    }
    return { pages };
  },
}), "read");

export const readWebPage = () => withEffect(tool({
  description: "Read one public web page, or a PDF on the web. It opens only an address that the person gave you or that a search or another page showed.",
  inputSchema: z.object({
    url: z.string().describe("The address, exactly as you saw it"),
    question: z.string().describe("What you want to know from the page, in a few words"),
  }),
  execute: async ({ url, question }, options) => {
    const { session, files } = harnessToolContext(options);
    if (!isSeen(url, options.messages, isHelper(session.id))) {
      return { error: "You can open only an address that the person gave you, or that a search or another page showed, exactly as it stood there. Search for the page first." };
    }
    const answer = await ask("web_fetch", { urls: [url], objective: question.slice(0, 200), full_content: true }, session.id, options.abortSignal);
    if ("error" in answer) return answer;
    const [page] = answer.results ?? [];
    if (!page) {
      const status = answer.errors?.[0]?.http_status_code;
      return { error: status === 404 ? "There is no such page." : `This page can't be read${status ? ` (HTTP ${status})` : ""}. It may need an account, or keep programs out.` };
    }
    const about = { url: page.url, title: page.title ?? "" };
    const whole = page.full_content ?? partsOf(page);
    if (fits({ ...about, text: whole })) return { ...about, text: whole };
    const { path } = await files.writeText(`/session/web/${options.toolCallId.replace(/[^\w-]/gu, "")}.md`, whole, { mediaType: "text/markdown" });
    return { ...about, parts: partsOf(page), whole: path };
  },
}), "read");

/**
 * Whether an address stands in the conversation, in the person's words or in what the web showed. The assistant can't
 * make one up. Otherwise a web page could tell it to open an address with something in it that the person keeps here.
 * The first message to a helper is from the assistant too.
 */
function isSeen(url: string, messages: ToolExecutionOptions<unknown>["messages"], helper: boolean) {
  const seen = messages.slice(helper ? 1 : 0).flatMap(wordsIn).join("\n");
  return seen.includes(plain(url));
}

function wordsIn({ role, content }: ModelMessage) {
  if (role === "user") return typeof content === "string" ? content : content.flatMap(part => part.type === "text" ? part.text : []);
  if (role !== "tool") return [];
  return content.flatMap(part => part.type === "tool-result" && ["search_web", "read_web_page"].includes(part.toolName) ? JSON.stringify(part.output) : []);
}

/** People leave out the start of an address, and a place in a page is still the same page. */
const plain = (url: string) => url.trim().replace(/^https?:\/\//iu, "").replace(/#.*$/u, "").replace(/\/$/u, "");
