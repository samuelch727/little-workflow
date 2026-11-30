import {
  DefaultIntrinsics,
  newQuickJSWASMModuleFromVariant,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
} from "quickjs-emscripten-core";
import { posix } from "node:path";
import { createInterface } from "node:readline";
import {
  MAX_CODE_TOOL_CALLS,
  MAX_CODE_VALUE_BYTES,
  validCodeToolName,
  type CodeWorkerMessage,
  type CodeWorkerRequest,
  type CodeWorkerToolReply,
} from "./code-runner-protocol.js";

const guestPrelude = String.raw`
(() => {
  const { freeze, getPrototypeOf, getOwnPropertyNames, getOwnPropertySymbols,
    getOwnPropertyDescriptor, hasOwn } = Object;
  const { stringify, parse } = JSON;
  const { isFinite } = Number;
  const { isArray } = Array;
  const arrayPrototype = Array.prototype;
  const objectPrototype = Object.prototype;
  const sort = Function.prototype.call.bind(Array.prototype.sort);
  const includes = Function.prototype.call.bind(String.prototype.includes);
  const slice = Function.prototype.call.bind(String.prototype.slice);
  const asString = String;
  const weakAdd = Function.prototype.call.bind(WeakSet.prototype.add);
  const weakHas = Function.prototype.call.bind(WeakSet.prototype.has);
  const weakDelete = Function.prototype.call.bind(WeakSet.prototype.delete);
  const MakeWeakSet = WeakSet;
  const tooLarge = {};
  const invalid = {};

  function encode(value, maxChars) {
    let text = "";
    const active = new MakeWeakSet();
    function emit(chunk) {
      if (chunk.length > maxChars - text.length) throw tooLarge;
      text += chunk;
    }
    function scalar(item) {
      if (typeof item === "string" && item.length > maxChars - text.length) throw tooLarge;
      emit(stringify(item));
    }
    function visit(item, depth) {
      if (item === null || typeof item === "string" || typeof item === "boolean" ||
          (typeof item === "number" && isFinite(item))) {
        scalar(item);
        return;
      }
      if (typeof item !== "object" || depth >= 64 || weakHas(active, item)) throw invalid;
      const array = isArray(item);
      const proto = getPrototypeOf(item);
      if (array ? proto !== arrayPrototype : proto !== null && proto !== objectPrototype) throw invalid;
      if (getOwnPropertySymbols(item).length !== 0) throw invalid;
      if (array && item.length > maxChars - text.length) throw tooLarge;
      const keys = getOwnPropertyNames(item);
      const size = array ? item.length : keys.length;
      if (array) {
        if (keys.length !== size + 1 || keys[size] !== "length") throw invalid;
      } else {
        sort(keys);
      }
      weakAdd(active, item);
      emit(array ? "[" : "{");
      for (let i = 0; i < size; i++) {
        const key = keys[i];
        if (array && key !== asString(i)) throw invalid;
        const property = getOwnPropertyDescriptor(item, key);
        if (!property?.enumerable || !hasOwn(property, "value")) throw invalid;
        if (i > 0) emit(",");
        if (!array) {
          scalar(key);
          emit(":");
        }
        visit(property.value, depth + 1);
      }
      emit(array ? "]" : "}");
      weakDelete(active, item);
    }
    try {
      visit(value, 0);
      return "J" + text;
    } catch (error) {
      if (error === invalid) return "I";
      if (error === tooLarge) return "L";
      throw error;
    }
  }

  return async (entry, inputJson, broker, outputBytes, toolBytes) => {
    const io = freeze({
      async callTool(name, args) {
        if (typeof name !== "string" || name.length === 0 || name.length > 256 || includes(name, "\0")) {
          return { status: "error", reason: "invalid_args" };
        }
        const encoded = encode(args, toolBytes);
        if (encoded[0] !== "J") return { status: "error", reason: "invalid_args" };
        return parse(await broker(name, slice(encoded, 1)));
      }
    });
    return encode(await entry(parse(inputJson), io), outputBytes);
  };
})()
`;

type WorkerFallback = Extract<CodeWorkerMessage, { type: "fallback" }>["reason"];

const stdin = createInterface({ input: process.stdin, terminal: false });
let onToolReply: ((reply: CodeWorkerToolReply) => void) | undefined;
let started = false;

stdin.on("line", (line) => {
  if (started) {
    if (onToolReply !== undefined) onToolReply(JSON.parse(line) as CodeWorkerToolReply);
    return;
  }
  started = true;
  void execute(JSON.parse(line) as CodeWorkerRequest).then(replyAndExit, () => {
    replyAndExit({ type: "fallback", reason: "runner_unavailable" });
  });
});
stdin.on("close", () => process.exit(0));

