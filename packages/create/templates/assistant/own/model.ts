/**
 * The model that answers with `npm run dev`, while LittleDB doesn't run the assistant. For example, run
 * `npm install @ai-sdk/anthropic`, put its key into `.env.local` as ANTHROPIC_API_KEY, and write:
 *
 *   import { anthropic } from "@ai-sdk/anthropic";
 *   export const model: Model | undefined = anthropic("claude-sonnet-5-6");
 */
export const model: Model | undefined = undefined;

type Model = Parameters<typeof import("./agents/assistant/local.ts").localAssistant>[0]["model"];
