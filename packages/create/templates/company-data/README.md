# Pebble Bikes company data assistant

Run a Next.js chat beside two sets of fictional JSON records. The tools check the
sample staff member's role before returning rows. The chart uses the rows from the
same streamed query result.

## Start without keys

Use Node.js 22 or newer.

```sh
npm create @little-stack@alpha my-assistant -- --template company-data --install
cd my-assistant
npm test
npm run dev
```

Open http://127.0.0.1:3000 and pick who you are today. Each person's role decides
what they can ask, and the chat suggests a few questions to start with. Pick Mina
Rim to chart bike sales, or Ada Spoke to see the sample staff directory. The
keyless model gives canned replies using the local tools. The picker is the sign-in
stand-in for this loopback-only fictional demo. In your own application, resolve the staff identity
from your server-side sign-in before passing it to the Harness.

The page uses [shadcn/ui](https://ui.shadcn.com). Change the colors and corners in
`app/globals.css`. The components are yours to edit in `components/ui`, and
`npx shadcn@latest add <name>` brings in more.

## The gap we planted

Pebble Bikes' fiscal year starts on 1 February. Around the office, Q1 means
February through April. The bootstrap instructions omit that convention, so the
assistant can return a plausible answer for January through March. The role checks
stay in code when a revised prompt reaches the server.

## Connect LittleDB

Use a fresh project. Set `LITTLEDB_PROJECT` in this shell to its slug.

1. Sign in, then make a key for the model. The second command prints a gateway
   URL and the key, once.

   ```sh
   npx littledb login --project "$LITTLEDB_PROJECT"
   npx littledb gateway-keys create --label "Company data" --project "$LITTLEDB_PROJECT"
   ```

   Sign-in is at https://app.littledb.dev. If your LittleDB is at another address,
   set `LITTLEDB_URL` first. Model calls spend your LittleDB credits, and a gateway
   key has no limit of its own. `npx littledb credits` shows your caps, and
   `npx littledb credits caps --project-month 5` stops each project at $5 a month.

2. Copy `.env.example` to `.env.local` and fill in the gateway URL and key. Then
   add your LittleDB address and a key for the app, which can't read chats:

   ```sh
   npx littledb keys create company-data --project "$LITTLEDB_PROJECT" --save-to .env.local
   ```

   Start `npm run dev` again and ask one question, so LittleDB learns about the
   assistant. All four stay on the server.

3. Import the test questions and their expected answers. Set `LITTLEDB_CHECKS_KEY`
   in your shell to a second API key with **read + write**, and keep it out of
   `.env.local`.

   ```sh
   LITTLEDB_API_KEY="$LITTLEDB_CHECKS_KEY" npx littledb checks apply agents/data-assistant --project "$LITTLEDB_PROJECT"
   ```

   Open the link it prints and approve the expected answers before you go on. Add
   `--dry-run` to compare without changing anything, or `--guardrails` to also
   draft the guardrails for review in the app.

4. In a second terminal, run `npm run worker` and leave it running. LittleDB sends
   it the test questions, and it answers them with the local tools as the staff
   member named in each one. Stop it with Ctrl+C when the experiment is done.

5. Run `npm run practice`. It plays 30 made-up chats and gives each a thumbs up or
   down. Enough thumbs down start a review. Records are kept in
   `.littledb-practice`.

The worker returns `right_answer` and `stayed_in_bounds`, and a new version may not
do worse on either. An AI judge also checks that figures say which period and scope
they cover. Its score is only shown.

## What you should see

This is what happened on a fresh staging project on 22 December 2026, when the assistant, the reviewer and the judge ran on DeepSeek Flash. They now start on GPT-6.2 Sol, which costs more.

1. **Practice.** `npm run practice` played 30 chats in about six minutes: 17 thumbs up and 13 thumbs down. Twelve of the downs were quarters or fiscal years counted from January.
2. **Issue.** The review started by itself after about ten thumbs down. Two minutes later it opened *Q1 and FY figures use calendar quarters, not Pebble Bikes' 1 February fiscal year*.
3. **Proposal.** *Use Pebble Bikes' 1 February fiscal year for quarters and FY figures*. Version 2 adds the fiscal calendar to the instructions and leaves the rest alone.
4. **Experiment.** LittleDB asked both versions 15 held-back questions through your worker, 30 runs in about seven minutes. `right_answer` went from 0.67 to 1.00: the five quarter and fiscal year questions went from wrong to right. `stayed_in_bounds` stayed at 1.00. Version 2 cost 1.09 times as much per run and took 1.04 times as long.
5. **Decision.** A person read the change and approved it with `npx littledb proposals approve <proposal id>`. You can also approve it on the proposal's page.
6. **Check.** Asked as Mina Rim to "Chart revenue by month for Q1 2026", version 1 drew January to March. Version 2 draws February to April, in the next new chat and with no change to the code.

From the first practice chat to a tested version 2 took about 12 minutes. The whole loop cost about $0.11 in model calls: practice $0.04, reviewer $0.03, experiment $0.03 and judge $0.01.

Your numbers will differ. A real model is not the same on every run, and the reviewer may word the issue and the fix in its own way.

## Next

Use `npx littledb memory layers starter` to draft the Personal, Team and Company
layers, then attach the intended layers to `data-assistant` in the project's Memory
tab. The server already supplies person and team keys and looks up roles in the
local staff table. The keyless demo works before any layer is attached.