function send(message: CodeWorkerMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function replyAndExit(message: CodeWorkerMessage): void {
  onToolReply = undefined;
  process.stdout.write(`${JSON.stringify(message)}\n`, () => process.exit(0));
}

async function execute({ entry, modules, inputJson, limits }: CodeWorkerRequest): Promise<CodeWorkerMessage> {
  const engine = await newQuickJSWASMModuleFromVariant(import("@jitl/quickjs-wasmfile-release-sync"));
  const cpuStart = process.cpuUsage();
  const cpuExceeded = () => {
    const used = process.cpuUsage(cpuStart);
    return (used.user + used.system) / 1000 >= limits.cpuMs;
  };
  let failure: WorkerFallback = "execution_failed";
  using runtime = engine.newRuntime({
    memoryLimitBytes: limits.memoryBytes,
    maxStackSizeBytes: 512 * 1024,
    interruptHandler: () => cpuExceeded() || Date.now() >= limits.deadlineAtMs,
  });
  runtime.setModuleLoader(
    (name) => Object.hasOwn(modules, name) ? modules[name]! : { error: new Error("Module unavailable") },
    (base, specifier) => {
      if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
        return { error: new Error("Module is outside the bundle") };
      }
      const path = posix.join(posix.dirname(base), specifier);
      const module = path.endsWith(".js") ? `${path.slice(0, -3)}.ts` : path;
      return Object.hasOwn(modules, module) ? module : { error: new Error("Module unavailable") };
    },
  );

  const pending = new Map<number, QuickJSDeferredPromise>();
  try {
    failure = "resource_limit";
    using context = runtime.newContext({
      intrinsics: { ...DefaultIntrinsics, Proxy: false },
    });
    using invoke = takeValue(context, context.evalCode(guestPrelude, "harness-invoke", { type: "global" }));
    failure = "execution_failed";
    const moduleResult = context.evalCode(modules[entry.file]!, entry.file, { type: "module" });
    using module = takeValue(context, moduleResult);
    using exports = await awaitGuestValue(context, module, async () => new Promise<void>(() => {}));
    using fn = context.getProp(exports, entry.export);
    if (context.typeof(fn) !== "function") return { type: "fallback", reason: "invalid_input" };

    let calls = 0;
    let wake: (() => void) | undefined;
    const replies: CodeWorkerToolReply[] = [];
    onToolReply = (reply) => {
      replies.push(reply);
      wake?.();
    };
    using callTool = context.newFunction("callTool", (name, args) => {
      if (cpuExceeded() || Date.now() >= limits.deadlineAtMs || calls >= MAX_CODE_TOOL_CALLS) {
        return context.newString('{"status":"error","reason":"unavailable"}');
      }
      const toolName = context.getString(name);
      const argsJson = context.getString(args);
      if (!validCodeToolName(toolName) || Buffer.byteLength(argsJson) > MAX_CODE_VALUE_BYTES) {
        return context.newString('{"status":"error","reason":"invalid_args"}');
      }
      const deferred = context.newPromise();
      pending.set(++calls, deferred);
      send({ type: "tool", id: calls, name: toolName, argsJson });
      return deferred.handle;
    });
    try {
      using input = context.newString(inputJson);
      using outputBytes = context.newNumber(limits.outputBytes);
      using toolBytes = context.newNumber(MAX_CODE_VALUE_BYTES);
      using invocation = takeValue(context, context.callFunction(invoke, context.undefined, fn, input, callTool, outputBytes, toolBytes));
      using outcome = await awaitGuestValue(context, invocation, async () => {
        if (replies.length === 0) await new Promise<void>((resolve) => { wake = resolve; });
        wake = undefined;
        for (const { id, json } of replies.splice(0)) {
          const deferred = pending.get(id);
          if (deferred === undefined) continue;
          pending.delete(id);
          using value = context.newString(json);
          deferred.resolve(value);
        }
      });
      const encoded = context.getString(outcome);
      if (cpuExceeded()) return { type: "fallback", reason: "cpu_limit" };
      if (encoded[0] === "J") return { type: "result", json: encoded.slice(1) };
      return { type: "fallback", reason: encoded === "L" ? "result_too_large" : "invalid_output" };
    } finally {
      onToolReply = undefined;
      for (const deferred of pending.values()) deferred.dispose();
    }
  } catch (error) {
    return {
      type: "fallback",
      reason: cpuExceeded() ? "cpu_limit" : error === guestResourceFailure ? "resource_limit" : failure,
    };
  }
}

const guestFailure = new Error();
const guestResourceFailure = new Error();

function throwGuestError(context: QuickJSContext, error: QuickJSHandle): never {
  // Guest exceptions can contain arbitrary data. Keep all details in the worker.
  // An allocation error and an indistinguishable guest exception share resource_limit.
  using owned = error;
  using message = context.getProp(owned, "message");
  if (context.typeof(message) === "string" && context.getString(message) === "out of memory") {
    throw guestResourceFailure;
  }
  throw guestFailure;
}

function takeValue(
  context: QuickJSContext,
  result: ReturnType<QuickJSContext["evalCode"]>,
): QuickJSHandle {
  if (result.error !== undefined) throwGuestError(context, result.error);
  return result.value;
}

async function awaitGuestValue(
  context: QuickJSContext,
  promise: QuickJSHandle,
  wait: () => Promise<void>,
): Promise<QuickJSHandle> {
  for (;;) {
    const state = context.getPromiseState(promise);
    if (state.type === "fulfilled") return state.notAPromise ? state.value.dup() : state.value;
    if (state.type === "rejected") throwGuestError(context, state.error);
    const jobs = context.runtime.executePendingJobs(1);
    if (jobs.error !== undefined) throwGuestError(context, jobs.error);
    if (jobs.value === 0) await wait();
  }
}
