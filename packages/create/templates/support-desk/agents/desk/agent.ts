import { createHarness, virtualHost } from "@little-stack/harness";
import { z } from "zod";
import { instructions } from "./text.ts";
import type { DeskContext } from "./state.ts";

const schema = z.object({ instructions: z.string() });

export const managed = { bootstrap: { instructions }, schema };

export default createHarness<{}, DeskContext>({
  host: virtualHost<DeskContext>(),
  turnOptions: ({ extraBody }) => ({
    system: extraBody?.littledb?.content?.instructions ?? managed.bootstrap.instructions,
  }),
});
