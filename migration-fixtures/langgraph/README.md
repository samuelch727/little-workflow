# LangGraph 1.3.0

The graph uses a scripted model node and synthetic orders. `issue_refund`
updates an in-memory dictionary. The script prints the five observed
conversations and tool calls as JSONL. The run needs no key or network and
sends no telemetry.

Use Python 3.11 or later and uv. Run these two commands from this directory
only after reviewing and explicitly trusting this checkout. The run executes
local code with your filesystem and network permissions.

```sh
uv venv && uv pip install --no-build -r pyproject.toml
.venv/bin/python support.py --run-project
```
