import { asHarnessWorkflow, defineWorkflow } from "@little-stack/workflow";
import { tool } from "ai";
import { z } from "zod";

const input = z.object({ value: z.string() });
const echo = defineWorkflow({
  id: "fixture.echo",
  input,
  tools: {
    echo: tool({
      inputSchema: input,
      execute: async ({ value }) => ({ echoed: value }),
    }),
  },
  plan: {
    steps: [{
      id: "echo",
      uses: "tool.call",
      with: { tool: "echo", args: { value: "{{ input.value }}" } },
      output: { mode: "json", schema: true },
    }],
  },
});

export default asHarnessWorkflow(echo, { definitionIdentity: "fixture.echo@1" });
