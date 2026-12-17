import type { Json } from "../harness-contract-v1/harness.js";
import { canonicalJson } from "../utils/canonical-hash.js";
import type { TriggerCase } from "./contract.js";

type TriggerCaseCall = Readonly<Pick<TriggerCase["tools"][number], "tool" | "input">>;
type TriggerCaseResult = Readonly<TriggerCase["expect"]>;

/** Match within the unused recordings. The caller can consume the returned index. */
export function findTriggerCaseCall(recorded: readonly TriggerCaseCall[], call: TriggerCaseCall): number {
  const input = canonicalCaseInput(call.input);
  return recorded.findIndex((candidate) =>
    candidate.tool === call.tool && canonicalCaseInput(candidate.input) === input
  );
}

export function matchesTriggerCaseResult(expect: TriggerCaseResult, result: TriggerCaseResult): boolean {
  return expect.fire === result.fire &&
    (expect.data === undefined || contains(result.data, expect.data)) &&
    (expect.state === undefined || contains(result.state, expect.state));
}

function canonicalCaseInput(input: Json | undefined): string {
  return canonicalJson(input === undefined ? {} : input);
}

function contains(actual: Json | undefined, expected: Json): boolean {
  if (expected === null || typeof expected !== "object") return actual === expected;
  if (Array.isArray(expected)) {
    return Array.isArray(actual) && actual.length === expected.length &&
      expected.every((item, index) => contains(actual[index], item));
  }
  if (actual === undefined || actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
  return Object.entries(expected).every(([key, value]) => Object.hasOwn(actual, key) && contains(actual[key], value));
}
