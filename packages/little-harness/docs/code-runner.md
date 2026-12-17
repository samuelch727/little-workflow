# Local CodeRunner

Import `CodeRunner`, `CodeRunLimits`, `createSubprocessCodeRunner` and `createInProcessCodeRunnerForTests` from `@little-stack/harness/sandbox`. After verifying the artifact and its pins, a host calls `runner.run(bundle, entry, input, io, limits)` for a legacy entry or a hook. For a format 3 tool or flow it calls `runner.runFormat3(bundle, entry, input, broker, limits, timing, inputs)`. The runner consumes compiled ESM keyed by version-relative `.ts` paths. Relative imports resolve within the supplied modules. A relative `.js` specifier maps to its `.ts` key. The subpath also exports `CodeBundle`, `CodeEntryPoint`, `CodeIO`, `CodeModuleExport`, `CodeRunnerResult`, `CodeRunFailure` and `CodeToolCallResult`.

The local adapter starts a fresh Node worker with an empty environment for each call. The worker interprets ESM in QuickJS compiled to Wasm. The guest receives JSON and an invocation-local `io.callTool(name, args)`. A format 3 tool or flow also receives `io.agents`. Its operations cross the same JSON-only boundary and the trusted host handles admission, metering and disclosure. It has no Node APIs, shell, OS files, sockets, credentials or connector objects. The worker requires the compiled package and its QuickJS Wasm asset on disk. Keep the package external when bundling a Node host.

Before evaluating any format 3 module, including imports, the runner installs
the trusted `CodeInvocationInputs`. Guest `Date.now()`, `new Date()` and
`Date()` all read `clockMs`. Explicit constructor arguments keep their native
meaning. `Math.random()` consumes a repeatable stream initialized by the
128-bit `branchSeed`. The same bindings apply inside the entry and across awaits.
Use the clock for timestamps. A loop waiting for elapsed guest time will run
until the CPU or wall cap because the clock is frozen. The local isolate provides
no timer API.
Host deadlines and cancellation use live clocks. The legacy `run` entry keeps
its existing clock and randomness. The in-process fixture resolver receives
format 3 inputs as its third argument and uses the normal Node globals.

| Limit | What the local adapter enforces |
| --- | --- |
| `cpuMs` | Worker CPU measurement after engine initialization, checked at interpreter checkpoints, before broker dispatch and before accepting success. CPU can overrun between checks. |
| `memoryBytes` | The QuickJS runtime allocator ceiling, up to 64 MiB. It excludes Node RSS, Wasm backing capacity, IPC and other host allocations. |
| `outputBytes` | UTF-8 bytes of the canonical JSON result, up to 1 MiB. The parent checks the result before returning it. |
| `deadlineAtMs` | The initial guest wall cutoff. The format 3 timing control pauses the wall while the isolate is idle waiting on admitted agent calls. Setup, ordinary tool waits and guest work count against it. The owner deadline and cancellation remain in force. |

Set each limit to a positive safe integer. Unsupported local heap or result ceilings return `runner_unavailable`. The adapter also caps modules at 32 files, 256 KiB per artifact and 512 KiB total, inbound JSON and each broker payload at 256 KiB, JSON depth at 64 and direct guest tool calls at 32 per run. Child-agent tools use the admitted child grant and the turn’s tool budget. A hard whole-process CPU or RSS requirement needs a separately qualified adapter. An ambiguous engine resource failure returns `resource_limit`.

A past deadline before spawn returns `deadline_exceeded` with `cancellation: "confirmed"`. A deadline with a running worker returns `"unconfirmed"` until exit has been observed. This cancellation field describes local guest execution. The host still owns authorization at the effect and disclosure boundaries, cancellation of broker work, and receipts for operations that may already have taken effect. A deadline does not establish that remote work or billing has ended. Drop late broker results and apply current policy before choosing a fallback route.

## Run a local arithmetic fixture

Save as `code-runner.mjs` in a Node project with the built Harness package and run `node code-runner.mjs`. The bundle identity in this example is for the synthetic fixture. In an installed agent, pass the verified bundle hash for the pinned execution format.

```js
import { createHash } from "node:crypto";
import { createSubprocessCodeRunner } from "@little-stack/harness/sandbox";

const moduleText = "export const double = ({ n }) => ({ doubled: n * 2 });";
const bundle = {
  hash: "sha256:" + createHash("sha256").update(moduleText).digest("hex"),
  modules: { "double.ts": moduleText },
};

const result = await createSubprocessCodeRunner().run(
  bundle,
  { file: "double.ts", export: "double" },
  { n: 21 },
  { callTool: async () => ({ status: "error", reason: "denied" }) },
  {
    cpuMs: 100,
    memoryBytes: 8 * 1024 * 1024,
    outputBytes: 1024,
    deadlineAtMs: Date.now() + 2000,
  },
);

console.log(JSON.stringify(result));
// {"status":"ok","value":{"doubled":42}}
```

`createInProcessCodeRunnerForTests((hash, entry) => fixture)` resolves trusted, registered functions. It is not a security boundary. It validates JSON and closes the fixture's broker when the invocation settles or expires. It cannot interrupt synchronous work or enforce CPU and memory limits.

## Shell and virtual storage budgets

Set `runtime.executionLimits` in the Harness config to pass limits such as `maxOutputSize`, `maxStringLength`, `maxLiveBytes` and `maxExecutionTimeMs` to both built-in just-bash adapters. These are interpreter budgets. They do not set Node process memory or CPU limits. Omitted values keep just-bash defaults.

`virtualHost({ maxTotalBytes: 8 * 1024 * 1024 })` caps retained file-content bytes on each default session filesystem. That filesystem backs shell writes, the file API and co-located host data and metadata. The ceiling includes existing retained contents on that filesystem. File metadata, temporary allocations, `/tmp` scratch and a separate `dataFs` have their own storage. Supply the quota in the filesystem when using custom `fs`. For `localHost` and other disk-backed hosts, use a quota on the backing storage.
