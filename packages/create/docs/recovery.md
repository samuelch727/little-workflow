# Transaction recovery

Create records the files it writes in `.little/setup-transaction.json`. If a run
is interrupted, stop the installer and inspect the journal. Pass the original
target from its parent, or run with `--here` from inside the project.

```sh
npm create @little-stack@alpha my-app -- --rollback
npm create @little-stack@alpha -- --here --rollback
```

Uncommitted transactions restore unchanged files written by create. Committed
transactions finish cleanup and keep the generated project. Concurrent edits
are preserved and reported. Dependency artifacts such as `node_modules` and
lockfiles remain available for a retry.

```ts
import { recoverSetup } from "@little-stack/create";

const { status, retained } = await recoverSetup("./my-app");
```

| Status | Result |
| --- | --- |
| `nothing-to-recover` | The target has no journal. |
| `rolled-back` | Create restored the files it owned in an uncommitted transaction. |
| `completed-cleanup` | Create finished cleanup and kept the committed files. |
| `manual-recovery-required` | Inspect the journal and the paths in `retained` before continuing. The CLI exits with an error. |

Recovery can throw if the journal is invalid or if the installer is still
running. Recovery also reads journals written by earlier Little installers.
