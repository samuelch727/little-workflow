import type { ToolResultPart } from "../protocol.js";

/** A part of what a page's tool hands the model: text, or a picture. */
export type ToolContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "file"; readonly data: Blob | Uint8Array; readonly mediaType?: string; readonly filename?: string };

/** What {@link toolContent} makes. Return it from a tool's `run`. */
export type ToolContent = { readonly type: "littledb.tool_content"; readonly parts: readonly ToolContentPart[] };

const made = new WeakSet<object>();

/**
 * Hands the model text and pictures from a page's tool, such as what the page looks like now:
 *
 * ```ts
 * look: uiTool({
 *   description: "See the page as the user sees it.",
 *   input: z.object({}),
 *   run: async () => toolContent([{ type: "text", text: "The seating plan" }, { type: "file", data: await picture() }]),
 * })
 * ```
 *
 * `data` is a `Blob` with its type, or bytes with a `mediaType`: PNG, JPEG, WebP or GIF. The model
 * sees the pictures where its provider takes them in a tool's result. The saved chat and the trace
 * get each picture's type, size and SHA-256, never its bytes.
 */
export function toolContent(parts: readonly ToolContentPart[]): ToolContent {
  const content = Object.freeze({ type: "littledb.tool_content" as const, parts: Object.freeze([...parts]) });
  made.add(content);
  return content;
}

/** The body for a tool's answer. `output` says in words what a LittleDB that takes no pictures here yet would miss. */
export async function answerOf(result: unknown): Promise<{ output: unknown; content?: ToolResultPart[] }> {
  if (typeof result !== "object" || result === null || !made.has(result)) return { output: result ?? null };
  const content = await Promise.all((result as ToolContent).parts.map(async (part): Promise<ToolResultPart> => {
    if (part.type === "text") return { type: "text", text: part.text };
    const mediaType = part.mediaType ?? (part.data instanceof Blob ? part.data.type : "");
    if (!mediaType) throw new TypeError("A file in toolContent needs a mediaType.");
    const bytes = part.data instanceof Blob ? new Uint8Array(await part.data.arrayBuffer()) : part.data;
    return { type: "file", mediaType, data: base64(bytes), ...(part.filename === undefined ? {} : { filename: part.filename }) };
  }));
  return { output: content.map(part => part.type === "text" ? part.text : `[file not shown to the model: ${part.mediaType}]`).join("\n"), content };
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}
