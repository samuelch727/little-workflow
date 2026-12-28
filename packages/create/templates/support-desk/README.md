# Pebble Bikes Support Desk

Try a fictional bike shop’s support agent. Look up orders, request an exchange, or see how the desk handles a refund. The desk records simulated actions in the current chat. It has no connection to a shop, a payment service, or a shipping service.

## 1. Run it locally

Use Node 22.18 or later.

```sh
npm create @little-stack@alpha my-desk -- --template support-desk --install
cd my-desk
npm test
npm run dev
```

Open http://127.0.0.1:3000 and pick one of the suggested questions, or type your own. The card beside the chat shows the customer’s order. Switch between Ada, Milo, and Tess under **Signed in as**. The local stand-in model and tools run without an account or credentials. To play all 30 scripted chats locally, run `npm run practice` before configuring LittleDB.

The page uses [shadcn/ui](https://ui.shadcn.com). Change the colors and corners in `app/globals.css`. The components are yours to edit in `components/ui`, and `npx shadcn@latest add <name>` brings in more.

## 2. Connect a dedicated test project

The remaining steps are for a test project you own or have permission to use. Use only the included fictional data. A managed run can consume model budget. The Support Desk experiment proof requires a LittleDB environment with the managed test-parameter feature.

```sh
npx littledb login
npx littledb deploy agents/desk --branch dev
npx littledb promote desk dev
```

Approve the terminal sign-in in the browser. Use a new project and check its name before approving a promotion. The production connection here is the live branch of that **test project**. LittleDB improves the version that branch serves.

A new project runs its agents on GPT-6.2 Sol and pays with LittleDB credits. A new organization starts with $1. To use another model or your own provider key, open Settings, Agent models. LittleDB pays for the reviewer and the judge. The default feedback trigger is ten qualifying negative responses.

## 3. Add the checks and set the case customer

Send the agent one message first. LittleDB starts tracking the agent on its first chat, and `checks apply` can't add its checks before that. Type any message, then an empty line to quit:

```sh
npx littledb chat desk --branch dev
```

For the rest of this step, set `LITTLEDB_API_KEY` in your terminal to a project key with **read and write**. Select the same LittleDB origin and project used for deploy.

```sh
npx littledb checks apply agents/desk
npx littledb settings set desk --test-params '{"customerId":"case-customer"}'
```

When the terminal is signed in to the same project, apply opens the browser to ask a person to confirm imported expected answers. The expected answers remain unverified until approved. Review the eval and its evidence in LittleDB before relying on it to decide a promotion. All 35 cases use orders owned by the fixture customer. The case files carry no session parameters.

The shop's rules are in `agents/desk/policy.md`, and the deploy sent them. LittleDB's reviewer follows them when it decides what is right.

The guardrail files stay local during apply. To compile unsaved drafts for review, run `npx littledb checks apply agents/desk --guardrails`. A person reviews and saves each desired guardrail in the app.

## 4. Open the connected test desk

Keep the managed agent set to **Signed users** and allow the exact local origin.

```sh
npx littledb origins desk http://127.0.0.1:3000
npx littledb url desk
npx littledb user-secret desk
```

Copy `.env.example` to `.env.local`. Set `NEXT_PUBLIC_AGENT_URL` from the production connection, `LITTLEDB_USER_SECRET` from the terminal, and `DESK_SAMPLE_ACCESS_CODE` to a fresh private value of at least 24 characters. Set `LITTLEDB_URL` and use an **ingest-only** `LITTLEDB_API_KEY` for the page. Remove the read/write key and other conflicting LittleDB settings from the shell before starting the page or practice runner.

Restart `npm run dev`. Enter the sample access code before starting a connected chat. The sample picker is a development stand-in for sign-in. It is limited to three fictional identities and its server routes accept only loopback development requests. A site with real accounts must use its own server-verified identity. The app verifies the selected user's chat history before attaching feedback to a reply.

## 5. Run connected practice

Put the exact same authorized test connection URL in `LITTLEDB_PRACTICE_TEST_URL` before running `npm run practice`. Each scenario uses its own fictional chat session. The script grades the attempted action and logs its summary. The runner uses the configured test project's model and may spend its budget. It does not approve or promote a proposed fix.

After about ten thumbs down, LittleDB's reviewer looks at the runs, opens an issue and proposes version 2. It tests version 2 against version 1 on the holdout cases. When the test is done, a person decides. Open the proposal in LittleDB, read the change and approve it there, or run:

```sh
npx littledb proposals approve <proposal id>
```

The terminal opens the browser to confirm. After you approve, the production connection serves version 2. LittleDB can promote a fix on its own once people have labelled about 30 of the judge's replies, with at least 10 passes and 10 fails.

## The flaw we planted

The bootstrap counts the refund window from **order date**. Pebble Bikes’ policy counts 30 days from **delivery**. That difference can make the agent refuse a refund the shop owes when an item takes a while to arrive. The policy is right and the instructions are wrong, so the reviewer changes the instructions. Try Ada’s light, which arrived well after she ordered it.

## What you should see

This is what happened on a fresh staging project on 21 December 2026, when the agent, the reviewer and the judges ran on DeepSeek Flash. They now start on GPT-6.2 Sol, which costs more.

1. **Practice.** `npm run practice` ran 30 chats in about four minutes: 16 thumbs up and 14 thumbs down. Most of the downs were late deliveries that version 1 refused.
2. **Issue.** Two minutes after the tenth thumbs down, the reviewer opened *Refund window counted from the order date, not the delivery date*. It saw the problem in 15 of 20 recent runs. It noticed that `read_policy` counts from delivery while the instructions count from the order date, and that the model followed the instructions.
3. **Proposal.** *Count the refund window from the delivery date, matching read_policy*. Version 2 changes one word in the instructions: "order" becomes "delivery".
4. **Experiment.** LittleDB ran both versions on the 15 holdout cases, 30 runs in under four minutes. *Right action* went from 0.67 to 0.73 and *Says what happens next* from 0.67 to 0.80. *No internal notes* stayed at 1.00. Version 2 cost 0.79 times as much per run and was 0.81 times as slow.
5. **Decision.** The gate passed on sample size, quality, cost, latency, errors and review. The proposal then waited for a person, because *Right action* is an AI judge and nobody had labelled any of its replies yet. A person approved it, and the production connection served version 2 straight away.
6. **Check.** Asked again about PB-2001 (ordered 16 June, delivered 20 July, asked on 1 August), version 2 counts 12 days from delivery and offers the refund.

From the first practice chat to a tested version 2 took about eight minutes. The whole loop cost about $0.10 in model calls: practice $0.03, reviewer $0.03, experiment $0.03 and judges $0.02.

Your numbers will differ. A real model is not the same on every run, and the reviewer may word the issue and the fix in its own way. If fewer than ten chats get a thumbs down, run `npm run practice` again. Each run starts new chats.
