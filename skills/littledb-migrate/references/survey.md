# Survey the source agent

Read manifests, lockfiles, entry points, configuration schemas, tests, and
safe sample inputs within the project. Find the installed or pinned version
from package metadata. Inspect existing instructions and script definitions
as text. Record environment variable names only when needed. Leave secret
files and credential stores unopened.

For each caller, identify its input, output, streaming, and session contract.
List the model or selector, prompt composition, tools and argument schemas,
who can invoke each tool, and each tool's read or write effects. Note where
conversation history, application memory, and external state are stored.
Identify local test entry points and where provider or tool stubs are needed.
Record any behavior that depends on the host, SDK middleware, or a checkpoint.

List the business rules that the old agent follows, such as a refund policy,
and where each one is written. Ask the developer whether they are current
before you copy them to `policy.md` in the agent's folder, or to the agent's
business rules with `policy set --agent <agent> --instructions @<file>`.
LittleDB's reviews follow them. Never write a rule from a chat or a transcript.

Recommend **move** for a portable loop and tools, **connect** when the loop or
host must stay, or **wrap** when tools must stay near private data or services.
Flag any feature that would require redesign, especially approval, retries,
identity, checkpoint resume, or streamed output. If the current runtime is
required and the language client is unavailable, record that dependency before
proposing connect.

Put the inventory, proposed route, reason, and unresolved questions in
`littledb-migration/plan.md`. Ask the developer to confirm the route. Ask
separately about trust before any project execution. Read [parity.md](parity.md)
once they confirm the route.
