import { standInModel } from "./world/stand-in.ts";

/**
 * The model that answers with `npm run dev`, while LittleDB doesn't run the assistant. This one is a stand-in with a small
 * script. For real answers, install a provider such as @ai-sdk/anthropic and put its model here.
 */
export const model: Model | undefined = standInModel({ slow: true });

type Model = Parameters<typeof import("./agents/assistant/local.ts").localAssistant>[0]["model"];
