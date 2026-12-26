# Capture an observed baseline

Use 5 to 20 representative inputs. Choose synthetic data or developer-supplied
transcripts that have been sanitized and are safe to keep in the project.
A trusted, keyless local baseline should use scripted models and fake writes.
If the source has no reviewed keyless execution path that explicitly opts in
with `--run-project`, ask the developer to provide the observations themselves.
Record missing cases as pending. Never invent an answer or execute a live tool
to produce one.

If `littledb-migration/parity.jsonl` already exists, ask the developer where
it came from before you rely on it. With trust, rerun the old agent's keyless
path and compare its answers with the file. Keep the file as the baseline when
they match or the developer confirms it, and add cases only to cover what it
misses. Write down whether its tool calls cover the full exchange or only the
final turn.

Write one JSON object per line in `littledb-migration/parity.jsonl`. Give each
case a stable nonempty `id`, an `input` string or object with a `messages` array,
and `expected.output` as the old assistant's answer. For multi-turn cases,
include conversation history through the last user message in `input.messages`,
and put the observed final answer in `expected.output`. Optional
`expected.toolCalls` records calls in order, each with `name` and `input`.
Say in a `note` or in the plan whether tool calls cover the full exchange or
just the final turn. Use the same scope on replay.

```jsonl
{"id":"order-status","input":"Where is order T-100?","expected":{"output":"Order T-100 has shipped.","toolCalls":[{"name":"lookup_order","input":{"orderId":"T-100"}}]}}
```

Run `littledb migrate check --only parity` from the project root. Inspect
the `parity` row. A missing file is skipped and fewer than five cases warns.
A pass validates the format and minimum count. Keep this baseline intact and
record candidate outcomes separately in the report. Continue to the chosen
route after the row passes.
