# Connect the existing runtime

Keep the current agent entry point, host, tool executor, and state storage.
Read the installed `littledb` skill's `references/connect-and-trace.md` and
`references/package-docs.md` for the matching client API. Use the TypeScript
client for a Node integration. For Python, verify that a client release
supports the needed methods before offering to add it. If the project's
existing telemetry pipeline can export OTLP, document that as a trace-only
option for the developer to evaluate.

For all four integration points and keyless examples, see
[Connect an agent you already have](https://little-stack.dev/docs/littledb/connect-existing-agent).

Add trace, resolve, and score calls where they belong in the app:

1. Capture turns and relevant spans at existing lifecycle hooks. Limit
   captured payloads and test the emitted shape with synthetic values.
2. Resolve the agent version before starting a turn if remote versioning is
   wanted. Preserve the original configuration as the fallback.
3. Send a score against the trace or span that produced it. Verify identity
   and correlation in local tests, using a fake transport for all SDK calls.

Let the developer handle any runtime credentials and destination. Leave
export and remote resolution disabled in local tests.

Run `littledb migrate check --only parity`. After explicit trust, use
`littledb migrate check --run-project --only typecheck,smoke` if the project
has those check entry points. See [checks.md](checks.md) for skipped checks.
The generic checker does not build this framework's agent. Ask the developer
for its own project check results when the LittleDB checks have no matching
entry point.
