# @little-stack/create

Create a Node.js or Next.js project with a Little Harness agent and an optional
durable Little Workflow example. Requires Node.js 22 or newer.

```sh
npm create @little-stack@alpha my-app -- --template node --yes --install --verify
pnpm create @little-stack@alpha my-app --template node --yes --install --verify
```

The command ends with the version it used. pnpm 11 and later leaves out releases that
are less than a day old, so `@alpha` can give you an earlier one there. For the newest,
run `pnpm view @little-stack/create@alpha version` and name that version in place of
`alpha`.

Use `--template next` for a Next.js App Router project with a local chat page.
Add `--workflow` to include a durable echo workflow. To install the Workflow
starter, also pass `--allow-native-build` to build its `better-sqlite3` dependency.
Dependency installs start with lifecycle scripts disabled.

`--plan` previews changes. Use `--yes --no-install` to generate files only, then run
your package manager's install. A new project defaults to the invoking package
manager (npm, pnpm, or Yarn Classic). `--package-manager` selects a different one
when it agrees with the project's existing package-manager configuration.

From an existing project, use `--template existing-node` or `--template existing-next`.
Existing Next apps need Next.js 15 or 16, an App Router directory, and a TypeScript
configuration with explicit `compilerOptions.moduleResolution: "bundler"`.

```sh
npm create @little-stack@alpha -- --here --template existing-next --plan
npm create @little-stack@alpha -- --here --template existing-next --yes --no-install
npm create @little-stack@alpha -- --help
```

The generated `LITTLE.md` explains local chat, keyless smoke tests, and your model
options. `--littledb` prepares an agent whose model is selected by a LittleDB
project when deployed. Local verification uses the included mock model.

## Use-case templates

List the use-case projects bundled in your version of Create. Use `--json` for
their manifests, including preview status.

```sh
npm create @little-stack@alpha -- --list-templates
npm create @little-stack@alpha -- --list-templates --json
npm create @little-stack@alpha my-project -- --template NAME --plan
```

Replace `NAME` with a name from the list and supply an empty target directory. Use
`--yes --no-install` to generate files only, or `--yes --install --verify` to
install and run the template's keyless check. A template that declares
`better-sqlite3` needs `--allow-native-build` for installation. Follow the
generated README for the first local run.

## Start from a LittleDB agent

```sh
npm create @little-stack@alpha my-app -- --agent support --littledb-url https://your-littledb.example --project my-project
cd my-app
npm run little:agent
```

Create reuses a matching LittleDB CLI sign-in or offers browser approval in an
interactive terminal. In a script, sign in first, then pass `--yes`. The
agent must still use the standard deployment created in the web app. Use
`littledb pull` to refresh a local checkout after deploying your own code.
All four templates support `--agent`. See `LITTLE.md` for the pull and deploy
commands for your project.

## Programmatic use

```ts
import { applySetupPlan, planSetup } from "@little-stack/create";

const plan = await planSetup("./my-app", { template: "node", workflow: true });
if (plan.conflicts.length === 0) await applySetupPlan(plan);
```

For CLI rollback and the `recoverSetup()` API, see [Transaction recovery](docs/recovery.md).
