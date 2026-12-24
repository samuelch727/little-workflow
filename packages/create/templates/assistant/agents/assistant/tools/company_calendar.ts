import { calendarTool } from "../calendar.ts";

/** A tool whose code runs in your app, next to your database. LittleDB says who is talking: `u:` and their id. */
export default calendarTool(call => {
  const { userId } = (call.harness?.extraBody ?? {}) as { userId?: string };
  return userId?.startsWith("u:") ? userId.slice(2) : undefined;
});
