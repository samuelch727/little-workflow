/** The assistant's name on every page. Its mark is in `components/assistant-mark.tsx`. */
export const assistant = "Pebble";
/**
 * Your company, for the server. A page in the browser gets the name from there. So one build of this app can serve another
 * company too, with `COMPANY` in its environment. The icon beside the name is in `lib/company.ts`.
 */
export const company = process.env.COMPANY || "Pebble Bikes";
