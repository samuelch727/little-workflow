# Pebble Bikes company data assistant

Run a Next.js chat beside two sets of fictional JSON records. The tools check the
sample staff member's role before returning rows. The chart uses the rows from the
same streamed query result.

## Start without keys

Use Node.js 22 or newer.

```sh
npm create @little-stack@alpha my-assistant -- --template company-data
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

## Connect a dedicated LittleDB test project

1. Copy `.env.example` to `.env.local`. Set `LITTLEDB_URL` and the test project's
   server `LITTLEDB_API_KEY` with `ingest` and `read` access. Ingest also permits feedback. For a
   credit-backed DeepSeek model, set `COMPANY_DATA_GATEWAY_URL` to the agents
   service's base ending in `/v1/gateway` and `COMPANY_DATA_GATEWAY_KEY` to the
   test project's agents key. Keep all of these on the server. Enable an available
   reviewer model connection for that project. Restart the Next.js server and
   ask one question to register `harness:data-assistant`.
2. Sign the CLI in to that test project. Apply the files using a separate project
   key with `read` and `write` in the shell. Confirm the imported expected answers
   in the browser. The server key in `.env.local` stays scoped to serving the demo.
3. Sign the terminal in as the project's owner (`littledb login`, approved by
   the owner), then set the subject's worker score as the gate. Only an owner can
   change which scores gate a subject: an admin sign-in or a management key gets
   `owner_required`. This sets the policy override on this new subject. The
   project policy supplies the other settings.

   ```sh
   npm exec -- littledb checks apply agents/data-assistant
   npm exec -- littledb api PATCH /v1/subjects/harness:data-assistant --data '{"policy":{"gates":{"scores":["right_answer"]}}}'
   ```

   `littledb checks apply agents/data-assistant --dry-run` validates the files
   and compares them with the test project using read-only requests. Add
   `--guardrails` to an apply to request compiled drafts for review
   and optional saving in the app.
4. Run `npm run worker` in a second terminal from this folder. It reads the same
   `.env.local` as Next.js and polls LittleDB outbound. Baseline and candidate runs
   use the local tools and the fictional staff context from each case. Keep it
   running while LittleDB tests the candidate. Stop it with Ctrl+C.
5. Run `npm run practice` against the authorized test project. It generates
   synthetic chats and feedback for the fixed scenarios. Negative feedback only
   triggers a review on eligible traces, with an available reviewer model and
   automatic work allowed by the project. The same command runs locally when
   the service URL is unset. Practice records are kept under `.littledb-practice`.

The worker returns `right_answer` and `stayed_in_bounds`. The watch-only judge checks
that figures say which period and scope they cover. The project's policy controls
when a person must approve an experiment-backed change.

## What you should see

The review thread will fill in this section from a live test-project run. An
approved prompt version reaches a new chat on the next resolve, subject to the
resolve cache. No deployment is needed.

## Next

Use `littledb memory layers starter` to draft the Personal, Team and Company
layers, then attach the intended layers to `data-assistant` in the project's Memory
tab. The server already supplies person and team keys and looks up roles in the
local staff table. The keyless demo works before any layer is attached.
