# Move the loop and tools

Load the installed `little-harness` skill for folder structure and local
execution. Read the installed LittleDB skill's `references/managed-agents.md`
for the target service contract and the developer's preview handoff. Follow
this migration skill's execution and deployment boundaries when consulting
either guide.

Create the target agent as a separate folder or entry. Port the composed
system prompt, tool names and input schemas, and the caller's message and
session contract. Use `withEffect(tool, "write")` for every tool that can change
external state, including indirectly. Use `"read"` only for read-only tools.
Effects describe behavior. A write label alone leaves the tool executable,
so replace write handlers in the keyless test path.

Use a scripted model and fake order state for local smoke and parity.
Document any connector or state backend that will stay with the original
host. Keep the existing entry point available to its callers.

From the project root, run the static folder check for the new agent
directory and the parity check separately at the project root.

```sh
littledb migrate check agents/support --only folder,instructions,connectors
littledb migrate check --only parity
```

Only after the developer explicitly trusts the checkout and understands the
filesystem and network permissions, run
`littledb migrate check agents/support --run-project --only build`.
Record a skipped build when trust is pending. Then read [checks.md](checks.md).

Deploy only when the developer asks, and only to a preview branch they name.
Always pass `--branch`. Without it the deploy goes to the default branch,
which may be production.

```sh
littledb deploy agents/support --branch migrate-preview --dry-run
littledb deploy agents/support --branch migrate-preview -m "Migration preview"
littledb chat support --branch migrate-preview
```

Send one parity input through `chat` and record the answer in the report.
Production deploys, secrets and traffic changes stay with the developer.
