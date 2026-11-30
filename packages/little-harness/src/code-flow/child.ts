import { CodeFlowError } from "./run.js";
import type { CodeFlowChildBinding, CodeFlowResultAuthority, CodeFlowValue, QualifiedCodeFlowChildRunner } from "./types.js";

export type CodeFlowResultStore = CodeFlowResultAuthority & {
  /** Commit under the reservation and invoke the guard at the durable write boundary. */
  commit(request: {
    readonly binding: CodeFlowChildBinding;
    readonly value: CodeFlowValue;
    readonly assertCurrent: () => Promise<void>;
  }): Promise<{ readonly receipt: string }>;
};

/** Runs one depth-one child to completion through its scoped model port and durable store. */
export function createInlineCodeFlowChildRunner(
  identity: string,
  store: CodeFlowResultStore,
): QualifiedCodeFlowChildRunner {
  return {
    identity,
    async run({ binding, assertCurrent, generate }) {
      if (binding.depth !== 1 || binding.runner !== identity || binding.resultAuthority !== store.identity) {
        throw new CodeFlowError({ surface: "flow", path: "fail_closed", reason: "authorization_lost" });
      }
      await assertCurrent();
      const value = await generate();
      await assertCurrent();
      const { receipt } = await store.commit({ binding, value, assertCurrent });
      await assertCurrent();
      return { runId: binding.runId, receipt };
    },
  };
}
