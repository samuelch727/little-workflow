import { createHarness, virtualHost } from "@little-stack/harness";
import { z } from "zod";
import { clockOf, instructions } from "./instructions.ts";

/** LittleDB keeps this text, tests changes to it and sends the current version with every turn. */
export const managed = { bootstrap: { instructions }, schema: z.object({ instructions: z.string() }) };

type Context = {
  littledb?: { content?: { instructions?: string } };
  /** What the app says about the person, from `userToken` in lib/littledb.ts. A turn that a trigger starts has none. */
  params?: { timeZone?: string };
};

/** The assistant as LittleDB runs it. Files in `tools/`, `skills/` and `triggers/` are added by themselves. */
export default createHarness<{}, Context>({
  host: virtualHost<Context>(),
  triggers: true,
  turnOptions: ({ extraBody }) => {
    const system = extraBody?.littledb?.content?.instructions ?? managed.bootstrap.instructions;
    const timeZone = extraBody?.params?.timeZone;
    return { system: timeZone ? `${system}\n\n${clockOf(timeZone)}` : system };
  },
  // Tools can also come from an MCP server. This one needs an account, so it is off:
  // mcp: {
  //   servers: {
  //     linear: { url: "https://mcp.linear.app/mcp", headers: { authorization: `Bearer ${process.env.LINEAR_TOKEN}` } },
  //   },
  // },
});
