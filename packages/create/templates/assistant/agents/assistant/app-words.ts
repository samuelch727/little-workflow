// The words about apps that people built, for the assistant and for the pages. The browser reads this file too.

/** `look_up_stock` is "Look up stock". */
export const titleFrom = (name: string) => name.replaceAll("_", " ").replace(/\bi\b/gu, "I").replace(/^./u, first => first.toUpperCase());

/** Asks an app while nobody is here. It is a tool of this app's own MCP server, so it has the server's name in front. */
export const watchTool = "app_watch_app";

// What a person does on the page, such as signing in, tells the assistant to go on. The page writes that into the
// conversation and shows it as what the person did, never as their words.

const start = "Nobody wrote this. On the page, the person ";
export const didMessage = () => `did-${crypto.randomUUID()}`;
export const isDid = ({ id }: { id: string }) => id.startsWith("did-");
/** `did` ends the sentence "the person …", such as `signed in to Depot`. */
export const didPrompt = (did: string) => `${start}${did}. Go on with what they wanted.`;
/** The same, read back, for the page: "You signed in to Depot". */
export const didWords = (text: string) => text.startsWith(start) ? `You ${text.slice(start.length).replace(/\. Go on with what they wanted\.$/u, "").replace("themselves", "yourself")}` : text;
