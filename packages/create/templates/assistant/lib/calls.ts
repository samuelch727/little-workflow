import type { UIMessageChunk } from "ai";

/** In milliseconds. What is over already stands right behind its call. */
const apart = 200;

/**
 * The calls of tools in an answer that somebody begins to read while it is written. It comes from its start, so there are
 * calls in it that are over. Nothing may do those a second time.
 */
export class Calls {
  #begun = new Map<string, { tool: string; at: number }>();
  #over = new Set<string>();

  /** Reads along. `done` hears of each call that has an answer, and whether it got that `now`. */
  watch(answer: ReadableStream<UIMessageChunk>, done?: (tool: string, output: unknown, now: boolean) => void) {
    return answer.pipeThrough(new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform: (chunk, on) => {
        on.enqueue(chunk);
        if (chunk.type === "tool-input-available") this.#begun.set(chunk.toolCallId, { tool: chunk.toolName, at: Date.now() });
        if (chunk.type !== "tool-output-available" && chunk.type !== "tool-output-error") return;
        this.#over.add(chunk.toolCallId);
        const call = this.#begun.get(chunk.toolCallId);
        if (chunk.type === "tool-output-available" && call) done?.(call.tool, chunk.output, Date.now() - call.at >= apart);
      },
    }));
  }

  /** Does a call, unless it is over. Then nobody waits for what it gives. */
  once(run: (input: any, context: { toolCallId: string }) => unknown) {
    return async (input: unknown, context: { toolCallId: string }) => {
      await new Promise(resolve => setTimeout(resolve, apart));
      return this.#over.has(context.toolCallId) ? undefined : run(input, context);
    };
  }
}
