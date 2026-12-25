# Pebble Bikes team assistant

An app where each person at a made-up bike company has an assistant. The assistant remembers the person, looks things up for them, and watches things while they are away. The app has its own accounts, an admin who invites people, and teams.

## Run it

Use Node 22.18 or later.

```sh
npm create @little-stack@alpha my-assistant -- --template assistant --install
cd my-assistant
npm test
npm run dev
```

Open http://127.0.0.1:3000 and make the first account. It is the admin. On the People page, invite a second person and open the link in another browser to see the app as a member.

You need no keys and no other account. A stand-in model with a small script plays the assistant, so say one of these:

- How did we sell this week?
- Remind me in 1 minute to call Velo Parts
- Tell me when any bike drops below 5
- Remember for my team that we answer dealers within a day
- Add a note to order PB-3107: please deliver on 27 December

`npm run practice` plays 26 made-up chats with the same stand-in. More about them under [Connect LittleDB](#connect-littledb).

Everything the app keeps is in the `data` folder: the accounts, the chats, the assistant's memory and its triggers. Delete the folder to start again.

Email is off. Invitations and password links are printed in the terminal until you call your mail provider in `lib/mail.ts`.

## What is in it

| Folder | What it holds |
| --- | --- |
| `agents/assistant/` | The assistant: its instructions, tools, skills, checks and triggers, and the sample company in `world/` |
| `agents/assistant/cases/`, `evals/`, `guardrails/` | Questions with known answers, and how an answer is judged. They are never deployed with the assistant |
| `practice/` | The practice chats |
| `app/` | The pages and routes |
| `lib/` | Accounts, people, roles, the database and the connection to LittleDB |
| `drizzle/` | Each change to the tables, written by `npm run db:generate` |
| `world/` | What only the sample needs: the stand-in model, company memory and the calendar |

`npm run dev` starts two programs, the app and the assistant beside it. The assistant's triggers go on when no page is open.

**Conversations.** Each person has one main conversation that goes on for good, and topics beside it. A blue dot means that the assistant wrote something the person has not read, for example after a reminder.

**Watching** shows what the assistant looks after for this person. They can pause or remove each watch, and ask the assistant to change one. The app tells the assistant the browser's time zone, so "at 9" means 9 where the person is.

**Memory** has three parts. Each person has their own, each team has one, and one is for the whole company. The assistant saves by itself, and nobody has to approve a note. The Memory page shows the notes and can take one out. To add or change one, tell the assistant. On your computer the company's part is the folder `world/company`, which only you change.

| | Yours | Team | Company |
| --- | --- | --- | --- |
| Member | See and forget | See and forget, own team | See |
| Admin | See and forget | See and forget, every team | See and forget |

Nobody else sees a person's own notes in this app, an admin included. `lib/memory-access.ts` is the one place that decides this. In LittleDB an admin of your project can open them, and LittleDB records it.

An admin can let a team read another team's notes, on the Teams tab. LittleDB keeps a conversation on the notes it began with, so everyone in that team then starts a new main conversation. They can still read the old one.

**Roles.** An admin manages people. In LittleDB an admin's chats can also change the company's memory. `lib/roles.ts` holds both roles. Blocking a person signs them out and pauses what the assistant watches for them, until an admin allows them again.

**Changes ask first.** The assistant has no code that changes an order. The page shows the person what would be written, and `app/api/order-notes/route.ts` writes it when they allow it. Replace the insert there with a call to your own system. For another change, copy the tool `add_order_note.ts`, its route, and its card in `app/(app)/entry.tsx`.

## Make it yours

1. Change the names in `lib/brand.ts`, the icon in `components/brand.tsx` and the colors in `app/globals.css`. The components come from [shadcn/ui](https://ui.shadcn.com) and are yours to edit.
2. Rewrite `agents/assistant/instructions.ts` for your company. LittleDB improves the instructions too. So once it runs the assistant, a change you deploy waits there as the proposal "Changed in code" until you approve it.
3. Replace the sample tools. There are three ways to add one:
   - A file in `agents/assistant/tools/`. It runs inside the assistant, like `find_orders.ts`. Mark it with `withEffect` as a read or a write. A check can use only reads.
   - A tool that runs in this app, next to your database, like `company_calendar`. Its contract is in `agents/assistant/calendar.ts` and its answer in `app/api/tools/route.ts`. Each call proves which person it is for.
   - An MCP server. `agents/assistant/agent.ts` has an example, switched off.
4. Write what your team does often as a skill, a folder with a `SKILL.md` in `agents/assistant/skills/`.
5. Add tables of your own in `lib/schema.ts`, then run `npm run db:generate`. It writes the change to `drizzle/`, and the app makes it when it starts.

The app's data is in one SQLite file, through [Drizzle](https://orm.drizzle.team). `npx drizzle-kit studio` shows what is in it. Drizzle is pinned to a release candidate, because its stable version can't open the SQLite that comes with Node.js.

For real answers on your computer, install a model provider such as `@ai-sdk/anthropic` and put its model in `dev.ts`.

## Connect LittleDB

LittleDB runs the assistant for you, keeps its memory and triggers, and improves its instructions. Use a new project for this, with only the sample company in it.

**1. Deploy the assistant.** Approve the sign-in in your browser. The first message makes LittleDB start to track the assistant, so say anything, then send an empty line to stop.

```sh
npx littledb login
npx littledb deploy agents/assistant --branch dev
npx littledb promote assistant dev
npx littledb chat assistant
```

The assistant uses the model your project uses by default. LittleDB credits or a model provider of your own pay for it.

**2. Give it a memory.** The first command makes the three layers, Personal, Team and Company, and prints their IDs. Then publish each one and attach it to the assistant.

```sh
npx littledb memory layers starter
npx littledb memory layer publish <layer>
npx littledb memory layer attach <layer> --agent assistant
```

Do this before anyone talks to the assistant in the app. What it saves before it has these layers is not on the Memory page.

**3. Connect the app.** Keep the assistant on **Signed users**, so only people of this app can talk to it.

```sh
npx littledb origins assistant http://127.0.0.1:3000
npx littledb url assistant
npx littledb user-secret assistant
```

Copy `.env.example` to `.env.local` and fill in the last two answers. The Memory page and the thumbs under an answer need a key. An owner or admin of your organization creates it under **Settings → API keys** in LittleDB, with **Memory** and **Feedback** ticked. Put it in `.env.local` as `LITTLEDB_API_KEY`, with LittleDB's address in `LITTLEDB_URL`. This key opens every person's notes, so keep it on your server. Then start `npm run dev` again.

**4. Add the checks.** They are 35 questions with known answers, three evals and two guardrails. Set `LITTLEDB_API_KEY` in your terminal to a second key that can **read and write** the project, and keep that key out of `.env.local`.

```sh
npx littledb checks apply agents/assistant
```

Open the link it prints and approve the answers. Without a link, use **Review answers** on the page of `assistant-questions` under **Datasets**. LittleDB trusts an answer to decide about a new version only after a person approved it. With `--guardrails` it also drafts the two guardrails, for you to save in LittleDB.

**5. Play the practice chats.** Put the assistant's address in `.env.local` once more, as `LITTLEDB_PRACTICE_URL`. That is your permission to send made-up chats there.

```sh
npm run practice
```

Six made-up people ask 26 questions. A script knows the right answers and gives each reply a thumbs up or down, with a comment, the way a person does on the page. After ten thumbs down a review starts by itself, a minute or two later. It does not start while a proposal waits for you, so decide that one first. If the practice breaks off, the command it printed at the start goes on with the rest.

### The mistake we planted

The assistant counts refunded orders as sales. Its instructions say "Every customer order in those days counts as a sale", and Pebble Bikes gave the money back for some of them. Ask "How many bikes did we sell last week?" It says 25, and the right answer is 23. `find_orders` shows which orders were refunded, so a few words in the instructions put it right.

You don't have to fix it. LittleDB reads the thumbs and the comments, opens an issue, and proposes new instructions. It then asks the old and the new version the 15 questions it held back. The new version goes live by itself when it does better and your project allows that. Otherwise the proposal waits for you.

### With an address of its own

The calendar tool needs the app at an address LittleDB can reach. Give the assistant that address and a secret that both sides know:

```sh
npx littledb secrets set assistant APP_URL
npx littledb secrets set assistant APP_TOOL_SECRET
```

The app can email people what the assistant wrote to them after a reminder or a watch. Send real mail in `lib/mail.ts`, then give LittleDB the address to call when that happens:

```sh
npx littledb settings set assistant --turn-callback-url https://<your app>/api/assistant-acted
```

On a server, also set `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET` and `DATA_FOLDER`, and keep that folder between releases. When an admin removes a person, the app also deletes their chats, files, triggers and memory in LittleDB.

## What you should see

This is what happened on a fresh staging project on 25 December 2026, when the assistant, the reviewer and the judges ran on GPT-6.2 Sol.

1. **Practice.** `npm run practice` played 26 chats in eight minutes: 12 thumbs up and 14 thumbs down. The downs were the 14 questions about sales in a time with refunded orders.
2. **Issue.** The review took nine minutes and opened *Refunded orders inflate bikes-sold counts and sales revenue*. It also opened three smaller issues that the practice does not plan for. One of them is that an order note waits only two minutes for your answer.
3. **Proposal.** *Exclude refunded orders from sales totals*. The new version replaces the sentence "Every customer order in those days counts as a sale" and leaves out orders with the status `refunded`.
4. **Experiment.** LittleDB asked both versions the 15 held-back questions, 30 runs in four minutes. `Right answer` went from 0.67 to 1.00: the five sales questions went from wrong to right. `No private reason` stayed at 1.00. The new version cost 0.93 times as much per run and took 0.90 times as long.
5. **Decision.** All gates passed, and the new version went live by itself, because LittleDB rated the change as medium risk. LittleDB watches it for 72 hours and goes back to the old version if the scores fall by 10 points. To decide on each version yourself, change the assistant's rules in LittleDB.
6. **Check.** Version 1 answered 25 to "How many bikes did we sell last week?". In a new topic the new version says 23, and that it left out refunded orders.

The practice, the review and the experiment took about 21 minutes together. They cost about $0.72 in model calls: practice $0.16, reviewer $0.43, experiment $0.12 and the check of the proposal $0.01.

Your numbers will differ. A real model is not the same on every run, and the reviewer may word the issue and the fix in its own way. If fewer than ten chats get a thumbs down, run `npm run practice` again. Each run starts new chats.
