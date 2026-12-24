import { createHarness, virtualHost } from "@little-stack/harness";
import { z } from "zod";
import { instructions } from "./instructions.ts";

/** LittleDB keeps this text, tests changes to it and sends the current version with every turn. */
export const managed = { bootstrap: { instructions }, schema: z.object({ instructions: z.string() }) };

type Context = { littledb?: { content?: { instructions?: string } } };

/** The assistant as LittleDB runs it. Files in `tools/`, `skills/` and `triggers/` are added by themselves. */
export default createHarness<{}, Context>({
  host: virtualHost<Context>(),
  triggers: true,
  turnOptions: ({ extraBody }) => ({
    system: extraBody?.littledb?.content?.instructions ?? managed.bootstrap.instructions,
  }),
  // Tools can also come from an MCP server. This one needs an account, so it is off:
  // mcp: {
  //   servers: {
  //     linear: { url: "https://mcp.linear.app/mcp", headers: { authorization: `Bearer ${process.env.LINEAR_TOKEN}` } },
  //   },
  // },
});
