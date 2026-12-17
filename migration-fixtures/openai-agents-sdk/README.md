# OpenAI Agents SDK 0.23.1

The agent uses a scripted model and synthetic orders. `issue_refund` updates an
in-memory map. The script prints the five observed conversations and tool
calls as JSONL. The run needs no key or network and sends no telemetry.

Use Node 24 or later. Run these two commands from this directory only after
reviewing and explicitly trusting this checkout. The run executes local code
with your filesystem and network permissions.

```sh
npm install --ignore-scripts --no-audit --no-fund --no-package-lock
node support.ts --run-project
```
