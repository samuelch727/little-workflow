# Document intake

Run the Pebble Bikes accounts desk on fictional text invoices. Little Workflow
extracts a record, checks it against suppliers and purchase orders, then writes
it to the ledger or sets it aside for review.

## Run locally

Use Node.js 22.18 or later. The project installer asks for permission to build
`better-sqlite3`, which Little Workflow uses for local runs.

```sh
npm create @little-stack@alpha my-intake -- --template document-intake --install --allow-native-build
cd my-intake
npm test
npm run intake -- world/inbox/inv-0007.txt
```

Leave `LITTLEDB_URL` unset for this first run. The stand-in model answers from
`world/mock-records.json` for the sample inbox. The result shows the record, its
status and any reasons. The sample ledger and review list are written to
`.data/ledger.json` and `.data/review.json` as needed. Run one local intake
command at a time. A second writer stops if the ledger is locked. If the process
was killed, remove `.data/.intake-lock` once you have confirmed that no writer
is running.

## Connect LittleDB

Use a fresh project and keep every run, case and practice session fictional.
Get the project slug, API URL and approved Agents gateway URL from LittleDB.

1. Sign in with the project's owner account using the terminal sign-in. Set
   `LITTLEDB_URL` and `LITTLEDB_PROJECT` in this shell to the selected origin
   and project slug.

   ```sh
   littledb login --url "$LITTLEDB_URL" --project "$LITTLEDB_PROJECT"
   ```

2. Copy `.env.example` to `.env.local` and set the API URL and the project's
   **ingest + read** key there. Add its HTTPS Agents gateway URL ending in
   `/v1/gateway`. Use `LITTLEDB_GATEWAY_KEY` if that service issues a separate
   project key. The extraction models use the project's LittleDB credits.
   Confirm the project has credit and a reviewer model available. Register the
   workflow with the ingest/read key before creating its dataset.

   ```sh
   npm run register
   ```

   Registration calls `managedWorkflow.prepare()` and publishes the bootstrap
   content and schema for `workflow:intake`. This step makes no model call.

3. Set `LITTLEDB_CHECKS_KEY` in your shell to a separate project key with
   **read + write**. Keep that key out of `.env.local`. Pass it only to the
   import command, after checking the saved sign-in selects the same origin
   and project.

   ```sh
   LITTLEDB_API_KEY="$LITTLEDB_CHECKS_KEY" littledb checks apply workflows/intake --project "$LITTLEDB_PROJECT"
   ```

   Review and approve the expected answers in the browser. Wait for that
   confirmation before starting practice. With no matching saved sign-in,
   apply leaves the answers unverified and prints the attestation command.

4. With the same saved **project owner** sign-in, set the workflow's quality
   gate to `correct`. This command sets the subject's policy override. Use it
   on the fresh starter workflow, before adding any other overrides.

   ```sh
   littledb api PATCH /v1/subjects/workflow:intake --project "$LITTLEDB_PROJECT" \
     --data '{"policy":{"gates":{"scores":["correct"]}}}'
   ```

   The route requires project write and admin permissions, and the server
   treats changes to the quality-score list as owner-only. The saved owner
   sign-in authorizes this subject-policy edit. Browser attestation is the
   separate confirmation in the previous step.

5. In a second terminal in the project, run `npm run worker` and leave it
   running through the experiment. LittleDB sends claims to your machine
   because the workflow and its tools run there. Each claim gets an isolated
   in-memory World seeded from `world/ledger.json`. Stop the worker with
   Ctrl-C after the experiment finishes.

6. Run `npm run practice` in the first terminal. The script plays the fictional
   invoices, sends thumbs on their run traces, and reports the `booked-right`
   outcome on each session. Each practice run has a fresh ledger. The app and
   worker use the ingest/read key from `.env.local`.

## The flaw we planted

The extraction prompt assumes month-first dates. Velo Parts and Canal Bearings
write day first, so the example Velo Parts invoice dated `03/04/2026` is booked
as 4 March when the supplier meant 3 April. The invoice letterhead carries the
supplier's country. The worker grades the full record and booking status with
code, including the date.

## What you should see

The review team will fill in this section after the staging proof records the
proposal, experiment, decision and resulting version.
