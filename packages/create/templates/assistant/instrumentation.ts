/** Next.js calls this once, when the app starts. */
export async function register() {
  // Not in the edge runtime, which this app has nothing in.
  if (process.env.NEXT_RUNTIME === "nodejs") (await import("./lib/waking.ts")).keepLooking();
}
