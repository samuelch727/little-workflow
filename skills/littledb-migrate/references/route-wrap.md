# Move the loop and keep the tools on their host

Read [route-move.md](route-move.md) for the Little Harness target and load
the installed `little-harness` skill for remote tools and MCP. Keep tools
and existing authorizers near their data. From the new loop, call the
existing service over HTTP or MCP through a small, typed boundary.

Preserve tool names, input validation, and result shapes wherever callers
depend on them. Enforce authorization on the tool server using verified
caller identity. Keep the set of exposed operations small. Record who owns
idempotency for writes, the expected behavior on timeout or retry, and how
the original connector stays available. Mark side-effecting Harness tools
with `withEffect(tool, "write")`.

Test with a local fake transport or in-memory MCP implementation. Check
that unauthorized calls are declined and a replay leaves a write applied
only once. Leave live requests and service credentials to the developer.

Use the move route's static folder and parity checks. Only after explicit
developer trust, run
`littledb migrate check agents/support --run-project --only build`.
Record a skipped build when trust is pending. Continue to [checks.md](checks.md).
Include the developer's remaining preview validation of the connector
contract in the report.
