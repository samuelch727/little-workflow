import type { Json } from "../../harness-contract-v1/harness.js";
import type { CodeInvocationBroker, CodeInvocationOperation, CodeIO, CodeToolCallResult } from "../../reviewer-code-contract.js";
import type { AgentGenerateRequest, AgentModelInfo, AgentRunRequest, AgentRunResult } from "../../sub-agents/contract.js";

type Branch = { prefix: string; counter: number; phase?: string };
export type CodeBranchContext = {
  get(): Branch | undefined;
  run<T>(branch: Branch, work: () => Promise<T>): Promise<T>;
};

/** Self-contained so the worker can install it inside QuickJS before loading guest modules. */
export function createCodeInvocationIO(
  broker: CodeInvocationBroker,
  context?: CodeBranchContext,
  observeAwait?: (position: string) => void,
): CodeIO {
  const { freeze } = Object;
  const { isArray } = Array;
  const { isSafeInteger } = Number;
  const root: Branch = { prefix: "", counter: 0 };
  let active = root;
  const current = () => context?.get() ?? active;
  const base = (branch: Branch) => ({
    position: branch.prefix + "c" + branch.counter++,
    ...(branch.phase === undefined ? {} : { phase: branch.phase }),
  });
  type WithoutPosition<Operation> = Operation extends CodeInvocationOperation ? Omit<Operation, "position" | "phase"> : never;
  const send = (operation: WithoutPosition<CodeInvocationOperation>) => {
    const binding = base(current());
    const reply = broker({ ...operation, ...binding });
    if (!observeAwait || operation.kind === "callTool") return reply;
    const observed = new ObservedReply((resolve, reject) => { void reply.then(resolve, reject); });
    positions.set(observed, binding.position);
    return observed;
  };
  // A subclass makes native await use then, so merely creating a reply cannot pause the wall.
  const positions = new WeakMap<Promise<Json>, string>();
  const NativePromise = Promise;
  class ObservedReply extends NativePromise<Json> {
    static get [Symbol.species]() { return NativePromise; }
    override then<T = Json, E = never>(
      onfulfilled?: ((value: Json) => T | PromiseLike<T>) | null,
      onrejected?: ((reason: unknown) => E | PromiseLike<E>) | null,
    ): Promise<T | E> {
      const position = positions.get(this);
      if (position !== undefined) observeAwait?.(position);
      return super.then(onfulfilled, onrejected);
    }
  }
  const agents = freeze({
    run<T = string>(request: AgentRunRequest) {
      return send({ kind: "run", request: request as unknown as Json }) as Promise<AgentRunResult<T>>;
    },
    generate<T = string>(request: AgentGenerateRequest) {
      return send({ kind: "generate", request: request as unknown as Json }) as Promise<AgentRunResult<T>>;
    },
    budget() {
      return send({ kind: "budget" }) as Promise<{ usdLeft: number | null }>;
    },
    models() {
      return send({ kind: "models" }) as unknown as Promise<readonly AgentModelInfo[]>;
    },
    phase(name: string) {
      if (typeof name !== "string") throw new Error("Invalid code phase.");
      current().phase = name;
    },
    async parallel<I, R>(
      items: readonly I[], each: (item: I, index: number) => Promise<R>, options?: { concurrency?: number },
    ): Promise<R[]> {
      if (!isArray(items) || typeof each !== "function" ||
          (options?.concurrency !== undefined && (!isSafeInteger(options.concurrency) || options.concurrency <= 0)))
        throw new Error("Invalid code parallel group.");
      const branch = current();
      const group = base(branch);
      const inputs = [...items];
      await broker({ kind: "parallel", cardinality: inputs.length, ...group });
      const results: R[] = [];
      // Serial scheduling keeps the local isolate's pending guest jobs in one branch.
      for (let index = 0; index < inputs.length; index++) {
        const child = {
          prefix: group.position + "/i" + index + "/",
          counter: 0,
          ...(group.phase === undefined ? {} : { phase: group.phase }),
        };
        if (context) {
          results[index] = await context.run(child, () => each(inputs[index]!, index));
        } else {
          active = child;
          try {
            results[index] = await each(inputs[index]!, index);
          } finally {
            active = branch;
          }
        }
      }
      return results;
    },
  });
  return freeze({
    agents,
    callTool(name: string, args: Json) {
      return send({ kind: "callTool", name, args }) as Promise<CodeToolCallResult>;
    },
  });
}
