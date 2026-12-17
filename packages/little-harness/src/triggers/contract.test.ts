import { describe, expect, expectTypeOf, it } from "vitest";
import { findTriggerCaseCall, matchesTriggerCaseResult } from "./cases.js";
import type {
  HarnessTriggerStore,
  RemoveTriggerResult,
  SetTriggerInput,
  SetTriggerResult,
  TestTriggerResult,
  TriggerCase,
  TriggerCheck,
  TriggerCheckResult,
  TriggerEvent,
  TriggerListEntry,
  TriggerManifestEntry,
  TriggerOptions,
  TriggerRunError,
  TriggerSpec,
  TriggerTestSource,
  TriggerThenInput,
} from "./contract.js";
import { triggerCausedEvent } from "./cause-chain.js";
import { decideTriggerFire } from "./firing.js";
import { hashTriggerSnapshot } from "./snapshot.js";

describe("trigger wire types", () => {
  it("describes developer, agent and reviewer specs for every when kind", () => {
    const developer = {
      id: "daily-summary",
      when: { kind: "cron", cron: "0 9 * * *", timezone: "Etc/UTC" },
      check: { inline: true },
      then: { kind: "turn", prompt: "Summarize the fixture." },
    } satisfies TriggerSpec;
    const agent = {
      id: "fixture-ready",
      when: { kind: "every", every: "5m" },
      check: { path: "checks/ready.ts", args: { label: "ready" } },
      then: { kind: "turn", prompt: "Review the fixture.", session: "here" },
    } satisfies TriggerSpec;
    const reminder = {
      id: "fixture-reminder",
      when: { kind: "at", at: "2026-12-10T09:00:00Z" },
      then: { kind: "turn", prompt: "Check the fixture.", session: "new" },
    } satisfies TriggerSpec;
    const reviewer = {
      id: "fixture-update",
      when: { kind: "event", event: "fixture.updated" },
      check: { path: "agent:checks/update.py" },
      then: { kind: "turn", prompt: "Summarize the change.", session: "fixture-chat" },
    } satisfies TriggerSpec;

    expectTypeOf(developer).toExtend<TriggerSpec>();
    expectTypeOf(agent).toExtend<TriggerSpec>();
    expectTypeOf(reminder).toExtend<TriggerSpec>();
    expectTypeOf(reviewer).toExtend<TriggerSpec>();
    expectTypeOf<{ prompt: string }>().toExtend<TriggerThenInput>();
    expectTypeOf<{ prompt: string }>().not.toExtend<TriggerSpec["then"]>();
    expectTypeOf<TriggerSpec["then"]["kind"]>().toEqualTypeOf<"turn" | "workflow" | "notify">();
  });

  it("distinguishes check results, state and named platform limits", () => {
    const check: TriggerCheck<{ label: string }> = ({ args }) => ({ fire: true, data: args, state: null });
    const result = { fire: true, data: { label: "ready" }, state: null } satisfies TriggerCheckResult;
    expectTypeOf(check).parameter(0).toHaveProperty("args").toEqualTypeOf<{ label: string }>();
    expectTypeOf<true>().toExtend<TriggerCheckResult>();
    expectTypeOf<false>().toExtend<TriggerCheckResult>();
    expectTypeOf<{ fire: boolean }>().toExtend<TriggerCheckResult>();
    expectTypeOf<{ fire: true; data: { label: string } }>().toExtend<TriggerCheckResult>();
    expectTypeOf<{ fire: false; state: null }>().toExtend<TriggerCheckResult>();
    expectTypeOf<typeof result>().toExtend<TriggerCheckResult>();
    expectTypeOf<{ fire: true; state: undefined }>().not.toExtend<TriggerCheckResult>();
    expectTypeOf<{ reason: "platform_limit"; limit: string; message: string }>().toExtend<TriggerRunError>();
    expectTypeOf<{ reason: "platform_limit"; message: string }>().not.toExtend<TriggerRunError>();
  });

  it("pins the scoped store and deployment metadata", () => {
    expectTypeOf<TriggerOptions["approval"]>().toEqualTypeOf<"auto" | "ask" | undefined>();
    expectTypeOf<Parameters<HarnessTriggerStore["set"]>[0]>().toEqualTypeOf<SetTriggerInput>();
    expectTypeOf<ReturnType<HarnessTriggerStore["set"]>>().toEqualTypeOf<Promise<SetTriggerResult>>();
    expectTypeOf<ReturnType<HarnessTriggerStore["remove"]>>().toEqualTypeOf<Promise<RemoveTriggerResult>>();
    expectTypeOf<ReturnType<HarnessTriggerStore["test"]>>().toEqualTypeOf<Promise<TestTriggerResult>>();
    expectTypeOf<Extract<TriggerTestSource, { kind: "recorded" }>["case"]>().toEqualTypeOf<TriggerCase>();
    expectTypeOf<TriggerEvent["cause"]>().toEqualTypeOf<readonly string[]>();
    expectTypeOf<Extract<SetTriggerResult, { status: "armed" }>["snapshot"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Extract<SetTriggerResult, { reason: "type_error" }>["details"][number]["column"]>().toEqualTypeOf<number | undefined>();
    expectTypeOf<Extract<TriggerListEntry, { status: "suspended" }>["reason"]>().toEqualTypeOf<"signing_generation_rotated">();
    expectTypeOf<TriggerManifestEntry>().not.toHaveProperty("prompt");
  });
});

describe("trigger snapshot", () => {
  it("hashes the entry and source independent of file order", () => {
    const entry = { path: "check.ts", source: 'import "./fixture.ts";\n' };
    const fixture = { path: "fixture.ts", source: "export const ready = true;\n" };
    const hash = hashTriggerSnapshot(entry.path, [entry, fixture]);
    expect(hash).toBe("sha256:95a0d51405644193efff7b8042d015d93650b6f5c673510110b93066846590d5");
    expect(hashTriggerSnapshot(entry.path, [fixture, entry])).toBe(hash);
    expect(hashTriggerSnapshot(entry.path, [entry, { ...fixture, source: "export const ready = false;\n" }])).not.toBe(hash);
    expect(hashTriggerSnapshot(fixture.path, [entry, fixture])).not.toBe(hash);
    expect(() => hashTriggerSnapshot(entry.path, [fixture])).toThrow(TypeError);
    expect(() => hashTriggerSnapshot(entry.path, [entry, entry])).toThrow(TypeError);
  });
});

describe("trigger firing", () => {
  const idle = { when: "every", armed: true, wake: "idle", queue: "available" } as const;

  it.each([
    ["edge", ["nothing", "fire", "nothing", "nothing", "fire"]],
    ["every", ["nothing", "fire", "fire", "nothing", "fire"]],
  ] as const)("tracks matching results in %s mode", (fire, actions) => {
    let lastMatched = false;
    const checks = ["unmatched", "matched", "matched", "unmatched", "matched"] as const;
    expect(checks.map((check) => {
      const decision = decideTriggerFire({ ...idle, fire, lastMatched, check });
      lastMatched = decision.lastMatched ?? false;
      return decision.action;
    })).toEqual(actions);
  });

  it("fires on matching events and on unchecked ticks", () => {
    expect(decideTriggerFire({ ...idle, when: "event", fire: "edge", lastMatched: true, check: "matched" }).action).toBe("fire");
    expect(decideTriggerFire({ ...idle, lastMatched: true, check: "unchecked" }).action).toBe("fire");
  });

  it("disarms once on the first durable fire, including when the queue is full", () => {
    expect(decideTriggerFire({ ...idle, once: true, check: "matched" })).toMatchObject({ action: "fire", disarm: true });
    expect(decideTriggerFire({ ...idle, when: "at", check: "matched", queue: "capacity" })).toMatchObject({ action: "hold", disarm: true });
    expect(decideTriggerFire({ ...idle, armed: false, once: true, check: "matched" }).action).toBe("nothing");
  });

  it("fires a checked at trigger once even when its set-time result was true", () => {
    expect(decideTriggerFire({ ...idle, when: "at", fire: "edge", lastMatched: true, check: "matched" }))
      .toMatchObject({ action: "fire", disarm: true });
  });

  it("folds new fires while a turn or retained wake is waiting", () => {
    const repeated = { ...idle, fire: "every", check: "matched", lastMatched: true } as const;
    expect(decideTriggerFire({ ...repeated, wake: "in_flight" }).action).toBe("fold");
    expect(decideTriggerFire({ ...repeated, wake: "pending", queue: "capacity" }).action).toBe("fold");
    expect(decideTriggerFire({ ...idle, check: "matched", queue: "capacity" })).toEqual({ action: "hold", lastMatched: true, disarm: false });
  });

  it("reports a permanent refusal without holding or folding the wake", () => {
    const wake = { ...idle, wake: "pending", fire: "every", check: "matched", queue: "permanent" } as const;
    expect(decideTriggerFire(wake)).toEqual({
      action: "nothing",
      lastMatched: true,
      disarm: false,
      failure: "permanent_refusal",
    });
  });

  it.each(["failed", "skipped"] as const)("keeps the last edge on a %s check", (check) => {
    expect(decideTriggerFire({ ...idle, lastMatched: true, check })).toMatchObject({ action: "nothing", lastMatched: true });
  });
});

describe("trigger saved cases", () => {
  it("matches a recorded tool and canonical input", () => {
    const calls = [{ tool: "read_fixture", input: { label: "ready", slot: 1 } }, { tool: "read_fixture" }];
    expect(findTriggerCaseCall(calls, { tool: "read_fixture", input: { slot: 1, label: "ready" } })).toBe(0);
    expect(findTriggerCaseCall(calls, { tool: "read_fixture", input: {} })).toBe(1);
    expect(findTriggerCaseCall(calls, { tool: "read_fixture", input: null })).toBe(-1);
    expect(findTriggerCaseCall(calls, { tool: "read_other" })).toBe(-1);
  });

  it("compares fire and recursively checks data and state", () => {
    const result = { fire: true, data: { items: [{ label: "ready", count: 1 }], extra: true }, state: null };
    expect(matchesTriggerCaseResult({ fire: true, data: { items: [{ label: "ready" }] }, state: null }, result)).toBe(true);
    expect(matchesTriggerCaseResult({ fire: true, data: { items: [] } }, result)).toBe(false);
    expect(matchesTriggerCaseResult({ fire: true, data: { items: [{ label: "later" }] } }, result)).toBe(false);
    expect(matchesTriggerCaseResult({ fire: false }, result)).toBe(false);
    expect(matchesTriggerCaseResult({ fire: true, state: null }, { fire: true })).toBe(false);
  });
});

describe("trigger cause chain", () => {
  it("skips direct and indirect causes without conflating owners", () => {
    const trigger = '["agent","production",["user","owner-a"],"notice"]';
    const sibling = '["agent","production",["user","owner-b"],"notice"]';
    expect(triggerCausedEvent(trigger, [trigger])).toBe(true);
    expect(triggerCausedEvent(trigger, [trigger, sibling])).toBe(true);
    expect(triggerCausedEvent(trigger, [sibling])).toBe(false);
    expect(triggerCausedEvent(trigger, [])).toBe(false);
  });
});
