/** Next.js calls this once, when the app starts. */
export async function register() {
  // Not in the edge runtime, which this app has nothing in.
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  (await import("./lib/schedules.ts")).keepRunning();
  (await import("./lib/waking.ts")).keepLooking();
  (await import("./lib/notices.ts")).keepTelling();
  // The setup guide in LittleDB waits for this before it sends the person here.
  void (await import("./lib/guide.ts")).note({ ready: true }).catch(() => {});
}
