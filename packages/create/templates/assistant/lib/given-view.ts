import type { UIMessage } from "ai";

/** What an app outside the browser gives to `/view/app`: a message with nothing but the view in it, and the stone of the assistant that drew it. */
export type GivenView = { message: UIMessage; stone: number; writing: boolean };

/** What the page says to the app: that it is there, how tall the view is, and what a button says for the person. */
export type ViewSays = { ready: true } | { height: number } | { say: string };
