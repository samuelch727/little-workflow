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
Set `LITTLEDB_PROJECT` in this shell to the project's slug.

1. Sign in.

   ```sh
   npx littledb login --project "$LITTLEDB_PROJECT"
   ```

   This signs in at https://app.littledb.dev. If your LittleDB is at another
   address, set `LITTLEDB_URL` first.

2. Make a key for the models. It prints a gateway URL and the key, once.

   ```sh
   npx littledb gateway-keys create --label "Document intake" --project "$LITTLEDB_PROJECT"
   ```

   Model calls spend your LittleDB credits, and a gateway key has no limit of
   its own. `npx littledb credits` shows your caps, and
   `npx littledb credits caps --project-month 5` stops each project at $5 a month.

3. Copy `.env.example` to `.env.local` and fill in the gateway URL and key. Then
   add your LittleDB address and a key for the app, which can't read chats, and
   register the workflow. This makes no model call.

   ```sh
   npx littledb keys create document-intake --project "$LITTLEDB_PROJECT" --save-to .env.local
   npm run register
   ```

4. Import the test invoices and their expected answers. Set
   `LITTLEDB_CHECKS_KEY` in your shell to a second API key with **read + write**,
   and keep it out of `.env.local`.

   ```sh
   LITTLEDB_API_KEY="$LITTLEDB_CHECKS_KEY" npx littledb checks apply workflows/intake --project "$LITTLEDB_PROJECT"
   ```

   Open the link it prints and approve the expected answers before you go on.

5. In a second terminal in the project, run `npm run worker` and leave it
   running through the experiment. LittleDB sends claims to your machine
   because the workflow and its tools run there. Each claim gets an isolated
   in-memory World seeded from `world/ledger.json`. Stop the worker with
   Ctrl-C after the experiment finishes.

6. Run `npm run practice` in the first terminal. The script plays the fictional
   invoices, sends thumbs on their run traces, and reports the `booked-right`
   outcome on each session. Each practice run has a fresh ledger. The app and
   worker use the app's key from `.env.local`.

## The flaw we planted

The extraction prompt assumes month-first dates. Velo Parts and Canal Bearings
write day first, so the example Velo Parts invoice dated `03/04/2026` is booked
as 4 March when the supplier meant 3 April. The invoice letterhead carries the
supplier's country. The worker grades the full record and booking status with
code, including the date.

## What you should see

This is what happened on a fresh staging project on 22 December 2026, with GPT-6.2 Sol reading the invoices and DeepSeek Flash as the reviewer.

1. **Practice.** `npm run practice` played 40 invoices in about eight minutes: 28 thumbs up and 12 thumbs down. Every thumbs down was a day-first date booked with its day and month swapped.
2. **Issue.** The review started by itself after the tenth thumbs down. It opened *Invoice dates stored day-month swapped for NL/FR suppliers*, and noted that the US suppliers really do write the month first.
3. **Proposal.** *Read day-first dates for NL/FR/US-as-written suppliers, not always month first*. Version 2 changes one sentence of the extraction prompt, so the supplier's `Country:` line decides how to read the date.
4. **Experiment.** LittleDB ran both versions on 15 held-back invoices through your worker, 30 runs in five minutes. `correct` went from 0.67 to 1.00, and no other field got worse. Version 2 cost 1.03 times as much per run and took 1.10 times as long.
5. **Decision.** A person read the change and approved it with `npx littledb proposals approve <proposal id>`. You can also approve it on the proposal's page.
6. **Check.** `npm run intake -- world/inbox/inv-0007.txt` booked `2026-03-04` before and `2026-04-03` after, with no change to the code. If you booked this invoice before, delete `.data/ledger.json` first, or it goes to review as a duplicate.

From the first practice invoice to a tested version 2 took about 13 minutes. The whole loop cost about $0.18 in model calls: practice $0.09, experiment $0.07 and reviewer $0.02.

Your numbers will differ. A real model is not the same on every run, and the reviewer may word the issue and the fix in its own way.
