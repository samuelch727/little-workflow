import { tool, zodSchema, type PrepareStepFunction, type ToolSet } from "ai";
import { posix } from "node:path";
import { z } from "zod";
import { withEffect } from "../tool-effects.js";
import type { HarnessToolExecutionContext, HarnessToolResultSpoolingOptions } from "../types.js";
import { readingView, readPage } from "./tool-result-view.js";

export const READ_TOOL_RESULT = "read_tool_result";
/** A tool with its own toModelOutput decides what the model sees. Its long results are saved in here, and the reader never opens them. */
export const APP_ONLY_DIR = ".app-only";
const words = z.union([z.string(), z.array(z.string())]).optional();
const schema = z.object({
  path: z.string(),
  find: words,
  leaveOut: words,
  from: z.number().int().nonnegative().optional(),
});

export function outputDirectory(options: Exclude<HarnessToolResultSpoolingOptions, false> | undefined) {
  return options?.outputDir?.replace(/\/+$/u, "") || "/session/.tool-results";
}

/** Exactly `<dir>/<tool>/<call>.txt` or `.json`, which leaves out everything under APP_ONLY_DIR. */
export function eligiblePath(path: string, dir: string) {
  return /^\/(?:session|artifacts)\//u.test(path) && path.startsWith(dir + "/") &&
    !/[\\\0]/u.test(path) && posix.normalize(path) === path &&
    /^[a-zA-Z0-9._:-]{1,96}\/[a-zA-Z0-9._:-]{1,96}\.(txt|json)$/u.test(path.slice(dir.length + 1));
}

/**
 * Added to the tools of the model only, not to the runtime bridge or workflow steps. It reads with the turn's
 * own `files`, so it works on every host.
 */
export function withToolResultReader(tools: ToolSet, ctx: HarnessToolExecutionContext): ToolSet {
  if (ctx.toolResultSpooling === false || Object.keys(tools).length === 0) return tools;
  const dir = outputDirectory(ctx.toolResultSpooling);
  const refused = { error: "Use the exact path of a saved tool result from this session." };
  return {
    ...tools,
    [READ_TOOL_RESULT]: withEffect(tool({
      // Measured wording: it decides whether an agent opens a result it saw only in part.
      description: "Read or search a long tool result that you saw only in part. With find, returns the places that hold one of the words. With leaveOut, returns only the lines that hold none of the words, which helps when you know what is routine but not what to look for. With neither, returns the text from character from on. When the answer has next, call again with the same words and from set to next.",
      inputSchema: zodSchema(schema),
      execute: async ({ path, ...query }, { abortSignal }) => {
        if (!eligiblePath(path, dir)) return refused;
        const text = await ctx.files.read(path).then(file => file.text(), () => undefined);
        abortSignal?.throwIfAborted();
        return text === undefined ? refused : readPage(readingView(text), query);
      },
    }), "read"),
  };
}

export function activeWithReader(names: string[] | undefined, tools: ToolSet) {
  if (!names || !Object.hasOwn(tools, READ_TOOL_RESULT) || names.includes(READ_TOOL_RESULT)) return names;
  return [...names, READ_TOOL_RESULT];
}

/** Apply only to the author's filter. Closing replies and host limits still take precedence. */
export function prepareWithReader(prepare: PrepareStepFunction<any> | undefined, tools: ToolSet): PrepareStepFunction<any> | undefined {
  if (!prepare || !Object.hasOwn(tools, READ_TOOL_RESULT)) return prepare;
  return async event => {
    const result = await prepare(event);
    return result?.activeTools === undefined ? result : { ...result, activeTools: activeWithReader(result.activeTools as string[], tools) };
  };
}
