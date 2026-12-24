# Bundled use-case templates

Put each standalone project in a kebab-case folder named for its job. Create
reads `template.json` from each folder. It copies the rest of the folder into a
new project, including the README, source, examples, and tests.

```text
<name>/
  template.json
  README.md
  package.json
  gitignore.template
  .env.example
  agents/<slug>/ or workflows/<slug>/
    evals/
    cases/
    guardrails/
  world/
  practice/
  tests/
```

## Manifest

- `name` matches the folder. `title` is its display name and `job` is one
  sentence about the work it does.
- `runs` is `managed`, `own-server`, or `workflow`.
- `shows` lists up to five LittleDB features. `subjects` lists the project's
  subjects, each with a `kind` of `harness` or `workflow` and a `slug`.
- `firstRun` lists the commands from the README in order. `verify` is a keyless
  command run in the project by `--verify`. It defaults to `npm test`.
- `nativeBuild` is optional and may name only `better-sqlite3`. Installing a
  template that declares it requires explicit native-build consent.
- `practiceCost` is `null` until a live proof records `{ usd, model, date }` with
  a date in `YYYY-MM-DD` form.
- `status` is `preview` until the live proof has passed, then `ready`. CI installs
  and verifies every template with npm and pnpm.

## Project rules

- Store every `@little-stack/*` dependency version in `package.json` as
  `__LITTLE_STACK_VERSION__`. Create substitutes its own version. Use standalone
  dependency specs throughout. Store `.gitignore` as `gitignore.template` so npm
  packs it.
- The first local run and tests use a mock model and need no keys, LittleDB
  account, or outside service. Put seed data and stand-ins under `world/`.
  Managed agents carry their world inside their own folder and keep state in the
  chat's files. Prefer Node 22 built-ins and pure JavaScript.
- State the one deliberate flaw in the README. Keep the flaw description,
  expected answers, and practice scenarios outside deployable agent source.
  Aim for about 20 learning cases and a held-out set.
- Practice traffic uses scripted turns and code-based feedback. Leave a
  “What you should see” stub until the review thread has recorded the live
  result and its costs.
