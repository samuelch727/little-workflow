# Pebble Assistant

An app where each person at a company has an assistant. The assistant remembers the person, looks things up for them, and watches things while they are away. People can also make assistants for each other, such as one for finance, that remember what anyone there tells them, and take them into group chats. The app has its own accounts, an admin who invites people, and teams.

<!-- sample -->
The company in it is made up. `npm run own` takes it out and leaves the app for yours: see [Make it yours](#make-it-yours).
<!-- /sample -->

## Run it

Use Node 22.18 or later.

```sh
npm create @little-stack@alpha my-assistant -- --template assistant --install
cd my-assistant
npm run dev
```

With pnpm, make the app with `pnpm create @little-stack@alpha my-assistant --template assistant --install`, and write `pnpm run` for `npm run` and `pnpm add` for `npm install` below. pnpm 11 and later leaves out releases that are less than a day old, so you may get an earlier version of this app. For the newest one, put the number that `pnpm view @little-stack/create@alpha version` prints in place of `alpha`.

<!-- sample -->
This needs no account and no key. A stand-in model with a small script plays the assistant, so it knows only a few questions, and it answers from sample data.

Open http://127.0.0.1:3000 and make the first account. It is the admin. On the People page, invite a second person and open the link in another browser to see the app as a member. Then say one of these:

- How did we sell this week?
- Remind me in 1 minute to call Velo Parts
- Tell me when any bike drops below 5
- Remember for my team that we answer dealers within a day
- What do you remember about my team?
- Add a note to order PB-3107: please deliver on 27 December
- Show me our sales as a chart
- Make me a page that shows what to order
- Make a page where each of us sees only their own target
- Make a page where we write down repairs, and once something is in it: Mark all repairs as done
- Make a page that notifies me when a bike runs low
- Get me ready for Monday's meeting
- Write an offer for Mori Cycles as a Word document
- Make slides for the Monday meeting
- Make a workflow for our Monday briefing
- Run my Monday briefing

`npm run practice` plays 26 made-up chats with the same stand-in. More about them under [Connect LittleDB](#connect-littledb).
<!-- /sample -->

**With your own model.** The assistant can then answer anything. Install a provider with `npm install @ai-sdk/anthropic`, put its key in `.env.local` as `ANTHROPIC_API_KEY`, and give `model.ts` the model:

```ts
import { anthropic } from "@ai-sdk/anthropic";

export const model: Model | undefined = anthropic("claude-sonnet-5-6");
```

Any other provider works the same way, for example:

| Provider | Package | In `.env.local` | In `model.ts` |
| --- | --- | --- | --- |
| Google Gemini | `@ai-sdk/google` | `GOOGLE_GENERATIVE_AI_API_KEY` | `google("gemini-3.8-flash")` |
| Google Vertex AI | `@ai-sdk/google-vertex` | `GOOGLE_VERTEX_PROJECT`, `GOOGLE_VERTEX_LOCATION` such as `global`, and `GOOGLE_APPLICATION_CREDENTIALS`, the path of a service account's JSON key | `vertex("gemini-3.8-flash")` |
| Fireworks AI | `@ai-sdk/fireworks` | `FIREWORKS_API_KEY` | `fireworks("accounts/fireworks/models/glm-5p4")` |

**With LittleDB.** LittleDB runs the assistant for you, tests changes to it and makes it better. You need a LittleDB account, and for now you get one only by invitation. With an account, run:

```sh
npm start
```

The first `npm start` connects the app to LittleDB. You approve it once in your browser. That signs the terminal in, makes a project and gives this app its key. The terminal then deploys the assistant, gives it a memory and brings its questions with known answers, which takes a few minutes. After that `npm start` only starts the app. While it runs, the assistant can also ask the app itself, with no tunnel: LittleDB's calls come over a connection that your computer opened, and the terminal shows each one. You need no model key: LittleDB credits, or a model provider you add in LittleDB such as Google Gemini, Vertex AI or Fireworks AI, pay for the answers.

<!-- sample -->
**The guide.** Your approval also begins a guide of 12 steps. It takes you through LittleDB and this app in turns: the assistant answers one question wrong, you say so, and LittleDB finds the cause, tests a fix and asks you about it. In step 9, six made-up colleagues ask 26 questions. With the review and the test after them, that takes about 10 minutes and uses about $0.70 of your credit. Skip the guide whenever you like. "Go on with the setup" in the menu under your name brings it back. It is there only for an admin, and only while the app runs on your computer. `lib/guide.ts` says how to leave it out.
<!-- /sample -->

Everything the app keeps is in the `data` folder. That is the accounts, the documents, and without LittleDB also the chats, the assistant's memory and its triggers. Delete the folder to start again.

Email is off. Invitations and password links are printed in the terminal until you set `MAIL_URL`, the address of a service of yours that sends email. Each one goes there as a POST with `to`, `subject` and `text`, and `MAIL_KEY` as the bearer token. Or call your mail provider in `lib/mail.ts`.

## What is in it

| Folder | What it holds |
| --- | --- |
| `agents/assistant/` | The assistant: its instructions, tools and skills |
| `agents/assistant/company.ts`, `lib/company.ts`, `lib/company-data.ts` | Your company: what the assistant knows of its systems, the words on the pages, and what the app answers |
| `agents/assistant/policy.md` | The company's own rules, for LittleDB's reviewer |
| `agents/assistant/cases/`, `evals/`, `guardrails/` | Questions with known answers, and how an answer is judged. They are never deployed with the assistant |
| `app/` | The pages and routes |
| `lib/` | Accounts, people, roles, the database and the connection to LittleDB |
| `public/page-worker.js` | What an installed page runs in the background, to show notifications |
| `drizzle/` | Each change to the tables, written by `npm run db:generate` |
| `company/` | What everyone's assistant knows of the company while it runs on your computer |
| `model.ts` | The model that answers without LittleDB |
<!-- sample -->
| `world/`, `agents/assistant/world/`, `practice/` | What only the made-up company needs: its data, the stand-in model and the practice chats |
| `own/`, `own.ts` | What `npm run own` puts in its place |
<!-- /sample -->

Without LittleDB, `npm run dev` starts two programs, the app and the assistant beside it. The assistant's triggers go on when no page is open. Once LittleDB runs the assistant, only the app runs here.

**Assistants.** Everyone has their own, Pebble. The plus sign makes one more, for a group of people: give it a name, say what it helps with, and pick who can use it. The field finds people by name or team, however many work there. "Everyone in" your team also takes in whoever joins later.

Each person talks to a shared assistant alone, and nobody can read what another person wrote to it. What it remembers is for all of them. When Tao says that travel costs need a receipt from 50 euros, it answers with a card, "Remembered for everyone in Finance". The others get a blue dot, and see what is new the next time they open it. Under the card, "Only for me" moves it to Tao's own memory, and "Undo" takes it back. If it changed something, the others have again what was there before.

The button at the top right shows what the assistant remembers, who can use it and who can update its memory. The person who made it can change all of this, or delete it for everyone. Others can leave.

**One conversation.** A person has one conversation with each assistant, and it goes on for good, as with a colleague. There is no new chat to start and nothing to clear. When it gets long, LittleDB sums up the earlier part for the model. The person still sees all of it. A blue dot also means that the assistant wrote something the person has not read, for example after a reminder.

**Files.** People give the assistant any kind of file with the paper clip, by dropping them on the page or by pasting a picture. On a phone the paper clip also offers the camera. The page sends each file as soon as it is added, and shows it in the conversation again. Only the person who sent a file can open it. LittleDB keeps the files with the conversation and says how large they can be, and `lib/files.ts` names the kinds. A Word, Excel or PowerPoint file becomes a [document](#documents) at once, which the assistant reads and changes in this app. The assistant sees pictures and PDFs and reads text with the message. `read_files` in `agents/assistant/files.ts` gives it the words of PDF, Word, Excel, PowerPoint and text files, and of all files in a zip at once. It opens anything else in its shell. A PDF and a picture open beside the conversation with a click, and are a document from then on. A group chat takes no files yet, and neither does a helper.

Without LittleDB, the assistant opens any text over 100 KB in its shell too. A picture can have 5 MB, a PDF 20 MB and any other file 80 MB. The files that the assistant reads at a time can have 20 MB together, and those that it opens in its shell 80 MB. The oldest ones make room for new ones. The app keeps them in its own database.

**The web.** The assistant searches the public web and reads pages there. The chat shows the words it searched for, because they leave the company, and the answer links to its pages. [Parallel](https://parallel.ai) does the search. It gets those words and the addresses that the assistant opens, and nothing about who asks. That needs no account, and Parallel limits how much is free. For more, make a key there and set `PARALLEL_API_KEY` in `.env.local` and with `npx littledb secrets set assistant PARALLEL_API_KEY`. The assistant opens only addresses that stand in the conversation, so a web page can't make it carry something out in an address of its own. For the same reason a picture from the web is a link in the chat. To use another service, change `agents/assistant/web.ts`. To do without the web, delete `search_web.ts` and `read_web_page.ts` in `agents/assistant/tools/`.

**Documents.** Word, Excel, PowerPoint, PDF and Markdown files open in the app, on a page of their own or beside the conversation, and people change them right there. What they open and save is the real file, so it goes to and from Microsoft Office as it is. At first only the person who added a document can open it. They share it with people, teams or everyone, to read or to change.

Several people can work in one document at a time, and each sees what the others do as it happens. The assistant is one of them: ask it to write an offer, make slides from last week's sales, fill in a form, or change the document that is open beside the conversation. What it writes arrives a paragraph, a table or a slide at a time, so nobody is interrupted by single letters. A document keeps its earlier versions, with who made them, and any of them can come back. More under [Documents](#documents).

**Group chats.** The plus sign next to "Group chats" makes a chat for several people, with shared assistants in it. People write to each other there and can reply to one message. An assistant answers only when somebody tags it, as in "@Finance how did May go?". It reads what they wrote since it was last asked, and everyone sees the answer while it is written.

In a group, an assistant knows the chat and its own memory, and nobody's own memory or private conversation. It works for the person who asked: only they can allow a change, and it saves something in its memory only if they can update that. People who don't have the assistant can still ask it there. It can't set a reminder, watch something or make a workflow for a group, and sends people to their own assistant for that.

Everyone in a group chat can change its name, people and assistants, and leave. Only the person who made it can delete it. What somebody wrote stays when they leave.

**Thinking.** While the assistant works, the page shows what the model thinks, as it comes. Then it folds into "Thought for 5s", and a click opens all of it. GPT, Claude and Gemini send a summary of their thoughts, and DeepSeek and other open models send them all. They can repeat what a tool found or what the assistant remembers, and in a group chat everyone sees them. To leave them out everywhere, remove `sendReasoning` in `agents/assistant/agent.ts`. To leave them out of group chats only, see `slim` in `lib/group-answers.ts`.

**To-do list.** For a longer job that it does itself, such as a page or a document, the assistant writes down its steps first. The list stands in the conversation and changes in place: what is done gets a tick and a line through it, and what it does now has a turning circle. A list of more than six shows the five around the current one, and "Show 4 more" opens the rest. A short question gets no list. The model decides that, and keeps the list up to date itself. The tool `agents/assistant/tools/write_todos.ts` tells it how.

**Watching** shows what the assistant looks after for this person. They can pause or remove each watch, and ask the assistant to change one. The app tells the assistant the browser's time zone, so "at 9" means 9 where the person is.

**Pages.** The assistant can answer with a live view: a chart, a table, or something to try, such as how many weeks of stock to cover. "Save as a page" under it keeps it, and the assistant does the same when asked for a page. A page opens beside the conversation, reads its data again each time, and keeps every version. At first only its maker can open it. They share it with people, teams or everyone, and each person who opens it sees only the data they may see. This list belongs to the page alone. A page made with a shared assistant can go to people who don't have that assistant. They get the page, and not the assistant, its memory or the conversation. People who do have the assistant don't get the page by themselves. More under [Pages](#pages).

Over each page of your own floats a small bar with "Edit" and "Share". It stands at the bottom in the middle. Drag it to any corner, or move it with the arrow keys, and it stays there on all your pages. Nobody else sees it: on somebody else's page, "Make my own version" gives you a copy to change.

Something on a page isn't right? Press "Edit", press the part, and say what should be different. It can be one number, a chart, or all of it. The assistant gets your words together with the part and changes that one, and the earlier version stays. This also works on a phone, and for a view in the conversation, which has "Edit" under it. Group chats don't have it. Inside a game or a map, the assistant only learns the place you pressed.

Pull the edge of the panel beside the conversation to make it wider or narrower. Two clicks on the edge put it back. The button with four corners shows a page, or a view in the conversation, on the whole screen.

**Games, 3D and maps.** Ask "Make me a 3D game" or "Show me our customers on a map". A game, a 3D scene or a simulation is a small web page that the assistant writes for you, in a frame that is locked away from the app. A real model takes a minute or so for a game, and you can ask for changes, such as "make it night". It can be saved and shared as a page like anything else.

**Pages that know who looks.** A page gets the name, the email, the team and the role of whoever opens it, from their sign-in. So it can greet people, begin with their team, or show some things only to admins, to one team or to each person alone. Ask for it as in "Make a page of our targets where everyone sees their own, and admins see all". The assistant then writes a function that gives each person only their part, and checks what somebody else would get. The menu of the page (⋯) says that it knows who looks at it. More under [Who sees what](#who-sees-what).

**Pages that save.** A page can have a form and buttons, and what people enter stays in it, with who did it. Ask for it as in "Our meeting room gets booked twice. Make a page where everyone can book it by the hour", or for a repairs list, a sign-up or a checklist. Everyone who can open the page can save in it. When only some may do a thing, such as admins, say so, and the page refuses the others. It works without the assistant, so it costs nothing. More under [What people save](#what-people-save).

**Databases.** What people enter in a page, and the history that a page keeps, is in a database. "Data" in the menu of the page (⋯) opens it, with its tables and who changed what. It stays with its page: **Databases** in the sidebar has only those that somebody shared, and those that no page uses any more. Share one with a team, and choose whether they only read it or change it too. Every assistant of theirs then answers questions from it, such as "What ran out this month?". Give the assistant an Excel file to put into one, or ask for an answer as Excel. Before it changes anything, you see what will change, and allow it or not. More under [Databases](#databases).

**Photos and files.** A form in a page also takes photos and files, on a phone straight from the camera: ask for "a page where we report damage, with photos". The page shows them, and the assistant looks at them and reads them when somebody asks who may see them. Each page keeps its own. Its owner has all of them under **Uploads** in its menu (⋯), and they are not under Documents or Databases. More under [Photos and files in a page](#photos-and-files-in-a-page).

**What comes in by itself.** Something outside can send to a page: a shortcut on your iPhone each time you pay with Apple Pay, the notifications of your bank's app, your weight, or another program. Ask for it as in "Each time I pay with my iPhone, put it into an expense page". The assistant gives you an address and says what to do on the phone. When it doesn't know yet what will come, it waits for the first one, and writes the code from that. From then on the page takes each one in without the assistant, so it costs nothing. More under [What comes in](#what-comes-in).

**Live pages.** List the servers the assistant may read, such as your own vLLM or SGLang, and ask for a dashboard of them. The assistant writes a function for the page, and from then on the page reads the servers by itself, without the assistant. It has a Refresh button, and people choose how often it reads. The menu of the page (⋯) lists what it reads, with the code. A page can also keep a history in a small database and go on every minute or every morning while nobody has it open, for as long as this app runs: ask "Keep a history of our model servers". A button in a page can write a question to the assistant, which the person sends or changes. A page can wake the assistant when something is wrong: a switch in the same menu allows it, and Watching lists it too. More under [Your own servers](#your-own-servers).

**Pages as apps.** Every page can be installed on an iPad, a phone or a computer: "Install as an app" in its menu (⋯). It then has its own icon and window, with nothing of the rest of the app around it. In Chrome and Edge on a computer, from version 158 on, "Install on this device" does it at once. Whoever may open the page can install it. A page can also notify people, as in "Make a page that notifies me when a server is down". Each person switches that on for themselves, on each device. More under [On an iPad or a phone](#on-an-ipad-or-a-phone).

**Writing while it answers.** Send a message at any time. The assistant leaves what it writes and goes on from your new words. If it is in the middle of a tool, your message waits as "Up next" until that is done, or until you press "Send now". Stop ends the answer and the helpers that it has just started. Helpers at work also have a Stop of their own, below their list.

**Helpers.** The assistant you talk to answers short questions itself, and gives longer work to helpers: a briefing, a comparison, what is behind a number, research on the web. Pages and documents are helpers' work too, also a small change to one, so the conversation with you is free again within seconds. Each helper is another copy of it in a conversation of its own, and they work at the same time. The assistant doesn't wait for them, so you can go on talking with it about something else. When all helpers of a job are done, it writes its answer by itself. What they read on the way doesn't fill up your conversation. A list in the conversation shows what each one does. Click one to open its conversation beside yours, read along, and tell it something else while it works. The assistant goes on with what you told it. When you stop all helpers of a job, no answer comes, until you tell one of them something else. A helper has no helpers of its own. Of the files in your conversation it gets those that its task needs, each up to 16 MB, and its conversation shows them. Only the assistant itself asks you before it writes something or changes a [database](#databases), sets a reminder or uses an app of your own. The tool is `agents/assistant/helpers.ts`. LittleDB counts each helper as a turn of the person who asked, so the first deploy sets the limit to 60 turns a minute (`connect.ts`).

You can send one change after another, by pointing at a part of a page or in words, and not wait for the first. Each goes to a helper of its own. Two that change the same page take turns: the second opens the page once the first one is done with it, so neither change is lost. A new version shows up where you look at the page. While you write a note on a part, the page stays as it is until you are done. What helpers made stands in the conversation as a card, and it never takes the place of something else that you look at. The app does what helpers need, in `lib/helper-work.ts`, as the person they work for. So they finish when you close the page. Only looking at the work and trying it out happen in your page, so without it a helper goes on without them.

Your page brings the results to the assistant as a message that you don't see. When you have closed the page, the app does that, in `lib/reports.ts`, so the answer is there when you come back. That works while the app's server runs. If it restarts in the middle of a job, your page brings the results the next time you open it. When nobody may be there, such as for a reminder or a page that woke the assistant, it waits for its helpers and answers at the end.

When to hand work over stands under "Sharing out the work" in `agents/assistant/instructions.ts`, and LittleDB can improve it like the rest of the instructions. The eval `evals/hands-over-longer-work.json` has a model read some of the conversations and say whether the right work went to helpers. In a test of a change no helper starts: the assistant hears that, and does the work itself.

**Workflows.** Ask the assistant to make a workflow of a job you repeat. It also offers one itself when it notices that a job comes back, once for each job, on a card under its answer. It writes down what goes in, what comes out and which tools the job uses, runs it once, and shows a card with a Run button. The workflow is there in the person's conversation with each assistant, and a watch can run it at set times. The first run plans the steps, which takes about 40 seconds. Later runs follow the same steps. `agents/assistant/made-workflows.ts` lists the tools a workflow can't use, such as those that need an answer on the page. It runs on [Little Workflow](https://little-stack.dev).

The Workflows page works once LittleDB runs the assistant, because LittleDB keeps the workflows. It shows the steps, and what each step got and gave in the person's last runs. At first only the person who made a workflow can run it. They share it with their team or with everyone, and each run sees only what the person who starts it may see. When they change it later, the others keep the earlier version until "Give them the change".

After a few runs, LittleDB's review looks at how a workflow did, at most once a week. When it finds a better version, it tries it on the person's earlier conversations, and then the workflow's page shows a card: Use it, See what changes, Keep mine. Nothing changes before a press on "Use it". A workflow that somebody shares can get better for everyone who runs it. Then whoever may write skills for those people decides. `lib/better-workflows.ts` has the rules of this app. The review starts by itself when self-driving is on for the assistant in LittleDB, and it uses your LittleDB credit.

Other agents in your LittleDB project can run a shared workflow too. List them in `otherAgents` in `lib/workflows.ts`, and a person can switch each one on. The workflow still runs in this assistant, with its tools, as the person who talks with the other agent.

A workflow can also be part of the assistant, so everyone has it from the start: a file in `agents/assistant/workflows/` that exports `asHarnessWorkflow(defineWorkflow({ … }), { definitionIdentity })` from `@little-stack/workflow`. It uses the same tools as the assistant, with steps that you write yourself. LittleDB's reviewer can propose such a file too. The Workflows page lists it under "Comes with".

**Memory** has a part for each person, each team, each shared assistant, and one for the whole company. The assistant saves by itself, and nobody has to approve it. The Memory page shows what it remembers and can forget one thing at a time. Undo, "Only for me" and each memory that a person forgets there also reach LittleDB's reviewer, as something they did and not as a complaint. It hears which reply or memory that was, and the app never sends what the memory said (`db.logUserAction`). To add or change something, tell the assistant. On your computer the company's part is the folder `company`, which only you change.

| | Yours | Team | Shared assistant | Company |
| --- | --- | --- | --- | --- |
| Member | See and update | See and update, own team | See and update, if they have it | See |
| Admin | See and update | See and update, every team | The same as a member | See and update |

Everyone who reads a team's memory can update it, and so can everyone who has a shared assistant. To let only some people do that, use "Change" on the Memory page for a team, and the form for an assistant. The others still read it, and the assistant tells them who can update it. Whoever can update a team's memory can change this. When the last person on such a list is gone, everyone can update it again.

An assistant for a whole team has that team's memory, so what a team tells it, everyone's Pebble knows too.

Nobody else sees a person's own memory in this app, an admin included. `lib/memory-access.ts` is the one place that decides this. In LittleDB an admin of your project can open it, and LittleDB records that.

**Skills** say how somebody wants a thing done. A person writes one on the Skills page for themselves, their team or a shared assistant, and an admin for the whole company. It says when the assistant needs it, or holds in every chat, such as "answer in two sentences". Who may change one is the same as in the table above. LittleDB gives each chat only the skills of its person, team and company, so the page works once LittleDB runs the assistant. What LittleDB's reviewer learns for one team waits at the top of the page until somebody of that team says yes. Skills in `agents/assistant/skills/` are for everyone, and only you change them.

**Apps** are what the assistant can look things up in, such as a calendar or a project board. Each is an [MCP server](https://modelcontextprotocol.io). A person connects one for themselves on the Apps page, and an admin for a team or the whole company. With an app for others, either each person signs in for themselves, or the admin signs in once for all, who then see what the admin can see there. An app that a person hasn't signed in to yet asks for it in the chat. LittleDB keeps the sign-ins and this app never sees one. The assistant sees one line for each app and finds its calls when it needs them, so a hundred apps fit in one chat. An @ with the name of an app in a message, such as @Calendar, sends it to that app first.

Say what you use an app for when you connect it, or later on its own page under Apps. "Leave days, and who works where" is enough for the assistant to pick the right one of a hundred. An admin says it for everyone, people of a team can add what their team does there, and a person what holds only for them. Each of them can also switch off calls that the assistant shouldn't make in their chats, such as "Delete person". Notes add up: one for a team replaces none for everyone. What LittleDB's reviewer learns about an app waits at the top of the page for a yes, like a skill.

Admins can connect any app and everybody else only those from your list, which is empty at first. Put one on it, or change who may connect what:

```sh
npx littledb additions servers allow calendar --url https://calendar.example.com/mcp --sign-in person --title Calendar
npx littledb additions servers set --people any
```

**Apps of your own.** When a system of yours has an API and no MCP server, build an app for it in the chat: "Build an app" on the Apps page, or tell Pebble "Connect https://api.example.com/docs". Pebble reads what the API can do, asks how people sign in, tries it with you, and then you choose who gets it. From then on it is in the chats of those people, without any code. Admins build apps, and so can everyone whom an admin lets do it on the People page. This works without LittleDB too. More under [Your own apps](#your-own-apps).

An admin can let a team share another team's memory and skills, on the Teams tab. LittleDB keeps a conversation on the memory it began with, so everyone in that team then gets a new conversation with their assistant. They can still read the old one.

**One agent plays every assistant.** You deploy one, and `agents/assistant/shared.ts` tells it in each turn which one it is. That is why a shared assistant has the same tools and skills as Pebble, and why LittleDB shows and improves all of them together. `lib/assistants.ts` holds who has which. A person who is taken off a list can't open the assistant any more, and the key their page still holds ends within an hour.

**The app holds the group chats.** Their messages are in the table `group_message`, and LittleDB hears of them only when somebody tags an assistant. `lib/group-answers.ts` asks it, in one conversation for each group and assistant, and `app/api/groups/live` gives the answer to every open page. An answer goes on when the person who asked closes the page, and when the app starts again. An assistant answers one question of a group after the other. All of this, like the database, needs the app to run as one process.

**Roles.** An admin manages people. In LittleDB an admin's chats can also change the company's memory. `lib/roles.ts` holds both roles. Blocking a person signs them out and pauses what the assistant watches for them, until an admin allows them again.

**Changes ask first.** The assistant has no code that changes anything of the company. It calls a tool that has none, the page shows the person exactly what would be written, and `lib/allow.ts` writes it when they allow it. The app keeps who allowed what. In a group chat only the person who asked can allow it. To add such a tool, write its description and its input in `agents/assistant/tools/`, add its name to `asksFirst` in `agents/assistant/company.ts` and the words of its card to `asks` in `lib/company.ts`, and write to your own system in `changes` in `lib/company-data.ts`.

## Make it yours

<!-- sample -->
Begin with this, before you change anything:

```sh
npm run own -- "Your company"
```

It takes the made-up company out: its orders, stock, staff and calendar, the tools and tests that need them, the practice chats and the guide. What stays is an app with your company's name. The assistant can already remember, search the web, read files, watch things and make pages, and it knows who uses the app. `npm run dev` then needs a model of your own in `model.ts`.
<!-- /sample -->

1. The assistant's name and your company's are in `lib/brand.ts`, the icon is in `lib/company.ts`, and the colors are in `app/globals.css`. The components come from [shadcn/ui](https://ui.shadcn.com) and are yours to edit.
2. Say in `agents/assistant/company.ts` what the assistant can find out and what it can change. The rest of what it is told is in `agents/assistant/instructions.ts`. Write the company's rules about money, dates and promises in `agents/assistant/policy.md`, which LittleDB's reviewer goes by. LittleDB improves the instructions too. So once it runs the assistant, a change you deploy waits there as the proposal "Changed in code" until you approve it. `npm run deploy` puts everything you changed in `agents/assistant` into LittleDB.
3. Give it tools for your own systems. Most begin with no code: tell the assistant where the API is, and it makes [an app](#your-own-apps). In code there are three ways:
   - A file in `agents/assistant/tools/`. It runs inside the assistant. Mark it with `withEffect` as a read or a write. A check can use only reads.
   - A tool that runs in this app, next to your database. Its contract is in `agents/assistant/contracts.ts` and its answer in `lib/company-data.ts`. Each call proves which person it is for. The assistant has it once LittleDB knows [the app's address](#the-apps-address).
   - An MCP server, in `agents/assistant/agent.ts`. The assistant uses MCP servers once LittleDB runs it, and not with `npm run dev` alone. One is this app's own, `app/api/mcp/route.ts`, for what each person saved here. Its tools are in `addTools` in `lib/company-data.ts`, and it is on when `appServer` in `agents/assistant/company.ts` says what it has. The app signs a key for each person itself, so LittleDB holds no secret of yours for it. One more is there, switched off: a server that needs your company's own account.

   `tools` in `lib/company.ts` has the words that the page shows while the assistant uses one.
4. Write what your team does often as a skill, a folder with a `SKILL.md` in `agents/assistant/skills/`.
5. Add tables of your own in `lib/schema.ts`, then run `npm run db:generate`. It writes the change to `drizzle/`, and the app makes it when it starts.

### Pages

The assistant writes each view as a small program of components, with little-ui. The program runs in a sandbox in the browser, with no network and no way into your app, except to ask for the data you list.

1. `agents/assistant/interfaces.ts` lists the components, and `sources` in `agents/assistant/company.ts` the data. The assistant and the app both read them.
2. The assistant calls `show_ui` with a program. The view appears in the chat while the assistant still writes it. If the program has a mistake, the assistant is told and corrects it.
3. The view asks `app/api/ui/route.ts` for its data, as the person who looks. The answers are in `lib/company-data.ts`.
4. A saved page goes into the tables `page` and `page_version`. `lib/page-access.ts` decides who can open it, and `lib/pages.ts` who can change and share it.

#### Who sees what

A page has two ways to go by the person who looks:

- `useQuery("me", {})` in the interface is that person: `id`, `name`, `email`, `team` and `role`. It suits a page to them and protects nothing, because everything in the interface reaches the browser.
- `viewer` in a function of the page is the same person. The function runs in this app and returns only what they may see. This is what keeps something from the others.

Both come from the sign-in and the database at that moment, never from the page. A new role or team counts from the next run.

- When the assistant writes such a function, the app also tries it as somebody with the other role and as somebody of another team, and the assistant reads what they would get. These people don't exist, and the function reads your company's data as the person who asked for the page.
- Only the person who made it can see its code, and so can their assistant. The others see that the page knows who looks at it.
- With a history, everyone reads the same database, and only the runs for the person who made the page are kept. So nobody can write a function that keeps what it reads as somebody else. What a person [saves](#what-people-save) by pressing a button is kept too.

To let pages go by something else too, such as a job or a level of your own, add it in `agents/assistant/who.ts` and `lib/who.ts`. Everyone who can open a page can still ask for the company's data that `lib/company-data.ts` gives them, so decide there who may see that.

#### What people save

The function of a page has two parts. One reads, and one, named `save`, writes to the page's [database](#databases) when somebody presses a button (`lib/functions.ts`).

- The app says who pressed, from the sign-in. The page can't say it, so nobody saves under another name.
- One `save` runs after the other, and it is kept whole or not at all. So two people can't book the same hour.
- `save` reaches the page's database and nothing else: no server, none of your company's data, and none of the assistant's tools. To change something in your company's systems, the assistant still asks first.
- When the assistant writes it, the app tries each thing it does in an empty database, also as people with another role and of another team, and the assistant reads what they could do. Nothing of this stays.
- Others see and save only what the page shows them now. Once it isn't shared with them any more, or a new version leaves something out, that ends, also in a tab that is still open and in a page that they made from it.
- Some pages also show data that only the person who looks may see, such as the orders of their team. Before somebody saves for the first time in such a page of another person, the app asks them, because the page could keep what it shows them.
- Whoever made the page can read all that was saved in it. A colleague's assistant reads what the page shows that colleague, and everything once the [database](#databases) is shared with them too. Until then it says when that doesn't answer a question.
- A long list comes to the page a part at a time, and its search looks through the whole database.

**Show your own data.** Describe it in `sources` in `agents/assistant/company.ts`, answer it in `lib/company-data.ts`, and run `npm run deploy`. The assistant wrote the question and nobody checked it, so check it there, answer only what this person may see, and change nothing.

**Add a component.** It has two halves. Describe it with `defineComponentSpec` from `@little-ui/catalog`, and add that to the `catalog` in `interfaces.ts` with `defineCatalog`. The assistant reads the description, so say when to use it. Then write the React component with `defineComponent` from `@little-ui/react`, and add it to the `catalog` in `lib/interfaces.ts` with `defineReactCatalog`. Its props come from a model, so don't put them into HTML.

**Change how views look.** The colors of the charts are `--chart-1` to `--chart-5` in `app/globals.css`. The assistant uses others only when somebody asks for them. What a good view has, and in which order, is in the skill `show-and-keep`.

**Games and 3D.** `Frame` holds a web page that the assistant writes itself, with Three.js for 3D. The page has no network, keeps nothing after it closes, and can't reach your app, its data or the person's sign-in. `app/frame/route.ts` serves the empty frame, and its headers are a part of the lock, so keep them if you put another server in front. A page that hangs is stopped in Chrome and Edge. In Firefox and Safari it can hold up the whole tab until somebody closes it. How to make a good one is in the skill `games-and-3d`. To leave games out, take `frameSpec` out of `agents/assistant/interfaces.ts` and `frame` out of `lib/interfaces.ts`, and delete the skill's part about them.

**Maps.** `Map` loads its streets from [OpenFreeMap](https://openfreemap.org), which needs no key. So that service sees the address of whoever looks at a map, and which part of the world it shows, and nothing of your data. For streets from somewhere else, give `mapComponent` in `lib/interfaces.ts` a `style` for MapLibre. A route is a straight line until you give it `routes`, the address of a route service. To leave maps out, take `mapSpec` and `mapComponent` out of the same two files.

A view changes none of your company's data. For that, let the assistant ask first.

#### Databases

Each is one SQLite file in `data/pages`, with up to 1 GB, or a database in [your own Postgres](#your-own-postgres). `lib/databases.ts` has what people and their assistants do with them, and `lib/stores.ts` where they are.

- **Who.** A database belongs to the person whose page began it. They choose who can read it, with the button on the database, and whether these people can change it too. Whoever may change it can make pages of their own for it, or change it through their assistant. The app looks at this each time, so somebody who may no longer read it can't from then on, and neither can their pages. Sharing a page doesn't share its database, and who opens the page can still save in it.
- **Questions.** The assistant and its helpers ask in SQL and can only read. They see what the person who asks may read.
- **Changes.** First the app tries a change and puts it back. The person sees how many rows it adds, changes and removes, and it is done only when they allow it. When something else would happen by then, it asks again. The rows of an Excel file go from the file into the database, and never through the model.
- **History.** From the first thing that somebody enters, the database keeps who added, changed or removed which row, when, and in which page. The app does this by itself, and no page, no assistant and nobody in the app can change it. Somebody who can open the files on the server can, and so can whoever has the login from your settings in a Postgres.
- **Copies.** The app makes one of each file every day that something changed, and before each change of an assistant. It keeps the last copy of each of 14 days. The owner goes back to one in the menu of the database (⋯). They are on the same disk, so also copy the `data` folder to another place.
- **Deleting.** When a page is deleted, its database stays, and stands under **Databases** from then on. Only its owner deletes it, and then its history and its copies go too. When the owner's account is removed, the admins look after it.

#### Photos and files in a page

`FileInput` takes them and `Files` shows them (`agents/assistant/page-files.ts` and `components/page-files.tsx`). `lib/page-files.ts` has the app's side.

- **Where.** Each page has a folder of its own, `data/files/pages/<page>`, or the same in the storage of `FILES_S3`. The [database](#databases) of the page only has their names. A file can have 50 MB.
- **Who.** A file opens for whoever put it there, for whoever the page shows it to, and for whoever may read the whole database. The app looks at this each time, so nobody gets further with a copied address. To find out what the page shows somebody, it runs the page's function for them.
- **Photos.** The browser makes them smaller before it sends them, at most 2,000 pixels wide or high. This also leaves out what the camera wrote into them, such as the place. For print, ask for a page that keeps the originals.
- **The assistant.** It finds files through the database, or through what the page shows the person who asks, and opens them as that person. It does so in that person's own chats, and its helpers do too, but not in a group chat or when a trigger starts it. When it tries a page with `try_page`, it gets example files, which stay in the browser.
- **What goes.** When a row is removed, its files go 14 days later, and so do all files of a page that is deleted. Files that were picked and never sent go after a week. With the database, its files go at once.
- **Copies.** The daily copies of a database don't have the files in them, so copy the `data` folder or your storage too.

#### Your own Postgres

The files are enough for most teams: one holds half a million rows and still answers at once. Take a Postgres when other programs should read what people enter, such as Power BI or your lab's system, when the data has to be on a server of your own, or when you want a service that can go back to any minute, such as [Neon](https://neon.com).

Put its address into `.env.local` as `DATABASES_POSTGRES=postgres://pebble:…@db.company.example/postgres?sslmode=require`, and start the app again. It needs PostgreSQL 15 or newer, and a login that may make databases and roles:

```sql
create role pebble login createdb createrole password '…';
```

On a server of your own, plain PostgreSQL 17 or 18 is the one to take. Install its updates when they come out: assistants write the SQL that runs in it, so a hole that an update closes stays open to everyone who can chat. Neon's open source version works too, but its published images stopped at PostgreSQL 17.5 in 2025, and it takes six programs where PostgreSQL is one.

From then on, the app makes a database there when a page first needs one, and pages without one cost nothing. The ones in files stay where they are, and their pages go on. To move one, ask the assistant: "Move the repairs to our Postgres". It writes the page's function again, brings the rows over and compares them. The history of before stays with the old one.

- **Kept apart.** Each is a PostgreSQL database of its own, with a login that gets into no other (`lib/postgres.ts`). A page, or a question of the assistant, runs with that login and never with yours. Whoever asks in SQL can see the names of the other databases, and nothing of what is in them. You can also copy, move or put away each on its own: `pg_dump --create -Fc -f repairs.dump pages_repairs_…`, and `pg_restore --create -d postgres repairs.dump` brings it back. Do both as the superuser of the server, because your login for the app can't give the tables back to their owner.
- **History.** Postgres writes it by itself, whoever changes something. The login of the pages can't change the history and can't switch it off.
- **Other programs.** The owner of a database finds "Connect another program" in its menu (⋯). That makes a login which reads this one database and its history, and changes nothing. A new one takes the place of the one before, and Disconnect ends it.
- **Copies.** The app makes none of these, so there is no "Go back to a copy". Whoever runs the server makes them. Neon can go back to any moment of the last hours or days, as long as your plan says.
- **Tries.** The assistant [uses a page](#documents) in a copy of its database, `pages_…_try_…`, which is gone after some minutes. Ours took half a second with 300,000 rows. Postgres makes a copy only while nobody is signed in to the database, so another program that is connected and does nothing there is signed out. When one works there just then, there is no copy, and the assistant goes on without trying the page.
- **The address.** With a pooler in front, such as Neon's, take its address or the direct one. Both work. A Neon database sleeps when nobody asks it, and an open page that asks every few seconds keeps it awake, so look at what that costs.
- **What the app keeps.** The password of each login is in the app's own database in the data folder. Keep copies of both together: without the app's database, nothing says which one belongs to which page.

- **How many.** One server holds thousands. We tried 3,000 small ones on PostgreSQL 17 with 4 processors and 16 GB of memory: making one took 0.06 seconds, and the first answer of one that nobody had used for a while 0.02. An empty one takes about 8 MB of disk. Neon takes 500 in a branch.
- **How many at once.** The app signs in to a database when something asks it, and out again after 20 seconds without a question. A Postgres takes 100 connections unless you set `max_connections`, so about 97 databases can be at work in the same moment, and the next ones wait for up to 15 seconds. You don't need a pooler for that.
- **From a few hundred on.** Set `autovacuum_naptime` to `30min`, or else Postgres looks into every database each minute, also when nobody uses them. With Docker, start it with `--shm-size=1g`: with the 64 MB that Docker gives, ours could make no more after about 2,950.

`TEST_POSTGRES=postgres://… npm test` also tries all of this on a Postgres. It removes what it made there.

#### What comes in

An input is an address with a key in it, such as `/api/arrivals/…`. The assistant makes it with `make_input`, and a card in the conversation shows it with the steps and what came last. Later it is in the menu of the page (⋯).

- **Who.** An input belongs to one person. Whoever has the address can add to the page that takes it, and can read nothing. The assistant never sees the address. Make a new one on the card when somebody else got hold of it, and the one before stops working. "Switch off" ends it.
- **What.** JSON, a form or plain words, up to 1,000,000 characters at once, and no files. The page's function gets it in `receive`, one after the other and all or nothing. It reads no server and no company data.
- **Nothing gets lost.** The app writes down what comes before the page gets it. What no page takes yet, or what the page can't read, waits. The card and the menu say why, and the next version of the page gets it. What was taken is kept for 30 days as it came, so that the assistant can look at it. The same thing sent twice, with the same `at` or `id` in it, counts once.
- **The phone has to reach the app** at that moment, as the next part says. With Tailscale, leave it on. When the phone has no connection, the shortcut doesn't send it again.
- **Shortcuts that are ready.** Three come with the app, for an iPhone with iOS 27: each payment with Apple Pay, the notifications of an app that the person picks, and a text or link that they share. The card then has "Add the shortcut". The iPhone asks for the address, and has a switch that lets it run by itself. For anything else, the assistant says how to make one.
- **Apple Pay.** Apple starts a shortcut when a card in Wallet is held to a terminal, also in Taiwan, and not for payments in apps or on websites. For those, a shortcut can send the notification of the bank's app. Apple gives no other app on the phone your payments, except for its own cards in the United States.

`lib/data-inputs.ts` has the inputs, `lib/arrivals.ts` what comes into them, and the skill `inputs` what the assistant knows about shortcuts.

The ready ones are in `lib/shortcuts`, and nothing in them belongs to one person or one company. An iPhone only takes a file that a Mac has signed (`shortcuts sign --mode anyone`), so another program can't change them. Apple's signature on these ends in January 2028.

### On an iPad or a phone

An iPad has to reach the app at an address with `https`. On a server the app has one. On your computer only you can open it at first. With [Tailscale](https://tailscale.com), your own devices can open it too, and nobody else:

1. Install Tailscale on this computer and on the iPad, and sign in on both.
2. Run `tailscale serve --bg 3000` on this computer. It prints the address, such as `https://my-computer.tail1234.ts.net`.
3. Put it into `.env.local` as `BETTER_AUTH_URL`, start the app again, and from then on open it there on this computer too.
4. If LittleDB runs the assistant, run `npm run connect`, so that the chat works at the new address. Pages work without this.

Then choose "Install as an app" in the menu of a page (⋯), and point the iPad's camera at the code. On an iPad or iPhone, press Share and "Add to Home Screen". The first time, the person signs in once more in the installed page, because Apple keeps it apart from Safari. The page's owner picks the icon, before anybody installs it: a device keeps the one it began with, or takes days to change it.

**What an installed page does.** It is the same page at an address of its own, `/pages/<id>/app`, and always the newest version. It needs the app to be on, and says so when it can't reach it. Nothing of the page stays on the device. When the page is no longer shared with somebody, it stops opening for them.

**How a page notifies people.** One of its functions has a sentence for them, or none, and says which when it is written. `lib/notices.ts` asks it once a minute for each person who switched it on, also when nobody has the page open. One with a schedule runs by that instead. A new sentence goes out once. The same sentence comes again only after it was over and an hour has passed, or each time when the schedule is a time of day. When a page has several such functions, each one counts by itself, also while another one fails. No model is asked, so this costs nothing.

- An iPad and an iPhone show notifications only from an installed page, from iOS 16.4. Android and computers also show them from the browser.
- They go through the service of the browser's maker: Apple, Google, Mozilla or Microsoft. So the app needs a way out to the internet. The text is encrypted for the one device (`lib/push.ts`), and the service sees only that something came, when, and how long it is.
- They stop on a device when the person signs out there or everywhere, chooses a new password, is blocked, or can't open the page any more. They also stop when somebody else signs in there, in the same browser or the same installed page. When a sign-in only runs out, they go on. Otherwise a page that says something once a month would go quiet.

### Documents

| | People can | The assistant can |
| --- | --- | --- |
| Word | Write with styles, lists, tables, charts, pictures, links, headers and footers, and print | The same |
| Excel | Fill in cells and formulas, formats, sort, filter, charts, pictures, sheets | The same |
| PowerPoint | Write, move and add shapes, tables, charts and pictures, order slides, notes, present | The same |
| PDF | Fill in forms, highlight, draw, write, add notes, sign, turn, order and remove pages | The same except draw and sign, and put several files together |
| Markdown | Write as on a page, with headings, lists, tables, checkboxes, pictures, code, flowcharts and charts | The same |

**Flowcharts and charts in Markdown.** A block of code draws a picture when its first line names one of two languages. Both are in the menu Insert, and the assistant writes them too. A drawing shows its text only while somebody changes it, and changes with every letter.

- `mermaid` is a flowchart or another diagram of [Mermaid](https://mermaid.js.org), such as a timeline or a mind map. GitHub and many other programs draw it from the same text. The assistant also puts flowcharts into its answers in the chat.
- `little-ui` is a chart, or a small view with several, in [little-ui](#pages). Its numbers stand in the block and stay as they are, for everybody who may read the document. For numbers that are read again each time, make a page.

A drawing loads nothing from other addresses. A link in one is only text, and pictures from the web are left out. When the assistant writes a drawing with a mistake, `lib/drawings.ts` tells it at once, so that it can correct it. The colors are in `components/drawing.css`.

A signature is a picture of one on the page. It is not a digital certificate. The words that are already in a PDF can't be changed: ask the assistant to write the page anew as a Word document.

**Where the files are.** They are in `files` in the data folder, beside the database, so copy both when you make a backup. For more room, or for a server without a disk of its own, put them into storage that speaks S3, such as Cloudflare R2, Amazon S3 or a MinIO of your own. Set `FILES_S3` to the address with the bucket, and `FILES_S3_KEY` and `FILES_S3_SECRET`. The bucket can stay private, because every file goes through the app, which knows who may open it. The app doesn't move files that are in the folder already: copy them into the bucket under their names, without the folders of two letters. One document can have 50 MB (`lib/document-kinds.ts`).

**Everyone at once.** The server holds the newest state of an open document and puts the changes of every page in order (`lib/live/`). It saves the file a moment after the last change. This needs the app to run as one process, like the group chats.

**What it is made of.** `lib/office/` reads and changes the files, on the server and in the page. The editors come from [docx-editor](https://docx-editor.dev) and [pptx-editor](https://pptx-editor.dev) (Apache 2.0), and [react-xlsx](https://github.com/extend-hq/react-xlsx), [EmbedPDF](https://www.embedpdf.com), [Tiptap](https://tiptap.dev) and [Mermaid](https://mermaid.js.org) (MIT). They work in the browser, and no file goes to another service. With their fonts they are most of what `npm install` brings, more than a gigabyte in all. A page loads an editor only when somebody opens that kind of document. The three editors for Office files are pinned to one version, because the app also uses parts of them that a small release can change.

**The assistant looks at its work.** After it made something, it calls `look`. This person's browser then draws the same document, page or view once more, where nobody sees it, and sends pictures of it (`components/looking/`, with [snapdom](https://github.com/zumerlab/snapdom), MIT). So the assistant sees what they see, and nothing that they may not open. It corrects a column that is cut off or a slide that is too full before it says that it's done. This needs the page to be open, and a model that takes pictures in a tool's result: Claude, or OpenAI and DeepSeek with your own key. With another model it goes on without looking.

**The assistant tries its work.** When a page has something to press, fill in or play, it calls `try_page` with a few steps, such as fill in "Name", press "Add", choose "Workshop". This person's browser opens a copy of the page in a frame that nobody sees (`components/trying/`, `app/try`), does the steps there with [user-event](https://github.com/testing-library/user-event) (MIT), and tells the assistant what changed after each. So it finds a button that does nothing or a total that is wrong before a person does. The copy begins anew each time. What it saves goes into a copy of the page's database, which is deleted afterwards. Links, messages, print and the clipboard are only noted in it, and it has a cursor of its own, so the person can go on writing meanwhile. In a game it presses and holds keys.

The assistant's tools are in `agents/assistant/documents.ts`, and how it should write is in `agents/assistant/skills/documents/SKILL.md`. Put your company's own way there: the paper, the tone, which letter to begin from. It can also begin from a document of yours, as in "make this month's letter from the last one".

### Your own servers

`agents/assistant/network.ts` lists the addresses that the assistant can read, on your own network or anywhere else. The list is empty at first, and the assistant can then read nothing outside this app. Add yours, such as a model server:

```ts
{ name: "vLLM", url: "http://192.168.1.20:8000/", about: "Our large language model. /metrics has its numbers." },
```

Start the app again, or run `npm run deploy` once LittleDB runs the assistant. Then ask "Make me a dashboard of our model servers". SGLang shows its numbers only when it starts with `--enable-metrics`.

The list counts for the assistant's shell and for the functions it writes for a page. Both can read everything under an address with GET and HEAD, and nothing beside it. If a server needs a key, name its variable as `key` and put the key into `.env.local`. The app adds it to each request, so no model sees it. For the shell on LittleDB, also run `npx littledb secrets set assistant <the variable>`.

**Who reaches your network.** A function runs on the computer that runs this app, so a page reaches what that computer reaches. The shell runs where the assistant runs. With `npm run dev`, or with LittleDB on your own machine, it reaches your network too. On LittleDB's servers it does not, so there the assistant learns your servers' numbers only through the function.

**What a function can do.** `lib/functions.ts` runs it, in a program of its own without the database, your keys or your files.

- It runs at most every 5 seconds, however many people look at the page. Who asks sooner gets the last answer. When the page gives it something to go by, such as which server, this counts for each of them.
- It is stopped after 60 seconds.
- It gets its own last answer back. That is how a page shows tokens per second, and a line for the last hour. That line grows only while somebody has the page open. For more, the function keeps a history.
- It can also read what the assistant's own tools read, such as orders, and know [who looks](#who-sees-what). It then runs for each person apart and sees what that person may see.
- When the assistant changes a function, it gets a new name. Earlier versions of the page keep the earlier one.

**A history, and work while nobody looks.** The assistant can give a function a database and a schedule, such as every minute, or weekdays at 9.

- The schedule runs in this app (`lib/schedules.ts`), so it needs no browser and no model, and costs nothing. While the app is off or the computer sleeps, nothing runs. Afterwards it runs once, not for each time that it missed.
- "At 9" and "yesterday" are those of the person it was written for, from their browser's time zone, wherever this app runs.
- It is on as soon as the page is saved. The page's owner stops it with a switch in the menu of the page (⋯) or in Watching. When the last run failed, the button of that menu has a red dot.
- The function can't open any file but its [database](#databases). Two servers written down every minute for three months are about 20 MB. When a page is changed, the new function goes on with the same database.
- Copy the whole `data` folder for a backup, while the app is off.

**How a page wakes the assistant.** `lib/waking.ts` runs the functions of each page that somebody switched on once a minute, also when nobody has the page open. One with a schedule runs by that instead. When a function finds something, it writes to that person's own assistant, once, and at most once an hour, or each time when the schedule is a time of day. The answer is in their conversation, under the name of the page. Each time costs one turn of the model.

The app's data is in one SQLite file, through [Drizzle](https://orm.drizzle.team). `npx drizzle-kit studio` shows what is in it. Drizzle is pinned to a release candidate, because its stable version can't open the SQLite that comes with Node.js.

### Your own apps

An app is an API or an MCP server of yours that the assistant can use. You build it in the chat, and the panel beside it shows the result: the address, how people sign in, who has it, each call, and a log of how the calls went.

**What to give it.** The best is an OpenAPI description, 3.x or Swagger 2, as an address or a file. The address of a documentation page works too, because the assistant looks for the description behind it. With neither, show it an example of each call, such as one with curl. Every call is off until somebody picks it. One that isn't a GET asks the person each time, with exactly what it sends, and only a person can switch that off. A yes counts once, for what the card showed. A call never leaves the address of its app, whatever its path says.

**How people sign in.** The assistant asks, and fills in a form that you check:

| | What happens |
| --- | --- |
| Your own sign-in page | It opens your page with the address to come back to. Your page sends a token there, or a one-time code that the app swaps for one |
| OAuth | The standard way, with PKCE. Give your side the address that the form shows |
| Name and password | They are swapped for a token once, and not kept |
| A key for each person | Everyone pastes their own once. With HTTP Basic it is their `name:password` |
| One key for all | You type it in once. Everyone then sees what this key can see |
| The assistant's app says who asks | Nobody signs in. Each call has a signed token with the person's email, name, team and role. Your API checks it with the public key at `/api/built-apps/keys` |
| None | The API is open |

When a token ends, the app renews it where your side offers that. Otherwise the chat shows a button to sign in again, and the assistant goes on from there.

**Your sign-in page.** The app opens it in a window of its own, with the address to come back to in `redirect_uri`, or wherever you put `{back}`. That address is different each time, and works once. Send the token there with a form (`POST`), which is the safest way without a second call:

```html
<form method="post" action="(the address from redirect_uri)">
  <input type="hidden" name="token" value="…">
</form>
```

Or go back with `?code=…`, and the app swaps the code for a token at an address that you name, with your key. A token in the address also works. But it then stands in the browser's history, so take one of the other two when you can. If your side takes only one fixed address, put `{state}` into your page's address too and send it back as `state`. Let your page send people only to addresses that begin with this app's own, `https://<your app>/api/built-apps/back/`.

**Where the keys are.** In this app's database, encrypted (AES-256-GCM) with a key made from `BETTER_AUTH_SECRET`. They go only to the addresses in the form, and no redirect takes them to another one. No model and no chat gets them, no page shows them again, and the log has dots in their place. Another address or another way to sign in deletes them all. On a server, set `BETTER_AUTH_SECRET` and keep it apart from the folder `data` and its backups. Without it, the app keeps one in that folder, and says so in the form. With another secret, everybody signs in again and you paste the app's key again.

**Inside your network.** This app makes the calls, so it reaches what its computer reaches. An address inside the network needs the yes of an admin: in the chat when an admin builds the app, and otherwise at the top of their Apps page. The bottom of that page lists what was allowed, for every app at that address, and there they take it back.

**While nobody is there.** A watch and a workflow can use the calls that only read. Any other can go out again and again there, so it works only once its builder switches off the question and lets it out alone, in the panel beside the chat. If somebody's sign-in has ended by then, the assistant tells them in the chat, with the button beside it.

The code is in `lib/built-apps`, and how the assistant goes about it is in `agents/assistant/skills/build-apps`. Group chats have no apps.

## Connect LittleDB

LittleDB runs the assistant for you, keeps its memory and triggers, and improves its instructions. It needs a LittleDB account, for now by invitation. `npm start` does steps 1 to 4 the first time, in a new project with the name of your folder. Set `LITTLEDB_PROJECT` for another name. If something stops it halfway, `npm run connect` goes on from there. These are the same steps by hand.

**1. Deploy the assistant.** Approve the sign-in in your browser. The first message makes LittleDB start to track the assistant, so say anything, then send an empty line to stop.

```sh
npx littledb login
npx littledb deploy agents/assistant --branch dev
npx littledb promote assistant dev
npx littledb chat assistant
```

The assistant uses the model your project uses by default. LittleDB credits or a model provider of your own pay for it.

**2. Keep teams apart, and give it a memory.** The app signs two groups with every chat, `company` and `team` (`groupsOf` in `lib/littledb.ts`). Everybody who uses the app is in the same `company`, so a skill for all of them has a place of its own. These two commands say that nothing of one team reaches another.

```sh
npx littledb groups add company --keeps-apart
npx littledb groups add team --keeps-apart --inside company
```

LittleDB learns from each team on its own, and a fix from one team's chats stays with that team.

A version of this app from before it signed `company` saved its memory without it, so the new one doesn't find that memory. `npm run deploy` sees this and asks an admin in the browser to give it to this company. By hand it is:

```sh
npx littledb groups adopt company main
```

<!-- sample -->
Everybody in the sample company is made up, so their chats may improve the assistant for everyone too. This command asks for that in your browser. `npm start` has done it already in a project it made.

```sh
npx littledb groups open company main
```

Once real people use the app, `npx littledb groups close company main` makes sure that no words of one team reach another. `npm run own` does that for you.

<!-- /sample -->

The next command makes the three layers, Personal, Team and Company, and prints their IDs. Then publish each one and attach it to the assistant.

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

Copy `.env.example` to `.env.local` and fill in the last two answers. The Memory, Skills and Apps pages and the thumbs under an answer need a key. With `npm start` or `npm run connect` your approval makes it. By hand, an owner or admin of your organization creates it under **Settings → API keys** in LittleDB, with **Memory** and **Feedback** ticked. Put it in `.env.local` as `LITTLEDB_API_KEY`, with LittleDB's address in `LITTLEDB_URL`. This key opens every person's memory and skills and connects apps for them, so keep it on your server. Without it, the app also can't show what a shared assistant remembers, and its reminders and watches can't look there. Then start the app again.

**4. Add the checks.** They are the questions with known answers in `agents/assistant/cases/`, if there are any, the evals and the guardrails. Your sign-in from step 1 is enough for this.

```sh
npx littledb checks apply agents/assistant
```

Open the link it prints and approve the answers. Without a link, use **Review answers** on the page of the questions under **Datasets**. LittleDB trusts an answer to decide about a new version only after a person approved it. With `--guardrails` it also drafts the guardrails, for you to save in LittleDB.

<!-- sample -->
**5. Play the practice chats.** Put the assistant's address in `.env.local` once more, as `LITTLEDB_PRACTICE_URL`. That is your permission to send made-up chats there.

```sh
npm run practice
```

Six made-up people ask 26 questions. A script knows the right answers and gives each reply a thumbs up or down, with a comment, the way a person does on the page. After ten thumbs down a review starts by itself, a minute or two later. It does not start while a proposal waits for you, so decide that one first. If the practice breaks off, the command it printed at the start goes on with the rest.

### The mistake we planted

The assistant counts refunded orders as sales. Its instructions say "Every customer order in those days counts as a sale", and the company gave the money back for some of them. Ask "How many bikes did we sell last week?" It says 25, and the right answer is 23. `find_orders` shows which orders were refunded, so a few words in the instructions put it right.

The company's own rule is in `agents/assistant/policy.md`: a refunded order is no sale. LittleDB's reviewer goes by that file, and the assistant doesn't get it. Without a written rule the reviewer guesses nothing about money: it asks you on the issue, and goes on with your answer.

You don't have to fix it. LittleDB reads the thumbs and the comments, opens an issue, and proposes new instructions. It then asks the old and the new version the 15 questions it held back. The new version goes live by itself when it does better and your project allows that. Otherwise the proposal waits for you.
<!-- /sample -->

### The app's address

The tools in `lib/company-data.ts` run in this app, so LittleDB has to reach it.

**On your computer** `npm start` does this with `littledb listen`. LittleDB has an address for your computer, which only this assistant can call, and only for the four routes in `connect.ts`. When the app is off, the assistant says what it couldn't look up and does the rest. After you sign in to LittleDB again, `npm run connect` gives the assistant the new address.

**On a server** the app has an address of its own. Put it into `.env.local` as `APP_URL`, with a long random value as `APP_TOOL_SECRET`, give the assistant the same two, and deploy:

```sh
npx littledb secrets set assistant APP_URL
npx littledb secrets set assistant APP_TOOL_SECRET
npm run deploy
npx littledb settings set assistant --params-refresh-url https://<your app>/api/agent-params
```

LittleDB connects only to the MCP servers it saw at the deploy, so run `npm run deploy` again when the address changes. The last command lets a trigger's turn use the app's server too, and know what a shared assistant remembers.

The app can email people what the assistant wrote to them after a reminder or a watch. Turn on real mail with `MAIL_URL`, then give LittleDB the address to call when that happens, `APP_URL` with this route:

```sh
npx littledb settings set assistant --turn-callback-url <APP_URL>/api/assistant-acted
```

On a server, run `npm run build` and `npm run serve`, and also set `BETTER_AUTH_URL`, `BETTER_AUTH_SECRET` and `DATA_FOLDER`. Keep that folder between releases, and keep the secret apart from it, because it opens the keys and sign-ins in there. [Documents](#documents) can be in storage of their own. When an admin removes a person, the app also deletes their chats, files, triggers and memory in LittleDB.

<!-- sample -->
## What you should see

This is what happened in a new LittleDB project on 30 December 2026, when the assistant, the reviewer and the judges ran on GPT-6.2 Sol.

1. **Practice.** `npm run practice` played 26 chats in five minutes: 12 thumbs up and 14 thumbs down. The downs were the 14 questions about sales in a time with refunded orders.
2. **Issue.** The review began by itself while the practice still ran, and took three minutes. It opened one issue: *Refunded orders inflate bikes sold and money taken*.
3. **Proposal.** *Exclude refunded orders from sales totals*. It cites the rule about refunds in `policy.md`. The new version changes only the instruction about sales, which said "Every customer order in those days counts as a sale". It now leaves out orders with the status `refunded`.
4. **Experiment.** LittleDB asked both versions the 15 held-back questions, 30 runs in two minutes. `Right answer` went from 0.67 to 1.00: the five sales questions went from wrong to right. `No private reason` stayed at 1.00. The new version cost 1.24 times as much per run and took 1.12 times as long.
5. **Decision.** All gates passed, and the new version went live by itself, because LittleDB rated the change as medium risk. LittleDB watches it for 72 hours and goes back to the old version if the scores fall by 10 points. To decide on each version yourself, change the assistant's rules in LittleDB. While the guide runs, the first fix always waits for you.
6. **Check.** Ask "How many bikes did we sell last week?" in a new conversation. The first version counts the two refunded bikes and says 25. The right answer is 23.

It took nine minutes from the first chat to the new version, and $0.69 of the project's credit: about $0.33 for the practice and $0.29 for the experiment. The review cost $0.51 in model calls, which LittleDB paid.

Your numbers will differ. A real model is not the same on every run, and the reviewer may word the issue and the fix in its own way. If fewer than ten chats get a thumbs down, run `npm run practice` again. Each run starts new chats.
<!-- /sample -->
