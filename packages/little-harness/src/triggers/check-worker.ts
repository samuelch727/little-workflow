import { parentPort, workerData } from "node:worker_threads";
import { DefaultIntrinsics, newQuickJSWASMModuleFromVariant, type QuickJSContext, type QuickJSHandle } from "quickjs-emscripten-core";
import type { TriggerProgram } from "./source.js";

export type CheckWorkerInput = {
  program: Pick<TriggerProgram, "entry" | "modules" | "imports">;
  context: string;
  deadline: number;
};
export type CheckWorkerMessage =
  | { type: "call"; id: number; name: string; input: string }
  | { type: "log"; values: string }
  | { type: "result"; value: string }
  | { type: "failed"; reason: "threw" | "invalid_result" | "deadline" | "platform_limit" };

// Evaluated inside QuickJS. The two callbacks accept only strings and return only strings.
const prelude = `(() => {
  const { encode, decode } = { encode: JSON.stringify, decode: JSON.parse };
  const { freeze, defineProperty } = Object;
  const NativeError = Error;
  const invalid = {};
  function json(value) {
    return encode(value, (_, item) => {
      if (typeof item === "undefined" || typeof item === "function" || typeof item === "symbol" ||
          (typeof item === "number" && !Number.isFinite(item))) throw invalid;
      return item;
    });
  }
  return async (fn, context, call, log) => {
    const tools = new Proxy(Object.create(null), { get: (_, name) => {
      if (typeof name !== "string") return undefined;
      return async (input = {}) => {
        let wire;
        try { wire = json(input); }
        catch { wire = ""; }
        const response = decode(await call(name, wire));
        if (response.ok) return response.value;
        const error = new NativeError(response.message);
        defineProperty(error, "name", { value: "TriggerToolError" });
        error.reason = response.reason;
        error.tool = name;
        throw error;
      };
    } });
    const result = await fn(freeze({ ...decode(context), tools, log: (...values) => log(json(values)) }));
    try { return "J" + json(result); }
    catch { return "I"; }
  };
})()`;

const port = parentPort!;

async function run({ program, context: input, deadline }: CheckWorkerInput): Promise<CheckWorkerMessage> {
  const engine = await newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-wasmfile-release-sync"));
  using runtime = engine.newRuntime({ interruptHandler: () => Date.now() >= deadline });
  runtime.setModuleLoader(
    name => Object.hasOwn(program.modules, name) ? program.modules[name]! : { error: new Error("Module not in check snapshot.") },
    (base, name) => {
      const imports = program.imports[base];
      if (imports && Object.hasOwn(imports, name) && Object.hasOwn(program.modules, imports[name]!)) return imports[name]!;
      return { error: new Error("Import not in check snapshot.") };
    },
  );
  using context = runtime.newContext({ intrinsics: { ...DefaultIntrinsics, Proxy: true } });
  using invoke = take(context, context.evalCode(prelude, "trigger-check", { type: "global" }));
  using module = take(context, context.evalCode(program.modules[program.entry]!, program.entry, { type: "module" }));
  using exports = await resolveGuest(context, module, () => new Promise<void>(() => {}));
  using fn = context.getProp(exports, "default");
  if (context.typeof(fn) !== "function") return { type: "failed", reason: "invalid_result" };
  let sequence = 0;
  const pending = new Map<number, ReturnType<QuickJSContext["newPromise"]>>();
  const replies: { id: number; value: string }[] = [];
  let wake: (() => void) | undefined;
  const reply = (message: typeof replies[number]) => {
    replies.push(message);
    wake?.();
  };
  port.on("message", reply);
  try {
    using payload = context.newString(input);
    using call = context.newFunction("call", (name, args) => {
      const id = ++sequence;
      const deferred = context.newPromise();
      pending.set(id, deferred);
      port.postMessage({ type: "call", id, name: context.getString(name), input: context.getString(args) } satisfies CheckWorkerMessage);
      return deferred.handle;
    });
    using log = context.newFunction("log", values => {
      port.postMessage({ type: "log", values: context.getString(values) } satisfies CheckWorkerMessage);
    });
    using result = take(context, context.callFunction(invoke, context.undefined, fn, payload, call, log));
    using settled = await resolveGuest(context, result, async () => {
      if (replies.length === 0) await new Promise<void>(resolve => { wake = resolve; });
      wake = undefined;
      for (const { id, value } of replies.splice(0)) {
        const handle = pending.get(id);
        if (handle === undefined) continue;
        pending.delete(id);
        using output = context.newString(value);
        handle.resolve(output);
      }
    });
    const value = context.getString(settled);
    if (pending.size || !value.startsWith("J")) return { type: "failed", reason: "invalid_result" };
    return { type: "result", value: value.slice(1) };
  } finally {
    port.off("message", reply);
    for (const handle of pending.values()) handle.dispose();
  }
}

const platformLimit = new Error();
function throwGuest(context: QuickJSContext, error: QuickJSHandle): never {
  using owned = error;
  using message = context.getProp(owned, "message");
  if (context.typeof(message) === "string" && context.getString(message) === "out of memory") throw platformLimit;
  throw new Error("Check threw.");
}

function take(context: QuickJSContext, result: ReturnType<QuickJSContext["evalCode"]>): QuickJSHandle {
  if (result.error !== undefined) throwGuest(context, result.error);
  return result.value;
}

async function resolveGuest(context: QuickJSContext, handle: QuickJSHandle, wait: () => Promise<void>): Promise<QuickJSHandle> {
  for (;;) {
    const state = context.getPromiseState(handle);
    if (state.type === "fulfilled") return state.notAPromise ? state.value.dup() : state.value;
    if (state.type === "rejected") throwGuest(context, state.error);
    const jobs = context.runtime.executePendingJobs(1);
    if (jobs.error !== undefined) throwGuest(context, jobs.error);
    if (jobs.value === 0) await wait();
  }
}

const input = workerData as CheckWorkerInput;
void run(input).then(
  value => port.postMessage(value),
  (error: unknown) => port.postMessage({
    type: "failed", reason: Date.now() >= input.deadline ? "deadline" : error === platformLimit ? "platform_limit" : "threw",
  } satisfies CheckWorkerMessage),
);
