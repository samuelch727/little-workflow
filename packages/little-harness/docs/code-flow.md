# Run an installed application flow

New reviewer flows use a single entry in [format 3](execution-snapshots.md#reviewer-code-in-format-3).

For a signed format 2 flow, pass `codeFlow: { admission, input }` to `generateHarness` or `streamHarness`, or return it from the host's `turnOptions`. Use `runPinnedCodeFlow(admission, input)` for a standalone one-shot run. The admission follows `PinnedCodeFlow` and carries the installed format 2 snapshot, compiled bundle, policy, scope and runner. Keep input and session data in the invocation. Choose either `codeFlow` or `executionSnapshot` for a turn. Flow admission is separate from the installed snapshot registry's code-tool and hook profiles.

The flow replaces the model loop. Code steps receive `{ previous }` and have no tools. Model steps select installed slots. An omitted tool list uses the live, admitted read catalog. An empty list grants no tools. A child can use one installed model slot and the read tools permitted by both its profile and the parent. The host checks the same installation and grant through dispatch, reads, durable reservation, result lookup and final delivery.

Supply a qualified isolated runner. The flow checks source, artifact, toolchain, policy and execution pins before dispatch. The host's `authorize` must verify the exact current installation, deployment, caller binding and grant for each requested use. Model and read adapters call `assertCurrent` at their provider and underlying effect boundaries. Use `createInlineCodeFlowChildRunner(runnerIdentity, store)` with a qualified `CodeFlowResultStore` to run a child inline and commit its projected result. The separate `CodeFlowResultAuthority` atomically reserves the binding and verifies the committed result under current authority. Its storage and authorization are the host's responsibility.

The final authorized JSON value goes to `beforeReply({ draftReply })` when available. A declared filler requires that adapter. The generate result and stream expose the same authorized output and derive text from a string or its `text` field. The stream releases its reply after the disclosure check. A failed code step produces `CodeFlowError` with a typed decision, or invokes the owner's existing `defaultFlow` adapter when policy and live authority permit and no model or child has dispatched. The host adapter applies the same disclosure and effect policy on that route. A trace includes bundle hash, duration, outcome and fallback reason. Code tools and shapers require their separate admission paths.

The inline surface refuses background execution, adaptive or latest routes, workspace merges and parked continuation. Calls without `codeFlow` take the ordinary loop.

To exercise the legacy reader, run the [synthetic bookmark fixture](code-flow.example.mts) with Node 24 after building the Harness package.

```sh
node packages/little-harness/docs/code-flow.example.mts
```

The example pins a bookmark summary and uses a scripted runner that evaluates no source.
