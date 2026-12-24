# Pebble Bikes team assistant

An app where each person at a made-up bike company has an assistant. The assistant remembers the person, looks things up for them, and watches things while they are away. The app has its own accounts, an admin who invites people, and teams.

This template is a preview. The connection to LittleDB has not had its live test.

## Run it

Use Node 22.18 or later.

```sh
npm create @little-stack@alpha my-assistant -- --template assistant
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

Everything the app keeps is in the `data` folder: the accounts, the chats, the assistant's memory and its triggers. Delete the folder to start again.

Email is off. Invitations and password links are printed in the terminal until you call your mail provider in `lib/mail.ts`.

## What is in it

| Folder | What it holds |
| --- | --- |
| `agents/assistant/` | The assistant: its instructions, tools, skills, checks and triggers, and the sample company in `world/` |
| `app/` | The pages and routes |
| `lib/` | Accounts, people, roles, the database and the connection to LittleDB |
| `drizzle/` | Each change to the tables, written by `npm run db:generate` |
| `world/` | What only the sample needs: the stand-in model, company memory and the calendar |

`npm run dev` starts two programs, the app and the assistant beside it. The assistant's triggers go on when no page is open.

**Conversations.** Each person has one main conversation that goes on for good, and topics beside it. A blue dot means that the assistant wrote something the person has not read, for example after a reminder.

**Watching** shows what the assistant looks after for this person. They can pause or remove each watch, and ask the assistant to change one.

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
2. Rewrite `agents/assistant/instructions.ts` for your company.
3. Replace the sample tools. There are three ways to add one:
   - A file in `agents/assistant/tools/`. It runs inside the assistant, like `find_orders.ts`. Mark it with `withEffect` as a read or a write. A check can use only reads.
   - A tool that runs in this app, next to your database, like `company_calendar`. Its contract is in `agents/assistant/calendar.ts` and its answer in `app/api/tools/route.ts`. Each call proves which person it is for.
   - An MCP server. `agents/assistant/agent.ts` has an example, switched off.
4. Write what your team does often as a skill, a folder with a `SKILL.md` in `agents/assistant/skills/`.
5. Add tables of your own in `lib/schema.ts`, then run `npm run db:generate`. It writes the change to `drizzle/`, and the app makes it when it starts.

The app's data is in one SQLite file, through [Drizzle](https://orm.drizzle.team). `npx drizzle-kit studio` shows what is in it. Drizzle is pinned to a release candidate, because its stable version can't open the SQLite that comes with Node.js.

For real answers on your computer, install a model provider such as `@ai-sdk/anthropic` and put its model in `dev.ts`.

## Connect LittleDB

LittleDB runs the assistant for you, keeps its memory and triggers, and improves its instructions. Use a new project for this.

```sh
npx littledb login
npx littledb deploy agents/assistant --branch dev
npx littledb promote assistant dev
npx littledb origins assistant http://127.0.0.1:3000
npx littledb url assistant
npx littledb user-secret assistant
```

Copy `.env.example` to `.env.local` and fill in the last two answers. Keep the assistant on **Signed users**, so only people of this app can talk to it.

Then make the three memory layers:

```sh
npx littledb memory layers starter
npx littledb memory layer set <the Team layer's id> --role staff=write
```

The second command lets every member's chat save to Team memory without waiting for approval. Publish the three layers in LittleDB and attach them to the assistant.

The Memory page and the thumbs under an answer need a key. Create one under **Settings → API keys** in LittleDB with **Memory** and **Feedback** ticked, and put it in `.env.local` as `LITTLEDB_API_KEY`, with LittleDB's address in `LITTLEDB_URL`. This key opens every person's notes, so keep it on your server.

The calendar tool needs the app at an address LittleDB can reach. Give the assistant that address and a secret that both sides know:

```sh
npx littledb secrets set assistant APP_URL
npx littledb secrets set assistant APP_TOOL_SECRET
```

On a server, also set `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET` and `DATA_FOLDER`, and keep that folder between releases. When an admin removes a person, the app also deletes their chats, files, triggers and memory in LittleDB.

## What you should see

This part is written after the first live run.
