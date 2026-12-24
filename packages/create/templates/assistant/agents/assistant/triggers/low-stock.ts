import { defineTrigger, every, script } from "@little-stack/harness";

/** A trigger you write yourself. It belongs to no person, so its answer goes to its own chat. */
export default defineTrigger({
  description: "Any bike below 5 in stock",
  when: every("1h"),
  check: script("checks/low-stock.ts", { below: 5 }),
  then: { prompt: "Stock is low. List the bikes and how many are left, say which sold fastest this week, and when more arrive." },
});
