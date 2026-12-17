import { z } from "zod";

// Internal to the Harness CLI and its loopback server.
export const localTriggerEventPath = "/_local/trigger-event";
const nonempty = z.string().refine(value => value.trim() !== "" && !value.includes("\0"));

export const localTriggerEventInput = z.strictObject({
  name: z.string().refine(name => name.length > 0),
  data: z.json(),
  session: nonempty.optional(),
});
