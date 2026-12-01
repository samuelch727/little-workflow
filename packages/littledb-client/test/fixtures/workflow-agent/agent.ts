import { createHarness, virtualHost } from "@little-stack/harness";

export default createHarness({
  host: virtualHost(),
  system: "Echo values using the workflow tool.",
  runtime: { bash: false },
});
