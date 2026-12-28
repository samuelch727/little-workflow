import { expect, test } from "vitest";
import { loosenReasons, upkeepRule } from "./model-upkeep-policy.js";

const defaults = { goal: { objective: "quality" as const }, gates: { margin: 0.05, maxCostRatio: 1.2, maxLatencyRatio: null } };

test("a model change has no time limit unless the project or the agent sets one", () => {
  const none = upkeepRule(defaults, {});
  const project = upkeepRule(defaults, { gates: { maxLatencyRatio: 1.5 } });
  const agent = upkeepRule(defaults, { gates: { maxLatencyRatio: 1.5 } }, { gates: { maxLatencyRatio: null } });
  expect(none.effective.accept).toEqual({ cost: { atMost: 1.2 } });
  expect(project.effective.accept.latency).toEqual({ atMost: 1.5 });
  expect(agent.effective.accept).not.toHaveProperty("latency");
  expect(loosenReasons(project, none)).toEqual(["no latency ceiling"]);
  expect(loosenReasons(none, project)).toEqual([]);
  expect(loosenReasons(none, none)).toEqual([]);
  expect(loosenReasons(project, upkeepRule(defaults, { gates: { maxLatencyRatio: 2 } }))).toEqual(["a higher latency ceiling"]);
});
