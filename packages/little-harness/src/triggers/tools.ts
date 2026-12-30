import { tool, type Tool } from "ai";
import { z } from "zod";
import { isTestToolGate, type ToolGate } from "../tool-gate.js";
import { withEffect } from "../tool-effects.js";
import type { HarnessTriggerStore, RemoveTriggerResult, SetTriggerInput, SetTriggerResult, TestTriggerInput, TestTriggerResult, TriggerTestSource } from "./contract.js";
import { normalizeTriggerThen, normalizeTriggerWhen, TRIGGER_ID, triggerPreferences, triggerScriptPath, triggerTurnSchema, triggerWhenSchema } from "./definition.js";

export const TRIGGER_TOOL_NAMES = ["set_trigger", "test_trigger", "list_triggers", "remove_trigger"] as const;

const checkHelp =
  "Python checks use `def check(ctx)`. The context includes `ctx.args`, `ctx.event` (`None` if absent), `ctx.now` (ISO time), `ctx.log` for logging and previous state in `ctx.state` (initially `None`). " +
  "Each read-only tool in `ctx.tools` accepts its documented named arguments and returns a result. MCP tools that only read are there too, under the names you call them by. " +
  "Return `True`, `False` or a dict with `fire` and optional `data` and `state`, for example `{\"fire\": False, \"state\": {\"count\": 1}}`. " +
  "A cases file is optional. Save it beside the script (check.ts or check.py → check.cases.json) as a JSON array of {name, args?, state?, event?, tools, expect} with unique names. " +
  "The `tools` array has one {tool, input?, output} per tool call, in call order. `expect` is {fire, data?, state?}. " +
  "After a successful, authorized live test_trigger without `case`, save the returned `case` recording as one array entry.";

const id = z.string().regex(TRIGGER_ID);
export const triggerEventSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  at: z.string(),
  from: z.enum(["server", "agent", "littledb"]),
  data: z.json(),
  cause: z.array(z.string()),
});

export const setTriggerSchema = z.strictObject({
  id,
  when: triggerWhenSchema,
  script: triggerScriptPath.optional(),
  args: z.json().optional(),
  then: triggerTurnSchema,
  ...triggerPreferences,
}).refine(input => input.script !== undefined || input.args === undefined, "Trigger args require a script.");

export const testTriggerSchema = z.strictObject({
  script: triggerScriptPath,
  args: z.json().optional(),
  event: triggerEventSchema.optional(),
  state: z.json().optional(),
  case: z.string().optional(),
});

export function failedTriggerTest(message: string, reason: NonNullable<TestTriggerResult["reason"]>, state: TestTriggerResult["state"] = null): TestTriggerResult {
  return {
    status: "refused", reason, message,
    record: { at: new Date().toISOString(), ms: 0, status: "skipped", calls: [], logs: [], fired: false },
    state,
    case: null,
  };
}

export function triggersAreTestOnly(gate: ToolGate | undefined, mode?: "live" | "test"): boolean {
  return mode === "test" || isTestToolGate(gate) || (gate !== undefined && mode !== "live");
}

export function createTriggerTools(
  store: HarnessTriggerStore, testOnly: boolean, testSource?: Exclude<TriggerTestSource, { kind: "live" }>,
): Record<(typeof TRIGGER_TOOL_NAMES)[number], Tool<any, any>> {
  return {
    set_trigger: withEffect(tool({
      description: `Arm or replace a trigger for this session and owner. A check is an existing script file. Saved cases must pass. ${checkHelp}`,
      inputSchema: setTriggerSchema,
      async execute(input): Promise<SetTriggerResult> {
        if (testOnly) return { status: "refused", reason: "test_run", message: "Trigger changes are disabled in test runs." };
        const parsed = setTriggerSchema.safeParse(input);
        if (!parsed.success) return { status: "refused", reason: "invalid", message: parsed.error.issues[0]!.message };
        let normalized: SetTriggerInput;
        try {
          const spec = parsed.data;
          normalized = {
            id: spec.id, when: normalizeTriggerWhen(spec.when), then: normalizeTriggerThen(spec.then),
            ...(spec.script === undefined ? {} : { script: spec.script }),
            ...(spec.args === undefined ? {} : { args: spec.args }),
            ...(spec.fire === undefined ? {} : { fire: spec.fire }),
            ...(spec.once === undefined ? {} : { once: spec.once }),
            ...(spec.description === undefined ? {} : { description: spec.description }),
          };
        } catch (error) {
          return { status: "refused", reason: "invalid", message: error instanceof Error ? error.message : "Invalid trigger." };
        }
        return store.set(normalized);
      },
    }), "write"),
    test_trigger: withEffect(tool({
      description: `Check a script without arming or waking anything. Pass a saved case name to replay it. Test runs require a case. ${checkHelp}`,
      inputSchema: testTriggerSchema,
      async execute(input) {
        const checked = testTriggerSchema.safeParse(input);
        if (!checked.success) return failedTriggerTest("Select a valid script and saved case.", "invalid");
        const parsed = checked.data;
        const spec: TestTriggerInput = {
          script: parsed.script,
          ...(parsed.args === undefined ? {} : { args: parsed.args }),
          ...(parsed.event === undefined ? {} : { event: parsed.event }),
          ...(parsed.state === undefined ? {} : { state: parsed.state }),
          ...(parsed.case === undefined ? {} : { case: parsed.case }),
        };
        if (spec.case !== undefined) return store.test(spec, { kind: "saved", name: spec.case });
        if (testOnly && testSource) return store.test(spec, testSource);
        if (testOnly) return failedTriggerTest("Choose a saved case in a test run.", "test_run", spec.state);
        return store.test(spec, { kind: "live" });
      },
    }), "read"),
    list_triggers: withEffect(tool({
      description: "List triggers owned by this caller.",
      inputSchema: z.strictObject({}),
      execute: () => store.list(),
    }), "read"),
    remove_trigger: withEffect(tool({
      description: "Remove one trigger owned by this caller.",
      inputSchema: z.strictObject({ id }),
      async execute(input): Promise<RemoveTriggerResult> {
        return testOnly ? { removed: false, reason: "test_run" } : store.remove(id.parse(input.id));
      },
    }), "write"),
  };
}
