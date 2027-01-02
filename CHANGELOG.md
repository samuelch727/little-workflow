# Changelog

All notable changes to this project are documented here.

Little Workflow is in its **alpha phase**: breaking changes to the LWIR wire
format, public APIs, and persistence formats are expected between alpha releases.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); the
project will adopt [Semantic Versioning](https://semver.org/) guarantees once it
reaches beta. Versions apply to `@little-stack/harness`, `@little-stack/workflow` and,
from `0.2.0-alpha.4`, the first public LittleDB client, `@little-stack/littledb`.
From alpha.7, `@little-stack/create` follows the same version number. Harness and Workflow were published
as `little-harness` and `little-workflow` through `0.2.0-alpha.1` (a Workflow-only
release); `0.2.0-alpha.2` introduced the `@little-stack` scope.

`@little-stack/littledb` is published from `0.2.0-alpha.4`; it needs a LittleDB account.
The LittleDB server is not open source.
Little Compute remains unpublished, with its first release candidate under Unreleased.

## [Unreleased]

### Little Compute (first release candidate)

- Managed Agent Groups pin the parent lease expiry at materialization and
  use it to fence starts, cancellation at expiry and join recovery.
- **Breaking:** the package publishes one command and five entry points:
  `little-compute`, and `@little-stack/compute` with `/client`, `/protocol`,
  `/harness` and `/self-host-tier1`. Operator, release and qualification
  executables still ship under `dist/` and run by path; they are no longer
  installed as separate commands. Internal entry points such as `/provider`,
  `/providers`, `/sandbox-runtime-broker` and `/storage-quota-authority` are no
  longer exported.
- **Breaking:** The `@little-stack/compute` root is a small, explicit API:
  `LittleComputeClient`, `LittleComputeError`, `LittleComputeApiError`,
  `LittleComputeTransportError`, `isLittleComputeError`,
  `COMPUTE_ERROR_REGISTRY`, `protocolVersion` and unversioned types such as
  `Operation`, `CreateOperationBody`, `HealthStatus` and `ReadinessStatus`.
  Versioned wire names and schemas are in `@little-stack/compute/protocol`, and
  the full client vocabulary is in `@little-stack/compute/client`.
- **Breaking:** Client errors share one hierarchy. Every failure is a
  `LittleComputeError` with a closed `code` and `retryable`.
- **Breaking:** `createOperation` takes the scope once. Pass `tenantId` and `projectId`
  on the call; the body no longer needs them, `schemaVersion` or
  `requestDigest`.
- **Breaking:** `health()`, `readiness()` and `destructiveReadiness()` are typed. A
  not-ready 503 is returned as `status: "not_ready"` or
  `"paused_safe_time_uncertain"` instead of thrown.
- **Breaking:** The thousands-environment completion methods left `LittleComputeClient`; they
  are qualification tooling.
- **Breaking:** Operator commands moved under `little-compute admin`. `init --advanced`
  is `admin init`, and `up`, `status` and `down --advanced` are `admin up`,
  `admin status` and `admin down`. `doctor`, `appliance`, `appliance-service`,
  `reinitialize`, `serve`, `init-roles`, `migrate`, `reconcile-*` and
  `storage-quota-host` are under `admin`, without version suffixes. The
  `dev foreground` alias is removed; use `dev up`.
- **Breaking:** `--model-protocol` takes kebab-case values: `openai-responses`,
  `openai-chat-completions`, `anthropic-messages` and `custom-http`.
- **Breaking:** `@little-stack/compute/harness` is a light entry point. It no longer loads
  PostgreSQL or `node:http`, and no longer exports the PostgreSQL session log,
  the Artifact spooling session log or the snapshot-backed file events.
- **Breaking:** One call gives a Harness host a Compute sandbox.
  `littleComputeSandbox({ socket })` or `littleComputeSandbox({ client })`
  replaces `createLittleComputeTier1ExecutionEnvironment`, and
  `LittleComputeSandboxError` replaces
  `LittleComputeTier1ExecutionEnvironmentError`. Options and the
  `Tier1SessionClient` port use `*Ms` names: `idleTimeoutMs`,
  `commandTimeoutMs`, `provisioningTimeoutMs`, exec `timeoutMs` and close
  `settlementMs`. `sandboxPrelude` is `prelude`.
- **Breaking:** `LittleComputeHarnessAgentGroupLauncherV1` is the
  `littleComputeAgentGroups(options)` builder, and its option types drop the
  `V1` suffix.
- **Breaking:** `@little-stack/compute/self-host-tier1` exports
  `createTier1SessionClient({ socket })`; the raw developer-socket opener is no
  longer public.
- **Added:** `little-compute --version` (`-v`). A bare `little-compute` prints usage and
  exits `0`.
- **Added:** New "Use from Little Harness" page in the Compute docs.
- **Changed:** The Compute npm README is a short quickstart; operator material moved to
  `docs/operations/`.
- **Changed:** `@little-stack/compute` documents its supported Node.js range,
  `^22.23.2 || ^24.18.1`.
- **Fixed:** the installed `little-compute` command did nothing and exited `0`
  when run through a symlinked bin, which is how npm and pnpm install it. It now
  compares real paths to decide that it is the main module.
- **Changed:** the package no longer ships the top-level `qualification/`
  fixtures, the `specs/` and `benchmarks/` folders, compiled fixture, test-helper
  or test-support modules, or two campaign reports that contained local machine
  paths. From `qualification/` it keeps only `workflow-templates/`, which the
  `little-compute-workflow-installer` command reads, and the four C sources that
  `scripts/build-owner-peer-helper-v1.mjs` compiles
  (`self-host-release-activation/owner-*.c`). The test-only
  `trustFixtureArtifactScope` and `preserveRequestedArtifactPolicyForTest` are no
  longer exported from `@little-stack/compute` or `little-compute/artifacts`. The
  `little-compute-attempt-completion-s3-physical-campaign` bin is removed, because
  it depends on test-support modules; run it from a source checkout. The package
  ships `qualification/topology-authority/self-hosting.md`, the deployment guide
  the README links for `little-compute-topology-authority`. README links that
  pointed outside the package now name the source-repository file instead.
- **Known limitations:**
  - An npm-installed `little-compute init` has no image build context, so it uses
    the published images `ghcr.io/samuelch727/little-compute:0.1.0-alpha.0` and
    `ghcr.io/samuelch727/little-compute-supervisor:0.1.0-alpha.0` unless you pass
    both image options. An anonymous check on 2026-10-09 was refused for both
    images (HTTP 401, then 403 for an anonymous token); it cannot tell whether
    they are missing or private. Until both can be pulled, an npm-installed
    `init` needs `--control-plane-image` and `--sandbox-image` pointing at
    compatible images, built from the same source, that you can pull.
  - `init`, `up`, `dev run` and `appliance --foreground-compatibility` have not
    been verified from the npm package. Only `little-compute --help` and `status`
    without a configuration were exercised from it.
  - The production `appliance --service-manifest` path is not supported from
    this package: it verifies the installed package against
    `installed-runtime-closure.v1.json`, which predates this payload.
  - The `admin` commands and the operator and qualification executables under
    `dist/` were not exercised from the npm package. Building and installing the
    owner native helpers from the package is also unverified.
  - The managed Cloudflare loop, worker scale-out, the credential-injecting egress
    proxy and hard subtree budgets are not built. Node must satisfy
    `^22.23.2 || ^24.18.1`.

## [0.2.0-alpha.64] - 2027-01-02

### Little Stack Create

- **Added:** in Chrome and Edge from version 158 on, "Install on this device" installs a page of the Team assistant with one
  press, with its own icon and name. Before, it opened the page, and the person looked for the browser's own button there. An
  app made earlier gets this with the new template files.

### LittleDB client

- **Fixed:** `littledb models fit` says when the agent doesn't exist, instead of calling LittleDB too old, and why an
  answer or a stop that comes too late changes nothing.

## [0.2.0-alpha.63] - 2027-01-02

### Little Stack Create

- **Fixed:** a page that lists the photos of its own field showed a broken picture for a photo that was just added,
  because it asked the server before the photo was saved there. It shows a placeholder until its own copy is ready.
- **Added:** something outside can send to a page of the Team assistant by itself, such as a shortcut on an iPhone after
  each Apple Pay payment, or another program. The assistant makes an address for it, also before anybody knows what will
  come, writes the page's function from what really came, and has no part in it from then on. Three shortcuts for an iPhone
  come with it: payments with Apple Pay, the notifications of an app, and a text or link that somebody shares. An app made
  earlier needs `npm run deploy` for the new skill and the two new tools.

### LittleDB client

- **Added:** `littledb models fit <agent>` compares the answers of an agent's model and another one for one group or
  person, and can move them to it: see and change its settings (`--mode off|ask|auto`, `--yes developer|app`, `--each`,
  `--may <model>`, `--max-cost`), start one comparison with `--for <group>=<value>` or `--person <id>`, and
  `models fit show|yes|no|stop <id>`. Needs a LittleDB that has it; an older one says so.

## [0.2.0-alpha.62] - 2027-01-02

### Little Stack Create

- **Fixed:** a function of a page in the Team assistant could fail for no reason, about once in 3,000 runs on a busy
  computer, with "Synchronous bridge entered an invalid request state". The cause was in `run` 2.1.3, which `just-bash` asks
  for; the template now takes `run` 2.1.14. An existing app gets this by adding `"overrides": { "run": "2.1.14" }` to its
  `package.json` and running `npm install`. With pnpm 11 or newer, add it under `overrides` in `pnpm-workspace.yaml`.
- **Added:** the Team assistant answers `GET /api/app/update` in Expo's update protocol, so that an app that shows it
  can take its newest version from the company's own Team assistant. The answer is the same for everyone and needs no
  sign-in. Until a package with such an app is in the template's `package.json`, it answers that there is nothing.

## [0.2.0-alpha.61] - 2027-01-02

### LittleDB client

- **Fixed:** `littledb traces export --full` exports a session that also ran a workflow. In alpha.59 and alpha.60 it ended with an error
  and saved nothing. What LittleDB refuses or can't read is now named in the file and by the command, and the rest goes on.
- **Fixed:** `littledb traces export --full` also replaces a person's id where the app keeps it without its prefix, such as
  `8f3kq21x` for `u:8f3kq21x`. In alpha.59 and alpha.60 it stayed in the file, for example in the session's `params`.

### Little Stack Create

- **Added:** the databases of the Team assistant's pages. Open one with "Data" in the page's menu: its tables, who changed
  what, and its copies. Its owner shares it with people or teams, whose assistants then answer questions from it, bring in
  the rows of an Excel file or put an answer into one. A change is tried first, and a person allows it. The sidebar has
  "Databases" once one is shared or no page uses it any more. An app made earlier needs `npm install` and `npm run deploy`.
- **Added:** `DATABASES_POSTGRES` in the settings of the Team assistant. New databases then begin in a PostgreSQL of your own,
  each as a database of its own, and another program such as Power BI can read one. Needs PostgreSQL 15 or newer.
- **Added:** photos and documents in the forms of the Team assistant's pages. The page shows them, and the assistant looks at
  them, reads them and puts them into a document. Each page keeps its files in a folder of its own, and its owner has all of
  them under "Uploads" in the page's menu. An app made earlier needs `npm run deploy` with the new template files.

## [0.2.0-alpha.60] - 2027-01-02

### Little Workflow

- **Fixed:** the model writes a step's fields in the order of its output schema. A plan is stored with sorted names, so
  the model got them in alphabetical order, and `fits` came before the `years` that it depends on. Kept plans profit too:
  the order comes from `required`, and optional fields come last.
- **Changed:** the planner gives a step that has to work something out, such as a sum or a length of time, a field
  `working` where the model writes every step of the calculation out first. Before, a step that counted the years of 300
  CVs was wrong for 8 of them. With the field and its order, 284 of 284 were right.

### Little Stack Create

- **Changed:** the Team assistant repairs a workflow as soon as it sees that a result was wrong, also when nobody told it,
  and tries it on what went wrong. Before, it said so and did the job by hand from then on. An existing app gets this by
  copying the `Making workflows` part of `agents/assistant/instructions.ts`.
- **Added:** the Team assistant serves an app that shows it. `GET /api/app` says what such an app begins with, and
  `/documents/<id>/app` and `/view/app` show one document or one live view without the rest of the web app. `/pages/<id>/app`
  leaves out its header and the hint to install it when an app shows it.
- **Fixed:** "Excel workbook" under New document failed, because the sheet had no rows. A message in a group chat was
  missing when it came while the connection was away. A column of days in a workbook was narrower than a day.

### LittleDB client

- **Added:** when a page's own connection breaks in the middle of a reply, `useChat` with the agent's transport and
  `agent.chat` go on reading it by themselves, with nothing twice and nothing missing. When the reply is over by then,
  they take the rest from the chat. This also covers a connection that died without a word and one that broke before the
  reply began. A device that is offline waits until it is back. Otherwise the page gives up after about five minutes, with
  the error that it gave at once before.
- **Added:** choose another model, or how much it thinks, for one group or one person of an agent:
  `littledb models use <provider/model> --agent <agent> --for <group>=<value>`, with `--person <id>` for one person and
  `--reasoning <level>`. `littledb models who` lists these choices, and `littledb additions` shows them beside rules,
  skills and servers. Needs a LittleDB that has them.
- **Known issue:** `littledb traces export --full` from alpha.59 and alpha.60 stops with an error and saves nothing
  when a session also ran a workflow, and it can leave a person's id in the file. Don't use it to share traces until the
  next alpha repairs both.

## [0.2.0-alpha.59] - 2027-01-02

### LittleDB client

- **Added:** `littledb traces export --full` saves one file to debug from: whole runs with their steps, the agent's settings
  and the versions that ran. Choose a session, some runs or a stretch of time. Keys and sign-ins are never in it, and
  `--leave-out words` takes out what was said.
- **Added:** `littledb traces export` also takes `--session`, `--since` and `--until`, with a date or a stretch such as `24h`.

## [0.2.0-alpha.58] - 2027-01-02

### Little Stack Create

- **Security:** a yes to a call of an app that you built counts once, and only for what the card showed. Before, the call went
  out as it stood at that moment, also when somebody had changed it while the card was there.
- **Security:** when a built app gets another address or another way to sign in, whoever is on its sign-in page at that
  moment begins anew. Before, the token that they brought back was kept, and went to the new address. Who signs out while
  a new token is on its way now stays signed out.
- **Changed:** in a watch or a workflow, a built app makes only the calls that read, as the README said. For another call,
  switch off "Asks the person first" and switch on "Also while nobody is here" in the panel of the app. Before, the first
  was enough.
- **Added:** admins see at the bottom of the Apps page which addresses inside the network they allowed for built apps, and
  take one back there.
- **Fixed:** the description of a built app is read with the sign-in of the person who asks for it, and not of its owner.
  A page that repeats the token comes without it.
- **Fixed:** a No to an address inside the network leaves a built app as it was. Before, a new app could be there twice after a
  Yes, and a changed one was changed by half.
- **Fixed:** several calls at once renew a sign-in once, also when one is slow. Before, the second renewal could end the
  sign-in. When an MCP server now says that a tool changes something, the tool asks first after you read the server
  again.
  An app that exists already needs the new files in `lib/built-apps`, the changes around them, the new folder in
  `drizzle`, and `npm run deploy` for the skill.
- **Added:** a page of the Team assistant can save what people enter, such as a booking, a repair or a vote. Ask for a page
  where everyone can enter something. It stays in the page's own database, with who did it, and works without the assistant.
  A page can let only some people do a thing. An app made earlier gets this with the new template files and with
  `@little-ui/*` `0.1.0-alpha.5`.
- **Fixed:** who may open a document of the Team assistant also counts while it is open. Somebody who is blocked,
  goes to another team or leaves the list loses an open document at once, and a change of theirs that is not in yet is not
  taken. Somebody new on the list of an open document can't find what was taken out before, in the data that their browser
  gets. For that the document opens anew for everybody who has it open, and their undo starts from there.
- **Fixed:** helpers stop working for a person who is blocked, and work with the team that the person is in now. A group's
  assistants stop what they were doing for somebody who leaves the group.
- **Fixed:** the Share dialog starts from the list as it is now, and the server answers 400 to the old `sharing` field,
  which it ignored. A browser asks for a document's picture each time and does not show it from its cache after signing out.
  Under a page that answers each person for themselves, only the owner reads why its last run failed.

## [0.2.0-alpha.57] - 2027-01-02

### LittleDB client

- **Fixed:** `uploadFile`, `readFile` and messages with files of `littleAgent` work in a Worker, and so in an agent on
  LittleDB. There every such request failed with "The attachment request failed."
- **Fixed:** `sendAgentEvent` and `shareWorkflow` now work in Cloudflare Workers and return redirect responses to the
  caller without following them.

### Little Stack Create

- **Added:** the helpers of the Team assistant get the files that their task needs: pictures, PDFs, tables, text and zips,
  each up to 16 MB. Until now the assistant had to read a file itself and tell the helper what is in it. An app that exists
  already needs the new `@little-stack/littledb`, the changes in `agents/assistant/helpers.ts`,
  `agents/assistant/instructions.ts`, `lib/entries.ts` and `app/(app)/`, and `npm run deploy`.
- **Fixed:** when a helper of the Team assistant fails, the assistant hears of it and tells the person. Before, the list of
  helpers said "Thinking" for ever. The changes are in `agents/assistant/helper-chat.ts`, `lib/assistant.ts` and
  `lib/reports.ts`.
- **Fixed:** in the Team assistant without LittleDB, an answer goes on when the person closes the page. Before, a job that
  they gave out just before was lost. The changes are in `lib/local-agent.ts` and `lib/littledb.ts`.
- **Fixed:** notifications of the Team assistant's pages, on a device that several people use. What one person switched on
  there ends when somebody else signs in, in the same browser or the same installed page. Before, it could go on when the
  first sign-in had run out. Signing out everywhere and a new password also reach devices where the sign-in ran out.
- **Fixed:** when a page has several functions that notify or wake the assistant, one that fails no longer silences the
  others, and what one still says isn't sent again when another one changes.
- **Fixed:** 50 people with one page that runs for each person apart started 50 programs at once, every minute. The app now
  looks at 8 pages together.
- **Fixed:** when somebody signs out, the other open windows of that browser no longer show the page.
- An app that exists already needs the new code and its migration, and sends each lasting notification once more.

## [0.2.0-alpha.56] - 2027-01-02

### Little Stack Create

- **Security:** in the Team assistant, a call of an app that you built goes only to the address of that app. Before, a path
  such as `//other.example/stock` in the API's description, under an address without a path of its own, went to
  `other.example`, together with the person's sign-in. A call that only reads did that without asking. This is in
  `0.2.0-alpha.54` and `0.2.0-alpha.55`. An app that exists already needs the new `lib/built-apps/call.ts`. If you
  built an app from a description that you don't trust, look at the paths of its calls on the Apps page.

### Little Workflow

- **Fixed:** a workflow that runs a step for each item of a long list reads the list once. Before, each item's branch read
  and hashed the whole output of the step before again, so 100 items took a hundred times the work.
- **Fixed:** in a virtual world, such as LittleDB's hosted agents, adding an event no longer lists the run's folder. A run
  with many steps got slower with each of them.

### LittleDB client

- **Changed:** a page sends a tool's result again when the request fails or the service answers with a server error.
  Before, a result that was lost on the way kept the agent waiting until the tool's time was over.
- **Fixed:** after a restart of the agent in the middle of a reply, a page no longer runs a tool call that the agent has
  stopped waiting for.

## [0.2.0-alpha.55] - 2027-01-01

### Little Harness

- **Fixed:** when an assistant changes a workflow with `define_workflow`, the next run in the same turn uses the new
  version. It used the old one until the next message.
- **Added:** `define_workflow` says so when a definition speaks of a tool that is not in its `tools`, such as `read_files`.
  Before, such a workflow ran without the tool and came back empty.
- **Changed:** a result schema in `define_workflow` that does not say what is `required` requires all of its properties.
  Before, a run could leave parts of the result out. `required: []` makes them optional.
- **Changed:** a workflow that the assistant made counts as a tool that only reads when all of its own tools only read. So
  a test run with safe tools runs it for real, without a stand-in.

### LittleDB client

- **Added:** additions have a new kind, `workflow`: a better version of a workflow that the agent made in a chat. Only a review
  writes one, and it waits for a yes. `additions.get` and `littledb additions show` say what changes in it, and
  `additions.tries` has the answers before and with it, for the person whose chats they are. `agent.workflows` gives each
  workflow's `hash`, which says whether a better version still fits. Clients up to alpha.54 refuse a list with one in it, so
  update your app before the LittleDB server.
- **Added:** `runToolsOnReconnect` in the options of a chat transport. With it, `tools` also run for a reply that somebody
  else started and this code only reads, such as on a server that goes on with an agent's work after the page was closed.

### Little Workflow

- **Changed:** the planner gives each item of a list a step of its own, with a `parallel` step, when the same work is done on
  every one of them. Before, one model step often got the whole list, and could leave items out.
- **Changed:** `maxBranches` of a `parallel` step is optional, and the limit of 100 is gone. Without it, the step runs every
  item of the list.
- **Fixed:** a run got slower with every step, because it read all of its earlier events again each time. It now reads each one
  once. For a list of 100 files, the work of the workflow itself went from more than 250 seconds to 18.

### Little Stack Create

- **Added:** the Team assistant offers to make a workflow when a person asks for the same kind of job again and again, such as
  a report on each week's applicants. The offer is a card under the answer, with Make it a workflow and Not now. Each job is
  offered once.
- **Added:** the Team assistant's workflows get better with use. When LittleDB's review finds a better version, the page of the
  workflow shows it on a card, with what it answers in the person's earlier conversations. The person uses it or keeps
  their own. This needs a LittleDB server with the same change.
- **Added:** the assistant reads the words of PDF, Word, Excel and PowerPoint files with one tool, `read_files`. It takes a
  file, a folder, or a zip with all that is in it. Workflows and helpers can use it too.
- **Added:** `keep_file` and `look` also take a file inside a zip that the person sent.
- **Changed:** helpers make and change pages and documents, also when you point at a part of a page. So the assistant is free
  again within seconds, and you can send one change after another. Two changes to the same page take turns, and neither is
  lost. Helpers finish when you close the app, as long as its server runs. In our tests with Claude Sonnet 5.5 the assistant
  answered another question 6 seconds after it was asked, while two helpers changed a page. An app that exists already needs
  the new files `lib/helper-work.ts`, `lib/calls.ts` and `lib/document-tools.ts`, the changes around them, this version of
  `@little-stack/littledb`, and `npm run deploy`.

## [0.2.0-alpha.54] - 2027-01-01

### Little Harness

- **Breaking:** an agent with MCP servers gets two tools, however many servers there are: `mcp_find_tools` finds tools by
  words, in one server or in all, and returns them with their input schemas, and `mcp_call_tool` calls one. `mcp_list_tools`
  is gone, so code, instructions and a workflow's `tools` that name it have to change. Before, every server's tools were in
  two descriptions, which stopped working at about 25 servers.
- **Added:** `gateway.aliases.servers` names the servers whose tools get names of their own. `mcp.listTools` can answer
  with lists that the app keeps, so that a server is connected to, and signed in to, only when one of its tools is called.

### LittleDB client

- **Added:** a rule can be about one MCP server: `server` in `additions.create`, and `littledb additions add rule <name>
  --server <name>`. `hide` (`--hide <tool>`) takes tools of that server away from those chats, and `additions set` takes
  `--hide` and `--hide-none`. This needs a LittleDB from 1 January 2027 or later.

### Little Stack Create

- **Changed:** the Team assistant gives longer work to helpers by itself: a briefing, a comparison, what is behind a number,
  research on the web. It still answers short questions alone. In our tests with Claude Sonnet 5.5, 17 of 17 such jobs went
  to helpers, and none before. The first words came after about 6 seconds and not after 30 to 40, and the conversation
  stayed smaller. The finished answer came 4 to 13 seconds later and cost up to half more. Research on the web took 45
  seconds longer and cost about twice as much.
  The new words are in `instructions.ts`. In an assistant that LittleDB already improves, they wait as the proposal
  "Changed in code" until you approve it.
- **Changed:** a helper starts with the same text and tools as the assistant that asked it, so a model provider with a prompt
  cache reads them from there. With Claude Sonnet 5.5 each helper costs about 8 cents less.
- **Added:** the eval "Hands over longer work" says whether the right work went to helpers. When LittleDB tests a change, no
  helper starts: the assistant hears that and does the work itself, so a better hand-over no longer loses a test.
- **Added:** in the Team assistant, a person can point at a part of a page, or of a view in the conversation, and say what
  should be different. The assistant gets the words together with the part, and changes that one.
- **Added:** the Team assistant uses what it made before it says that it's done. It presses, fills in, chooses and, in a
  game, holds keys, in a copy of the page that nobody sees, and hears after each step what changed. So it finds a button
  that does nothing or a total that is wrong. Nothing in the copy is sent or opened for real. An app you already made
  needs `npm install` and `npm run deploy` with the new code.
- **Added:** over a page of one's own in the Team assistant floats a bar with "Edit" and "Share", at the bottom in the
  middle. A person drags it to any corner. It takes the place of the buttons above the page, and only the page's owner has it.
- **Changed:** the Team assistant's app is called Pebble Assistant, with a stone beside the name. It had the name of its
  sample company, Pebble Bikes. An app that has your company's name keeps it.
- **Added:** apps of your own in the Team assistant, built in the chat. Give Pebble the address of an API or its
  documentation, or of an MCP server. It finds the calls, asks how people sign in, tries them with you, and you choose who
  gets the app. People then use it in their chats, and a call that changes something asks them first. Seven ways to sign
  in, among them your own sign-in page, which sends a token back. When a token ends, the chat asks the person to sign in
  again. Keys and tokens are kept encrypted in the app's own database, and no model and no chat gets them. Admins build
  apps, and so can the people they choose on the People page. Run `npm run deploy` for the new tools and the new skill.
- **Changed:** you can go on talking with the Team assistant while its helpers work. It no longer waits for them: its answer
  ends once they have started, and when all of them are done it writes again by itself, also after you closed the page.
  "Stop" below the list of helpers ends them. An app that exists already needs the new files `lib/reports.ts` and
  `app/api/helpers/route.ts`, and the changes in `agents/assistant/`, `lib/assistant.ts`, `lib/entries.ts`,
  `lib/littledb.ts`, `lib/local-agent.ts`, `app/api/agent-token/route.ts`, `app/(app)/helpers.tsx`,
  `app/(app)/conversation.tsx` and `dev.ts`.
- **Fixed:** when you asked a helper for a document, the page made one although helpers make none, and the assistant made a
  second. Only the assistant makes it now.
- **Added:** the Team assistant works with about 100 connected apps. It looks up the right call first, and an @ with an
  app's name in a message sends it to that app. The chat shows which app was used.
- **Added:** connecting an app in the Team assistant asks "What do you use it for?". The app's page shows what everyone, a
  team and a person say about it, and what LittleDB's reviewer learned waits there for a yes. Saving it needs a LittleDB
  from 1 January 2027 or later.
- **Fixed:** the buttons of a long form in the Team assistant stay in view.

## [0.2.0-alpha.53] - 2027-01-01

### Little Stack Create

- **Added:** each page of the Team assistant can be installed as an app on an iPad, a phone or a computer, with its own
  icon and window: "Install as an app" in the page's menu (⋯). Whoever may open the page can install it.
- **Added:** a page can notify people on their devices. Ask for "a page that notifies me when a server is down". A
  function of the page decides, so it costs no model call, and each person switches it on for themselves on each device.
  An iPad and an iPhone show notifications only from an installed page. For an iPad, the app needs an https address: see
  "On an iPad or a phone" in the template's README. An app you already made needs `npm run deploy` with the new code.
- **Added:** pages and documents of the Team assistant have a sharing list of their own: single people, whole teams, or
  everyone. A page can be shared with people who don't have the assistant that made it. They get only the page, not the
  assistant, its chats or its memory. What was shared before stays shared: updating adds a migration.
- **Changed:** what a page of the Team assistant does by itself is in the page's menu (⋯) and no longer under the page: when
  it runs, whether it may wake the assistant, and what it reads. Everyone who can open the page has that menu. When the
  last run failed, its button has a red dot.
- **Fixed:** what the Team assistant sees when it looks at a document. In a large sheet, each picture after the first showed
  the wrong rows or columns. The last column of a sheet could be cut off. Of a long Word document it found only the first
  page. In alpha.52 it can therefore describe such a document wrongly, or repair what was not broken.

## [0.2.0-alpha.52] - 2026-12-31

### LittleDB client

- **Added:** a tool in a website's page can show the model pictures. Return `toolContent([...])`, from
  `@little-stack/littledb/agents/client`, from its `run`. A LittleDB from before this gives the model the same in words.

### Little Stack Create

- **Breaking:** a function with `perPerson` and a `store` has one database for all. It writes there only as the person who
  made it; for others it reads. Before, each person had a database of their own, and those are no longer read.
- **Added:** Markdown in the Team assistant draws flowcharts and charts. A `mermaid` block is a flowchart or another
  diagram, in documents and in the assistant's answers. A `little-ui` block is a chart with its numbers in it. People
  add both from the menu Insert, and the assistant learns of a mistake in a drawing at once and corrects it.
- **Added:** the Team assistant sees what it makes. After it made or changed a document, a page, a chart or a game, it
  gets pictures of it from the person's browser, and corrects what is wrong, such as a column that is cut off. It can
  look at anything that this person may open. It needs a model that takes pictures in a tool's result, such as Claude.
- **Added:** pages of the Team assistant know who looks at them. `useQuery("me", {})` gives a page the name, email, team
  and role of the person who is signed in, and a function with `perPerson` gets them as `viewer`. It runs in the app and
  answers with what that person may see, so "everyone sees their own target, admins see all" holds for the data too, not
  only for what the page draws. The assistant tries such a function as an admin, a member and somebody of another team
  before it uses it.
- **Added:** the Team assistant knows who it works with, from their sign-in, in a chat of their own.
- **Changed:** only the person who made a function with `perPerson` can see its code, since the code can hold what others
  may not see.
- **Changed:** the assistant can write functions also while `network.ts` has no addresses.
- **Fixed:** a page of the Team assistant can run a function that has no `turn`. It got "The input does not fit".

## [0.2.0-alpha.51] - 2026-12-31

### LittleDB client

- **Fixed:** `littledb model-connections --help` lists `add`, `key`, `test`, `models` and `remove`, where it showed
  only `list` and `presets`.

### Little Stack Create

- **Changed:** the Word, Excel, PowerPoint, PDF and Markdown editors of the Team assistant look like the rest of the app.
  Each has one row of tools with the same parts in the same order, and the app's own menus, dialogs, words and colors.
  A page stays white in the dark.
- **Changed:** what the Team assistant makes looks like the app too: black titles, tables with thin lines, Arial, and
  charts in the colors of the app's own charts. Documents that exist already stay as they are.
- **Fixed:** the Team assistant's Word editor shows charts, where it had an empty box, and people can add one.
- **Fixed:** in a document of the Team assistant, the cursor of somebody who left right after opening the page no longer
  stays there.
- **Changed:** the Team assistant's apps (MCP servers) have a page of their own, Apps, in the menu below Skills. The
  Skills page keeps only skills. Who can use an app and whose sign-in it runs on stay the same.
- **Changed:** an app's sign-in in the Team assistant goes back to `/apps`. The old address `/skills?failed=…` is gone.

## [0.2.0-alpha.50] - 2026-12-31

### Little Harness

- **Fixed:** a Gemini model takes a tool whose input can be any value, such as `z.json()`. Google refused the whole
  request before. `const` in a tool's or an answer's schema reaches Gemini as an `enum`, because it ignores `const`.
- **Changed:** `little-harness` and Create offer current Gemini and Fireworks AI models. The Fireworks models that they
  offered before are gone from Fireworks' own list.

### Little Workflow

- **Added:** prices for `google/gemini-4-hydrogen`, `google/gemini-3.8-flash` (as they are from 1 January 2027) and
  `google/gemini-3.5-flash-lite`.

### LittleDB client

- **Added:** `littledb model-connections add`, `key`, `test`, `models` and `remove` do what the Model providers page does,
  with a management key. `add vertex --key-file <service account JSON> --location <place>` adds Google Vertex AI.

### Little Stack Create

- **Changed:** the Team assistant's README says how to run it on Google Gemini, Vertex AI or Fireworks AI.

## [0.2.0-alpha.49] - 2026-12-31

### Little Harness

- **Changed:** a turn asks all its MCP servers at once for their tools, instead of one after the
  other. An HTTP or SSE server that takes more than 30 seconds is left out of that turn.
- **Fixed:** an MCP tool whose name no model can call, such as `issues.search`, or one with more
  than 64 characters, no longer fails the turn. The model gets the closest usable name.
- **Added:** an `mcp.auth` resolver can put a `ref` into `connect`. It comes back in the answer of
  `connect_<server id>`, so that the app knows which sign-in to start.

### LittleDB client

- **Breaking:** a user deletion's `operation` has no `legacyDeleteTokensClosedAt` any more, and a refusal is never
  `legacy_delete_tokens_closed`. LittleDB takes only delete tokens that name their operation.
- **Breaking:** select memory copies with `groups` (`MemoryGroups`) and repeat
  `--group name=value` in the CLI. Replace the old `org` and `keys` selectors
  in management, person, handler and forget calls. A copy with no groups uses
  `{}`. This needs a LittleDB from 31 December 2026 or later.
- **Added:** `additions` gives rules, skills and MCP servers to chats by their groups or
  person: `list`, `get`, `create`, `update`, `approve`, `remove` and, for MCP
  servers, `servers`, `signIn`, `finishSignIn`, `signOut` and `test`. The same is
  in `littledb additions`. LittleDB keeps the sign-ins, and the client never
  returns one.
- **Added:** `memory.manage().layers()` also says which groups a layer is shared `across`.
- **Changed:** cached snapshots use every supplied group. An existing org-only partition
  still opens for that exact org. Chat layer loads keep their signed keys.
- **Added:** `agent.stopChat(chatId, messageId, { shown, steer })`. With `shown`, the number of characters that the page
  shows, the chat keeps no more of a stopped reply; `stop()` of `agent.chat()` sends it by itself. With `steer` the user
  writes more to their question. Without it the agent hears that they gave the question up, and leaves it. Both need a
  LittleDB from 31 December 2026 or later.
- **Added:** `littledb groups adopt <name> <value>` gives everything that an app saved before it signed a group to one
  value of it: memory with its history, and shared workflows. An admin says yes in the browser, once.
- **Added:** `littledb reviews start <agent>` starts a review of the chats of one customer, team or person, such as
  `--group customer=acme`, or of the agent they all use with `--shared`, with `--focus` and `--max-cost` as in the app.
  `littledb reviews list`, `show` and `stop` follow it. `show` lists the rules and skills that a review wrote, what goes
  wrong, what only these people want, and for whom a narrower review is worth it, with the command that starts it.
- **Added:** `littledb additions tries` and `try` show a proposed rule or skill on the chats that led to it: each answer
  before, and with it. `littledb groups open` and `close` ask an owner, in the browser, to let reviews of the shared
  agent read the developer's own or a made-up company's chats. `littledb settings set personal-additions live|ask` says
  whether a rule for one person works at once or waits for a yes. These need a LittleDB from 31 December 2026 or later.

### Little Stack Create

- **Added:** a Skills page in the Team assistant. A person writes how they want something done, for themselves, their
  team or a shared assistant, and an admin for the whole company. What LittleDB's reviewer learned for a team waits there
  for a yes. The app signs `company` with every chat, one group for everybody who uses it, and `team`.
  In an app that exists already, `npm run deploy` asks an admin in the browser to give the memory from before to this
  company. It needs the new `connect.ts`. Do it before anyone uses the new version, because what they save there stays.
- **Fixed:** the Team assistant (`--template assistant`) keeps a message when Stop comes right after it. Before, it could
  be gone after a reload.
- **Fixed:** the Team assistant leaves a stopped question alone, and a reload shows the answer as it was at the Stop. "While
  you were away" no longer stands above it. An app that exists already needs the changes in `lib/assistant.ts`,
  `lib/local.ts`, `lib/local-agent.ts` and `lib/local-files.ts`.
- **Fixed:** the Team assistant (`--template assistant`) knows what day it is, in the person's time zone. It took the
  day from an older answer in the chat, and could write yesterday's date into a letter.
- **Fixed:** `npm run own` in a Team assistant also works when `tsconfig.json` has one entry on each line, as Next.js
  writes it.
- **Changed:** `npm run own`, and the first `npm start` of a Team assistant without the made-up bike shop, tell
  LittleDB to stop learning for everyone from that app's chats. If LittleDB can't be reached, the app prints the
  command for it.

## [0.2.0-alpha.48] - 2026-12-30

### Little Harness

- **Added:** `read_tool_result`, a built-in tool that searches and reads a tool result that was too long to show
  whole. Every agent with tools has it, also without bash and in sub-agents. An app tool can't use this name.
- **Breaking:** a tool result goes to a file from 64 KB on, not 16 KB, measured on text or compact JSON. The model
  sees `start` and `end`, 2,000 characters each, in place of `preview`; `toolResultSpooling.previewBytes` sets both.
- **Fixed:** the local host no longer follows a link in `/session` or `/artifacts` out of the session's folders.
- **Added:** a chat takes any kind of file. A file that no model reads, such as a zip, is kept in `/session/user-input/`,
  and the model is told its path, so the agent opens it in its shell.
- **Added:** `unzip` in the built-in shell (`justBashSandbox()`): `-l`, `-p`, `-o`, `-n`, `-j`, `-q`, `-d` and `-x`. A
  sandbox of your own gets the same command from `unzipCommand()`.
- **Changed:** the server takes messages of up to 150 MB instead of 10 MB, so that a large file fits.
- **Added:** a trigger's check can call MCP tools that only read: those marked with `tools.effects`, or marked by a
  server with `tools.trustToolAnnotations: true`. On LittleDB this needs the next version of managed agents.
- **Fixed:** `set_trigger` explains `fire`. With `edge`, the default, a check that looks for something new woke the
  model only for the first of two checks in a row with news. Such a check needs `every`.

### LittleDB client

- **Added:** `littledb agents` commands and the chat transport send any kind of file, up to 100 MB each. Only pictures
  and PDFs count towards the size of one message, because the model reads those whole.
- **Added:** `littledb credits` shows how much a project's stored files take, and what they cost this month, on a LittleDB
  that charges for them.

### Little Stack Create

- **Added:** the Team assistant (`--template assistant`) opens Word, Excel, PowerPoint, PDF, Markdown and picture files
  as documents. People change them in the app, several at the same time, share them and go back to earlier versions. PDFs
  can be filled in, marked and signed with a picture of a signature. The assistant reads, makes and changes the same files
  with the new tools `find_documents`, `read_document`, `make_document`, `change_document` and `keep_file`. What it writes
  arrives a paragraph, a table or a slide at a time. The files are in the data folder, or in storage that speaks S3
  (`FILES_S3`). This adds a table to the database and the editors to the dependencies, about a gigabyte in `node_modules`.
- **Added:** `npm run own -- "Your company"` makes the Team assistant (`--template assistant`) your company's own. It
  replaces the made-up bike shop with the smallest version of the same files and leaves no trace of it. After that, what
  the assistant knows of your systems is in `agents/assistant/company.ts`, the words on the pages in `lib/company.ts` and
  the data in `lib/company-data.ts`.
- **Changed:** in the Team assistant, tool calls now prove their person with SHA-384, so deploy the assistant and the
  app together.
- **Added:** `MAIL_URL` turns on email in the Team assistant: a service of yours gets each invitation, password link and
  reminder as a POST. The invitation's dialog says whether its email went out, and still has the link.
- **Breaking:** in the Team assistant, `agents/assistant/calendar.ts` is now `app-tools.ts` with the contracts in
  `contracts.ts`, `world/company` is now `company`, and the table `order_note` is now `allowed`, one table for every
  change that a person allows. `POST /api/allow` replaces `/api/order-notes`. A migration keeps the old notes.
- **Changed:** people can give the Team assistant (`--template assistant`) any kind of file, up to 100 MB on LittleDB.
  It opens the ones that no model reads, such as a zip, in its shell.
- **Changed:** the Team assistant's checks can call the app's own MCP tools that only read. Its instructions say how to
  watch for something new, so that two checks in a row with news both reach the person.

## [0.2.0-alpha.47] - 2026-12-30

### Little Harness

- **Changed:** a `js-exec` script can rely on the tools it calls. Its input is checked against the tool's schema, it gets
  a long result whole instead of the shortened one, and calls it starts together run together, up to
  `maxConcurrentToolCalls`. That limit now counts a script's and a workflow's own calls. Agents are told when one script
  is better than many calls.
- **Fixed:** a tool that a script or a plan calls gets the conversation in `messages`, as when the model calls it.
- **Changed:** a tool with `needsApproval` is not offered to scripts, also when it is a function that may say no. A
  script that calls it gets an error that says to call it directly.
- **Fixed:** with `tieredSandbox()`, a command whose script had called a tool could run a second time on the next tier,
  and the tool with it.
- **Fixed:** `run_ad_hoc_plan` works with Claude, which sends some of a plan's fields as JSON text. A plan no longer stops
  after eight steps.

### LittleDB client

- **Added:** `littledb groups` lists the groups that your app signs, such as a customer or a team, and says for each one
  whether it keeps things apart or only sorts, and what it is always inside.
- **Changed:** what one group's chats save in a memory layer stays with that group, also in a layer that doesn't have
  the group as a key. A layer's `across` names the groups that it is shared across. An agent can use any number of
  layers.
- **Changed:** a workflow that a user shares with `"everyone"` or with a team stays with the people who have the same
  groups. `shareWorkflow` takes `across`, such as `["team"]`, to reach every team of the user's customer.
- **Changed:** a trace shows the tools that a script called below the command that ran it.

### Little Stack Create

- **Changed:** a workflow that a person of the Team assistant shares with everyone says that it is for every team.
- **Changed:** the Team assistant (`--template assistant`) runs a tool over a list with one script instead of many calls.

## [0.2.0-alpha.46] - 2026-12-30

### LittleDB client

- **Added:** `agent.stopChat(chatId, messageId?)` ends a chat's reply at once, for every page that reads it. Call it
  beside `stop()` of `useChat`, which on its own lets the agent work on for ten seconds.
- **Changed:** `stop()` of `agent.chat()` ends the reply at once.

### Little Stack Create

- **Added:** the Team assistant (`--template assistant`) shows a live to-do list for a longer job. It writes the steps
  down with the new tool `write_todos` before it begins, and the page ticks them off in place while it works. An app that
  exists already needs the new tool, `app/(app)/todos.tsx`, and the changes in `lib/entries.ts`, `app/(app)/messages.tsx`,
  `app/(app)/group-line.tsx`, `app/globals.css` and `agents/assistant/instructions.ts`.
- **Added:** the Team assistant (`--template assistant`) takes a message while it answers. What it thinks or writes ends
  at once, and it goes on from the new words. A tool that runs, or helpers at work, finish first: the message waits as
  "Up next" with a "Send now" button. The same works in a helper's conversation. Stop gives a waiting message, with its
  files, back to the message box.
- **Fixed:** Stop in the Team assistant stopped the page and not the model, which wrote on for ten seconds, and the text
  was there after a reload. Helpers ran on as well. Stop now ends the answer and its helpers at once. This needs a
  LittleDB from 30 December 2026 or later. An older one still takes up to ten seconds.

## [0.2.0-alpha.45] - 2026-12-30

### LittleDB client

- **Added:** `littledb fix "<what's wrong>" --agent <slug>` asks Ask LittleDB for a fix and prints the link where you
  mark replies and start it. `littledb fix list`, `status`, `check` and `review` follow it from the terminal.

### Little Stack Create

- **Added:** the Team assistant searches the public web and reads pages there, with links to where its answers come
  from. The chat shows the words it searched for. Parallel does the search, and needs no account for it. A picture
  from the web in an answer is a link now, so nothing is loaded before the person opens it.
- **Added:** people can give the Team assistant (`--template assistant`) files: pictures, PDFs, tables and text, and Word
  files, spreadsheets and slides where LittleDB converts them. They pick, drop or paste them, and a phone offers its
  camera. The conversation shows the files again.
- **Fixed:** with a model of your own and without LittleDB, the Team assistant knew only the last message. It now reads
  the whole conversation.
- **Fixed:** a dialog in a page of the Team assistant (`--template assistant`) dimmed or blurred the whole window. It now
  covers only the page, and the conversation beside it stays as it is. The same goes for Share and Delete of a page, and
  for a dialog of a view in a conversation, which covers only the conversation. In a browser without CSS anchor
  positioning, a dialog that the assistant drew still covers the window.

## [0.2.0-alpha.44] - 2026-12-30

### LittleDB client

- **Changed:** `littledb deploy` sends an agent's source files eight at a time. The first deployment of the Team
  assistant to a new project took 14 to 20 seconds instead of 40.

## [0.2.0-alpha.43] - 2026-12-30

### Little Stack Create

- **Added:** the Team assistant (`--template assistant`) can make what little-ui can: 3D games, simulations and drawing
  tools, street maps, and views in colors that a person asks for. A game runs in a locked frame that `app/frame/route.ts`
  serves, and a map gets its streets from OpenFreeMap. An app that exists already needs `@little-ui/frame-web`.
- **Added:** a page, or a view in a conversation of the Team assistant, can fill the whole screen, and people pull the
  edge of the panel beside a conversation to resize it. The browser keeps the width.

## [0.2.0-alpha.42] - 2026-12-30

### Little Stack Create

- **Added:** a view that the Team assistant (`--template assistant`) draws appears piece by piece while the model writes
  it, and each part fades in. Before, a large view stayed empty for the first seconds. The template uses little-ui
  0.1.0-alpha.2.
- **Added:** a page of the Team assistant can keep a history and work while nobody has it open. The assistant gives the
  page's function a small SQLite database of its own and a schedule, such as every minute or weekdays at 9. The app runs
  it without the model. The page's owner stops it under the page or in Watching. An app that exists already needs the new
  migration: `npm run dev` and `npm start` apply it.

## [0.2.0-alpha.41] - 2026-12-30

### LittleDB client

- **Added:** `db.spend()` and `littledb spend` add up what your hosted agents cost, by any
  combination of the groups that you sign, and by user, agent, model and purpose. Each
  combination has a fixed `key`, such as `org=acme&user=ada`. The command prints a
  table, CSV or JSON.
- **Breaking:** `signUserToken`, `shareWorkflow` and Python's `sign_user_token` take `groups`
  instead of `keys`, and refuse `keys`. The names `user`, `model` and `purpose` are taken now, as `person`, `agent` and
  `scope` already were. `littledb test-user` takes `--groups` instead of `--keys`.
- **Breaking:** `littledb budgets --by-day` shows LittleDB's own cost for each day. It was
  `littledb spend --by-day`.
- **Added:** `littledb login --guide pebble --project <slug> --name <project name> --app <local address> --save-to <file>`
  signs in for a template: one approval makes the project, begins the template's guide and saves the app's key. It needs
  a LittleDB that knows guides.
- **Added:** `littledb checks apply --no-approval` leaves the expected answers for a person to confirm in LittleDB.
- **Changed:** `littledb checks apply` works with the terminal's own sign-in, without `LITTLEDB_API_KEY`.
- **Added:** `runPractice({ onProgress })` hears after each session how many are finished.

### Little Stack Create

- **Added:** the first `npm start` of the Team assistant (`--template assistant`) begins a guide of 12 steps. It takes
  you through LittleDB and the app in turns, from the first question to the first fix that you decide about. It needs
  one approval in the browser, which also makes the project and the app's key. `npm start` brings the 35 questions with
  known answers too. Skip the guide at any time, and go on from the menu under your name.
- **Added:** `agents/assistant/policy.md` in the Team assistant holds the company's own rules, such as what counts as a
  sale. LittleDB's reviewer goes by them when it writes a fix. The assistant doesn't get the file.
- **Fixed:** the sign-in page of the Team assistant (`--template assistant`) was slow on a computer without a strong
  graphics card. Its moving picture used a whole processor core. It looks the same and now takes about a sixth of that,
  typing no longer waits for it, and the page is a tenth of its size. The sequence after the sign-in is smooth too.
- **Changed:** the Team assistant writes a view in short parts, so people see its first part while it writes the rest.

## [0.2.0-alpha.40] - 2026-12-30

### Little Stack Create

- **Added:** in the Team assistant (`--template assistant`), a page can read your own servers by itself, such as a
  dashboard of a vLLM or SGLang server. List the addresses in `agents/assistant/network.ts`. The assistant can then read
  them with its shell, and write functions for its pages. A function runs in the app at most every 5 seconds, without
  the assistant, and only reads.
- **Added:** a page of the Team assistant can wake the assistant. A button in it writes a question for the person to
  send, and a switch under it lets it tell the person when something is wrong, at most once an hour.
- **Fixed:** an open conversation of the Team assistant always says why the assistant wrote on its own. The line above
  the answer was missing when a watch began in the moment that the page loaded the conversation.

## [0.2.0-alpha.39] - 2026-12-29

### Little Harness

- **Added:** `createHarness({ sendReasoning })` decides whether the UI message stream has the model's reasoning. A
  call's own `uiMessageStream.sendReasoning` wins, and without either nothing changes. An agent that LittleDB hosts
  sends its page no reasoning unless this is `true`.

### Little Stack Create

- **Added:** the Team assistant (`--template assistant`) shows what the model thinks, as it comes, and then folds it
  into "Thought for 5s". It does so in every chat, in helpers and in group chats, where everyone in the group sees it.
  `sendReasoning` in `agents/assistant/agent.ts` turns it off.

## [0.2.0-alpha.38] - 2026-12-29

### Little Stack Create

- **Fixed:** `pnpm create @little-stack@alpha my-app -- --template node` stopped with "Unknown create option: --". npm
  removes the `--` and pnpm passes it on. Both forms work now.
- **Fixed:** in a project from a use-case template, `pnpm install` and `pnpm add` ended with `ERR_PNPM_IGNORED_BUILDS` in
  pnpm 11 and later, although everything was installed. A new project gets `strictDepBuilds: false` in
  `pnpm-workspace.yaml`. The same build scripts are skipped as before.
- **Changed:** the command ends with the version it used. pnpm 11 and later leaves out releases that are less than a day
  old, so `@alpha` can give you an earlier one there. Name the version to get the newest.

## [0.2.0-alpha.37] - 2026-12-29

### LittleDB CLI

- `littledb views issues` says which issues wait for the daily check of a shared memory or for a person, and `--for`
  shows only those: `littledb views issues --for person`. The rest wait for the agent reviewer.

### Little Stack Create

- **Fixed:** in the Team assistant (`--template assistant`), a shared assistant refused a reminder that depends on something
  it may learn later. With a LittleDB key, the app tells the reminder what the assistant knows by then, so it can be
  promised now.
- **Fixed:** in the Team assistant, a reminder that comes a single time was shown as "Every 2 minutes", and the line under
  a saved memory could say "What was just said" instead of the memory.
- **Fixed:** the first sign-up in the Team assistant could show Next's red "1 Issue" badge with
  `npm start` and `npm run dev`. The app now fades in without that error.
- **Fixed:** in the Team assistant, `npm start` failed at "Say hello to it" every time after a first try without a model
  key, also once the project had a working model. Each try is a new conversation now.
- **Fixed:** the Team assistant didn't start when LittleDB's address begins with `http://`.

## [0.2.0-alpha.36] - 2026-12-29

### LittleDB CLI

- `littledb --help` starts with the commands to use first and lists the rest in groups.
  `littledb <command> --help` shows only the lines of that command.

### Little Stack Create

- **Fixed:** in the Team assistant, Undo under a shared memory that the assistant changed brings back what it said before.
  Before, it deleted that memory for everyone.
- The Team assistant's README starts with `npm run dev`, which needs no LittleDB account, and shows how to use a model of
  your own.
- The Team assistant's page for an assistant that isn't connected yet names `npm run connect` instead of four older
  commands. Two of its tests no longer fail by chance on a busy computer.

### Docs

- Each package's npm README is its own README from the repository. The Harness and Workflow READMEs on npm still said
  to install alpha.6.

## [0.2.0-alpha.35] - 2026-12-29

### LittleDB client

- **Added:** `db.logUserAction("Undid a saved memory", { message, metadata: { memoryId } })` tells LittleDB's reviewer what
  someone did in your app after a reply. It is never a complaint. With `sessionId` and `userId` it is about the whole
  chat. A browser sends `{ messageId, action, metadata }` through `db.feedbackHandler`. Python has `log_user_action`.
  It needs a LittleDB service that takes user actions. An older one refuses the call: `onError` hears about it, and
  your app carries on.
- **Added:** a note from `db.memory.manage()` has the `traceId` of the reply that last changed it.

### Little Stack Create

- **Breaking:** in the Team assistant (`--template assistant`), topics are gone. A person has one conversation with each
  assistant, and it never ends. The table `main_chat` becomes `talk`, and the app moves its rows when it starts. Old
  topics can still be read.
- People make assistants that they share with others, by name or with their whole team. Each person's conversation stays
  their own, and what the assistant remembers is for all of them. It shows what others taught it since the person's last
  visit.
- Everyone who reads a team's or a shared assistant's memory can update it, or only the people somebody picked. The
  Memory page and the assistant's form set this. The people picker finds colleagues by name or team.
- The Team assistant has group chats: several people write to each other, reply to one message, and tag a shared assistant
  to ask it. Everyone there sees the answer while it is written. The assistant knows the chat and its own memory, and
  nobody's private conversation. The app holds the messages, in new tables that it makes when it starts.
- In the Team assistant, Undo and "Only for me" under a shared memory, and what a person forgets on the Memory page, reach
  LittleDB's reviewer through `db.logUserAction`. The app never sends what the memory said.
- The app says "memory" where it said "note".
- **Fixed:** in the Team assistant, every memory that a shared assistant saves shows its "Remembered for everyone" card
  with Undo. Before, a memory written with `printf` or from a shell variable showed none.
- **Fixed:** a reminder in a shared assistant that can't open the assistant's memory says so. Before, it said that it
  didn't know something it had been told.
- **Known issue:** in the Team assistant, Undo under a shared memory that the assistant changed deletes that memory for
  everyone, instead of bringing back what it said before. Until a fix ships, don't use Undo on a changed shared memory.

## [0.2.0-alpha.34] - 2026-12-28

### LittleDB client

- `db.check()` works with a key "For an app". It asks for `resolve` in place of `read`, so a key that can't
  read chats passes. `testLittleDB()` answers `POST /v1/resolve/batch` too.
- When nothing answers at a local address, the client and the CLI say so. Before, they gave advice about a
  company proxy.

### LittleDB CLI

- `littledb keys create <name> --save-to .env.local` makes a key for an app and writes it with LittleDB's
  address to the file, without printing it. The key sends runs and gets the live version, and it can't read
  chats. `littledb keys list --project <slug>` shows the project's keys. An owner's or admin's sign-in may do
  this, on a LittleDB from 28 December or later.

## [0.2.0-alpha.33] - 2026-12-28

### LittleDB CLI

- `littledb questions list|answer|dismiss`: when a fix depends on a business rule that nobody wrote down,
  LittleDB's reviewer asks you. Your answer joins the agent's rules. It needs a LittleDB that has `GET /v1/questions`.
- `littledb policy set --instructions` prints the answers to such questions that the new text no longer has.
- A deploy to production says so when LittleDB's reviewer reads the agent's `policy.md`.
- `littledb listen` no longer prints the two questions an MCP client asks that the server is expected to
  answer no: a GET for a stream of server messages (405) and `server/discover` for a newer protocol (400).
  Any other 400 or 405 is still printed.

### Starter templates

- `npm create` with `--littledb` or `--agent` says at the end where your written rules go: `policy.md` in the
  agent's folder.
- The assistant template's `npm start` runs `littledb listen` beside the app. The calendar tool and the app's own MCP
  server work on a laptop with no tunnel. `npm run deploy` deploys your changes to the assistant. For an app made
  earlier, `npm run connect` gives the assistant the address.

## [0.2.0-alpha.32] - 2026-12-28

### LittleDB client

- `littledb gates set latency none` takes away the limit on how much slower a change may make an
  agent's answers. New projects start without that limit. It needs a LittleDB server with that default.
  `littledb gates set cost none` leaves the cost to each agent's own budget.
- `littledb agents settings <agent>` lists what an agent runs with, what each setting is for and who
  changes it. `--budget <usd>` sets what an answer may cost on average, `--max-steps <n>` how many steps
  it may take.
- **Breaking:** `littledb limits` no longer takes `--max-steps`. Use
  `littledb agents settings <agent> --max-steps <n>`.
- `littledb budgets` shows what a project's tests, reviews and judges cost this month, and sets their budgets.

## [0.2.0-alpha.31] - 2026-12-28

### LittleDB client

- People can share an agent's memory with their own coding agents, such as Claude Code and Codex.
  `db.memory.forPerson()` opens the layers for one signed-in person, and `addMemoryTools` from
  `@little-stack/littledb/mcp` puts them on your app's MCP server. A save is refused when somebody else
  changed the note in between. It needs a LittleDB that does this.

### Starter templates

- The assistant template's calendar tool stays out until LittleDB knows the app's address. On a laptop, "Get me
  ready for Monday's meeting" stopped there. The assistant now also goes on with its other sources when one fails.

## [0.2.0-alpha.30] - 2026-12-28

### LittleDB client

- `littledb listen --agent <name> --path <route>` lets a hosted agent call an app on your computer,
  with no tunnel. The CLI holds a connection to LittleDB, and LittleDB's calls to the app (MCP, the
  agent's own fetch, the params refresh route, turn callbacks) come over it to `--forward`
  (`http://localhost:3000` by default). Deploy with the address that `--print-address` gives. Only
  the routes named with `--path` can be called, only by that agent and branch, and only while your
  own terminal sign-in still has deploy access. Needs the LittleDB service that has `littledb listen`.

### Starter templates

- The assistant template's Workflows page shows a longer text in a step's result as Markdown, as the
  chat does, so a workflow's written report reads as a report. On a phone the result keeps the width
  of the screen.

## [0.2.0-alpha.29] - 2026-12-28

### Little Workflow

- A workflow written as code can use the agent's own AI SDK tools as they are. `defineWorkflow` now
  prepares them as `workflowTools` does, so a tool whose input has a default or a date format works.
- A workflow tool gives the model its whole output. Before, it stopped after 4,096 characters and pointed
  to a run record that the model couldn't read. A result over the harness's limit for a tool result still
  goes to a file.
- Fixed: on Cloudflare a workflow in the agent's folder failed with "Code generation from strings
  disallowed for this context" once it checked a step's result.

### LittleDB client

- A workflow from `agent.workflows` with `builtIn: true` is a file in the agent's `workflows/` folder, so everyone
  who talks with the agent has it. It needs a LittleDB that lists them.
- An agent that LittleDB runs now uses LittleDB's copy of `@little-stack/workflow` and `just-bash`, as it
  does for `@little-stack/harness`. Its deployed code is smaller (0.4 MB instead of 3.1 for the assistant
  template), and LittleDB's reviewer can change it. Before, LittleDB couldn't build such an agent again.
  Deploy the agent once more for it.
- `littledb deploy` says when LittleDB can't repeat the build, because its reviewer then can't change the code.

### Starter templates

- The assistant template now allows a person 60 turns a minute when it deploys the first time, because
  each helper is a turn. A helper that couldn't answer has a "Try again" in its own conversation.

## [0.2.0-alpha.28] - 2026-12-28

### Little Harness

- A registry for workflows that an agent makes can say that nobody reviews them: `reviews: false`.
  The agent then tells the person that a workflow is ready, not that it waits for approval.
- When every MCP server of a turn has no `auth`, a server left out of the turn now gets the warning
  `mcp_server_unavailable` and the event `harness.mcp.server_unavailable` too. In alpha.26 and alpha.27
  such a server was left out with neither, so nothing said why its tools were missing.

### Little Workflow

- A host whose sessions don't share one store can keep the steps of a workflow that an agent
  defined: `runForHarness` takes `keptPlan`, with `load` and `save`. The first run plans, and later
  runs in any session take the same steps, until a tool, a model or the shape of the input changes.

### LittleDB client

- `db.aiSDK` resolves the version for a reply and traces model calls, local tools and usage
  in apps using AI SDK 6 or 7. Content follows the client's capture and redaction settings.
  The AI SDK remains an optional peer. See [the recipe](recipes/connect-ai-sdk/README.md).
- `caseMessages` reads the messages of a test case, also of a real chat that LittleDB recorded.
  The connection recipes failed on such a chat, and now use it.
- `agent.workflows` lists, opens and removes the workflows that a managed agent made for the
  signed-in user, with their steps and that user's own runs.
- `shareWorkflow` in `@little-stack/littledb/agents/server` lets a user share one with everyone, with
  the people who have the same keys, or with other agents of the project. `signUserToken` and Python's
  `sign_user_token` take `use: "share"` for it.

### Starter templates

- The assistant template has a Workflows page: the steps of each workflow, what they got and gave in the
  person's runs, and who else can run it. It needs an assistant that LittleDB runs.
- The assistant template's sign-in picture breathes, and after a sign-in it opens into the app with a
  view transition. With reduced motion the app opens at once.

## [0.2.0-alpha.27] - 2026-12-27

### Little Harness

- **Breaking:** a turn that an older alpha stopped halfway, or left waiting for an approval, may ask
  the model again where it used to go on from its recorded answers. Only recordings with the current
  request and tool-call hashes are read.

### Little Workflow

- **Breaking:** Harness events are read only by their current names, such as `harness.session.started`.
  Run histories that hold the first alphas' names, such as `HarnessSessionStarted`, lose those lines.

### LittleDB client

- **Breaking:** this version needs a LittleDB from the same time. It no longer fills in what an older
  one leaves out: whether a memory layer's changes wait for a person, and an eval run's `tools` and
  `attempt`. Older versions of LittleDB fail with an error.
- **Breaking:** `db.memory.handler` needs `space` to forget one file (`DELETE ?space=me&path=...`), and
  its answer has no `description` for a space.
- **Breaking:** a schedule in `AgentManifest` is always a `ScheduleSpec`, and `ScheduleStatus` has no
  `null` in `cron`, `timezone`, `session`, `catchUp` and `kind`.

### LittleDB CLI

- **Breaking:** `agents sub-agent`, `agents sub-agent-sources`, `agents sub-agent-evidence` and the
  `--version` of `agents sub-agents` are removed. They showed named sub-agents that a saved version
  held, and versions don't hold any more. `agents sub-agent-runs` and `traces sub-agents` stay.
- **Breaking:** the CLI no longer reads `~/.config/littledb/agents.json` and `LITTLEDB_AGENTS_KEY`.
  Sign in with `littledb login`, or pass `--key`.

## [0.2.0-alpha.26] - 2026-12-27

### Little Harness

- The harness opens a trigger's check file on macOS again. It asked for `O_NOFOLLOW` and
  `O_NOFOLLOW_ANY` together, which macOS refuses with `EINVAL`, so tests, `dev` and deploys
  failed on a Mac.
- An MCP server can declare `auth: { agent: ... }` or `auth: { user: "oauth" }` without an `mcp.auth`
  resolver. `createHarness` checks the declaration only, and a turn that connects without a resolver
  fails with an error naming the server. A managed agent on LittleDB, which refuses a resolver and
  supplies its own, can now use a shared key from its secrets.
- An MCP server that can't list its tools is left out of that turn, and the turn goes on with the others. It
  gets the warning `mcp_server_unavailable` and the event `harness.mcp.server_unavailable`, whose reason says
  whether the server answered with an HTTP status or could not be reached. Before, a server with no `auth`
  that was down, or that answered 403 or 500, failed the whole turn. A stopped turn and a configuration
  mistake still fail.
- A workflow's model step works on OpenAI with any output schema. OpenAI refused one with
  an object that doesn't say `additionalProperties: false`, or with an optional property.
- A Persistent Dir of your own at `/persistent/dynamic-plans` takes the place of the
  shared one, so an app can keep the workflows and plans of each person apart.
- The tool of a workflow that an agent made has the workflow's id as its title, so a page
  can name it while it runs.

### Little Workflow

- Workflows that an agent makes with `define_workflow`, and its one-shot plans, can use
  its ordinary tools. A tool whose input schema was written with Zod, or uses a default,
  a pattern, a format or another keyword that a workflow doesn't support, was refused.
  The planner now sees those rules in the description, and the tool's own schema checks
  each call and fills in its defaults. A step gets the JSON that the model would read, so
  a tool that returns a `Date` or an imported JSON file works too. The same goes for the
  schemas that the agent writes for the workflow itself.
- A model step that gives the same wrong output twice gets its next attempt. The run used
  to end with an append key conflict.
- With a policy that names tools, a model step is told that earlier steps called them. A
  careful model refused such a step, because it had no tools itself.

### Starter templates

- **Team assistant:** `npm start` signs in to LittleDB in the browser the first time, makes a
  project, deploys the assistant with its three memory layers, allows the app's address and
  writes `.env.local`. After that it only starts the app. `npm run connect` does the connecting
  part alone. With a public address the assistant uses the app's own MCP server at `/api/mcp`.
- **Team assistant:** the chat looks and moves like Ask LittleDB, in light and dark, and people
  can name and rename their topics.
- **Team assistant:** it can answer with a live chart, table or planner made with little-ui,
  right in the chat. The view reads the app's data as the person who looks. "Save as a page"
  keeps it as a page with versions, which its maker can share with the team or everyone. The
  template now uses five `@little-ui` packages at `0.1.0-alpha.1`.
- **Team assistant:** it can give the parts of a larger job to helpers that work at the
  same time. Each helper has a conversation of its own that the person can open and
  write in, while it works too. The assistant can also turn a job into a workflow and run
  it again later. An answer that a person stops no longer starts again by itself.

## [0.2.0-alpha.25] - 2026-12-27

### Little Harness

- **Breaking:** a saved version no longer holds a whole harness. LittleDB changes the files of the
  agent's folder instead, and the code that ran those versions is gone: `createHarnessSnapshotRegistry`
  with `executionRegistry` and `executionSnapshot`, `createHarnessCodeHooks` with `codeHooks`,
  `codeFlow` and `runPinnedCodeFlow`, `createSubprocessCodeRunner` and
  `createInProcessCodeRunnerForTests`, the `/code-types` entry point, `declaredOutput`, and the
  `harness.snapshot.*` and `harness.code_flow.step` events.

### Little Workflow

- **Breaking:** `createPinnedCodeFlowPlan` and `runPinnedCodeWorkflow` are removed with it.

### LittleDB client

- **Breaking:** `managedHarness({ execution })` and `memory.snapshotAttached()` are removed with it.

### LittleDB CLI

- **Breaking:** `agents code-editing <agent>` takes only `--mode off|propose|automatic`. An owner's
  terminal sign-in sets each mode without an approval page. `agents reviewer-code-rollout`,
  `settings set sub-agent-code` and `settings request-reviewer-format-3` are removed.
- `littledb sites add` no longer picks an agent: LittleDB's own agent edits the site, unless `--agent`
  names one of the project's. A refused request says what LittleDB said.

## [0.2.0-alpha.24] - 2026-12-27

### Little Harness

- `toolContent([...])` lets a tool return text with an image or a PDF, and the
  model sees the file inside the tool's result, in the next step and in later
  turns. The journal, trace, UI stream and saved chat keep only a small JSON
  with each file's type, size and SHA-256. `localHost()` and `virtualHost()`
  keep the bytes in the session's files. Anthropic Messages and OpenAI Responses
  take images and PDFs, DeepSeek takes images; other models get
  `[file not shown to the model: <type>]` unless `toolFileInput` says they take
  files. A hosted LittleDB agent gets that line until LittleDB supports it.

### LittleDB client

- **Breaking:** `dir` replaces `lastKnownFile`, and passing `lastKnownFile` throws. `dir` is a folder
  that keeps the last live versions, and also the runs, scores and feedback LittleDB did not take,
  with what people wrote in them. They are sent later, to the same address and key only. Without
  `dir` nothing is written to disk.
- **Breaking:** `flush()` and `shutdown()` stop waiting once LittleDB has accepted no batch for five
  seconds (`flushTimeoutMs`). The clock starts again only when LittleDB accepts a batch. `shutdown()`
  then drops what is left with a warning, or keeps it in `dir`.
- **Breaking:** a resolve waits two seconds in all before it falls back, not five per request
  (`resolveTimeoutMs`).
- **Breaking:** `littleDBFromEnv()` with a URL but no key runs offline with a warning instead of
  throwing; `db.check()` rejects with `code: "no_key"`.
- With a `dir`, `db.feedback()` may answer `waiting: true`, `db.stats()` counts `saved`, feedback and
  retractions carry a revision, and `db.chats.deleteUser()` sends what waits before it erases.
- An answer that is not LittleDB's, such as a sign-in page, no longer counts as a delivery. The
  client tries again.
- The notice that your code's prompt changed goes to `console.warn`, not to standard output.
- New: `hashUserId(id)` gives one of your user ids a stable form that is not the id itself.
- `testLittleDB()` now stores feedback in `scores` and returns a score for each answer.

### LittleDB CLI

- `littledb models add`, `models rm` and `models limit` work with a terminal sign-in. An owner or admin
  approves each change in their browser. `--reason` says why; `--no-wait` prints the link and exits.
- `littledb sites list | add | set | remove` reads and changes a project's site
  settings. They need a LittleDB with site settings.

## [0.2.0-alpha.23] - 2026-12-26

### Little Harness

- `withMock(tool, mock)` gives an agent tool a stand-in for safe runs.
  `safeToolGate()` calls the mock for a write or unmarked call instead of
  returning the generic test receipt. Reads still run. A sibling
  `<tool>.mock.ts` in an agent folder does the same and wins over `withMock`.
  Every mock on a gate shares one `world` object that starts empty.
  `ToolMock`, `ToolMockContext` and `ToolGateCall.mock` are exported.

### LittleDB client

- `evalToolWorld(run)` from `@little-stack/littledb/harness` gives a managed
  worker the same world the mocks see in a safe run, and `undefined` in a live
  run. LittleDB's hosted safe experiments use the mocks once LittleDB moves to
  this version.
- Bundling an agent folder keeps `.mock.ts` files out of its tool list.

### LittleDB CLI

- `littledb memory` accepts a layer ID or its exact slug from `littledb memory layers`.
- `littledb ask` says why a reply failed when LittleDB gives a reason. `--json` has it in `session.error`.
- `littledb migrate report` keeps a check's last real result when a later run
  skips it. Before, the skip replaced it.
- The `littledb-migrate` skill that `littledb migrate` installs now covers what
  three real migrations needed: install lines for the Harness and LittleDB
  guides, a scripted model for parity replays, what smoke and typecheck need,
  the two stage 4 check commands, and a fresh state for each parity case. The
  preview branch is `migrate` everywhere.

## [0.2.0-alpha.22] - 2026-12-25

### LittleDB CLI

- `littledb lab list | show | set | remove | on | off <agent>` reads and changes
  the scripts and notes that LittleDB's reviews of an agent keep for its next
  review. The agent never reads them.
- `littledb cases list | add | dismiss <agent> <run>` lists runs worth adding as
  test cases. `add` gives the right answer and makes the run a test case,
  `dismiss` says that it is none.
- `littledb agents code-editing <agent> --mode off|propose|automatic` sets Code
  changes for an agent whose code LittleDB changes in its folder.
- `littledb network <agent>` also shows what LittleDB's changes to the agent's
  code asked for and didn't get.
- These need a LittleDB with them. An older one answers "not found".

### Little Stack Create

- The assistant template is ready. Its README tells what a whole run on LittleDB
  looked like: practice, review, experiment and the new version.
- The assistant template tells the assistant the browser's time zone, so
  "tomorrow at 9" means 9 where the person is. Before, it meant 9:00 UTC. When a
  watch breaks, the assistant now says what it was watching and why it stopped.
- The assistant template no longer says that an answer was cut off when you send
  a message while its page still loads. A practice run that breaks off prints
  the command that goes on with it.
- The READMEs of the starter templates install the packages in the first command.

## [0.2.0-alpha.21] - 2026-12-25

### LittleDB client

- A managed agent's reply goes on to its end when the user closes the page. `stop` from `useChat`, `chat.stop()` and an aborted `abortSignal` still end it. Before, both ended it after ten seconds. The LittleDB service needs its matching version.

## [0.2.0-alpha.20] - 2026-12-24

### Little Harness

- A turn that goes on after a restart still knows the shell commands it had started in the background, on hosts with turn-local shell controls. `await_tasks` gives the output of one that had finished, and says when the restart cut one off. It failed with "Shell task was not found in this turn" before.
- A managed host of approved code may give its authority checks as long as the turn has left (`managedAuthority.timeoutMs`, at most 10 seconds before), so that it can ask again after a timeout instead of ending the turn.

### LittleDB CLI

- `checks apply` reads rules evals from `evals/<slug>.json`. It needs a LittleDB
  with rules evals.
- `checks data` applies a `data_rules` check to a JSON file and names each broken
  rule. `checks apply` creates the check from a file, also for rules that compare
  a reply with its request (`"over": "run"`). Both need a LittleDB with data rules.
- `littledb memory layers` lists a project's memory layers, `memory layer publish` publishes a
  draft, and `memory layer attach` and `detach` choose the layers an agent uses.
- `littledb login --key` works without `--project`. The first project you make with
  `littledb projects create` becomes the saved one.
- Refused memory commands say why, for example when a layer keeps separate memory for each person.
- Piping output into a command that stops early, such as `head`, no longer prints a stack trace.

### Little Stack Create

- The `company-data` template runs on `openai/gpt-6.2-sol`, the model new LittleDB
  projects start on.
- In a terminal, `npm create @little-stack@alpha` shows a short plan before it asks to apply the
  changes. `--plan` still prints every file as JSON.

## [0.2.0-alpha.19] - 2026-12-24

### Little Stack Create

- The preview `assistant` template has practice chats, test questions with known
  answers, evals and guardrails. `npm run practice` plays the chats, with or
  without LittleDB. The assistant starts with one mistake for LittleDB to find:
  it counts refunded orders as sales.
- The `assistant` template can email a person what the assistant wrote to them
  after a reminder or a watch. It is off until you send mail in `lib/mail.ts`
  and point LittleDB's turn callback at `/api/assistant-acted`.
- Fixes in the `assistant` template's pages from its first live run: a page
  opened in the middle of an answer shows the rest, a question that ran out of
  time shows one message, a watched answer counts as read when it ends, and a
  new role or team applies from the person's next message.

## [0.2.0-alpha.18] - 2026-12-24

### Little Stack Create

- The preview `assistant` template has its pages: one main conversation for
  each person with topics beside it, a Watching page that lists the assistant's
  triggers for that person, and a Memory page with the notes the assistant
  keeps for the person, their team and the company. Start it with
  `npm create @little-stack@alpha my-assistant -- --template assistant`.

## [0.2.0-alpha.17] - 2026-12-24

### LittleDB client

- `agent.triggers` in `@little-stack/littledb/agents/client` lists what a managed
  agent watches for the signed-in person, and pauses, resumes or removes it. It
  needs a LittleDB that lets people manage their own triggers.
- `turnCallbackRoute` in `@little-stack/littledb/agents/server` receives the signed
  request that LittleDB sends when a turn that a trigger or a schedule started has
  ended. Set the address with `settings set <agent> --turn-callback-url <url>`. It
  needs a LittleDB with turn callbacks.

### Little Harness

- `little-harness start` serves a person's triggers on a local host: `GET /triggers?user=`, `GET` and `DELETE /triggers/<id>`, and `POST /triggers/<id>/pause` or `/resume`.
- Local trigger checks use the TypeScript installed beside the harness when the project's is TypeScript 7, which has no compiler API, and otherwise say to install `typescript@6`.

### Little Stack Create

- `--verify` works for a template with a trigger of its own. It failed with
  "Check sources must be regular files with one link.", because create still had
  a second link to each new file. `applySetupPlan` takes `verify`, which runs
  after those links are gone.

## [0.2.0-alpha.16] - 2026-12-24

### Little Workflow

- Workflows run again on Cloudflare Workers. A recent Workers runtime implements
  `URLPattern` in JavaScript, and the hashing guard took that for tampering, so
  every workflow failed with "Built-in exotic objects are not hashable".

### LittleDB CLI

- `memory layer set <layer> --finds save` lets a shared layer save what it finds in
  past chats and correct wrong memories. `memory learn list` shows what each run
  did, and `memory learn undo` takes one run back. They need a LittleDB with the
  daily memory check.

### Little Harness

- **Breaking:** A snapshot registry's `capabilities.authorize(context, uses)` takes the list of uses it must allow, and answers all of them on one read. A turn asks once before a model call, before a tool acts, before an MCP call is sent and before a result is shown, where it asked once per memory layer and MCP operation, several times over. No answer is kept.

## [0.2.0-alpha.15] - 2026-12-24

### LittleDB client

- `db.memory.manage({ by })` lets your server build its own memory page: it lists
  layers and their copies, reads, saves and removes notes, and reads one person's
  own notes. The project key needs the new `memory` permission, which opens every
  layer and comes with no other permission. It needs a LittleDB that offers it.

### LittleDB CLI

- `traces rerun` sends a past run's message to its agent again with changed
  instructions, model or reasoning, and prints both answers. It needs a LittleDB
  with "Try a change".
- `model-watch request-details`, `request-import` and `request-reassess` ask the
  owner in the browser to show model watch, add a catalog event or assess events.
  They need a LittleDB that offers model watch to your project.
- `alerts` shows which project alerts are sent and where, adds, tests and removes
  destinations, and turns each alert on or off. It needs a LittleDB that lets a
  terminal sign-in manage alerts.
- `traces compare` lines up a try or an experiment run with the run it answers.
- `deploy` sends the package files that the build used, so LittleDB can test a
  changed file of the agent without installing anything. When LittleDB's change to
  the code is live, `deploy` says what became of it, and `--exact` serves exactly
  what you deployed. It needs a LittleDB whose reviewer can change an agent's code.
- `pull` also brings the files that LittleDB changed in the live version.
- `access show`, `access allow` and `access remove` decide which new sites, MCP
  servers or machine LittleDB's changed code may use.
- `littledb api` says to use the browser when LittleDB refuses a saved terminal
  sign-in for an action only a person may take there.

### Little Harness

- A turn that a deploy or a crash cut off can go on from its last finished step, on `localHost` and any host with durable services. `unfinishedTurns({ harness })` lists such turns, `generateHarness` and `streamHarness` take `continueTurn: turnId`, and `discardTurn` forgets one. Finished steps and tool calls don't run again. An unfinished tool runs again only when it is marked `read` or with the new `repeatable(tool)`; for any other one the model reads that it may or may not have taken effect. The new event is `harness.turn.continued`, the new error `HarnessTurnNotContinuableError`. Guide: [Continuing After A Restart](apps/little-workflow-doc/content/docs/harness/v0.1.0-alpha/build-agents/continuing-after-a-restart.mdx).
- `resumeParked` without a session log goes on from the progress of a continuation that a restart cut off, instead of starting it over.
- A lock in the data dir that a dead process left is taken over at once also when the restarted process has the same pid, as in a container, and only by one process at a time.
- Inline turns can opt into a progress check. A check can let the run continue, leave a hint, or ask it to write a closing reply.
- Logical turns with a cost ceiling wait for bounded progress checks. An unknown cost keeps its reservation across restarts and disables later checks. Snapshots can opt in through the explicit step policy without changing existing pins.
- **Breaking:** Inline turns at a per-run `turnLimits.maxSteps` or `workflowBudgets.maxModelSteps` of 2 or more use the last allowed model call for a closing reply and return `stopReason: "step-limit"`. Logical turns do the same when the ledger shows exactly one attempt left before the step.
- Inbox messages are inserted once at their arrival point, including in conversations saved for resumption.

## [0.2.0-alpha.14] - 2026-12-23

### Little Harness

- An app that bundles `@little-stack/harness/server` or
  `@little-stack/harness/compiler` with esbuild starts again. Alpha.13 stopped
  at startup with "Cannot find module './impl/format'". Harness now loads
  `jsonc-parser` only when a trigger cases file has invalid JSON.

## [0.2.0-alpha.13] - 2026-12-22

### Known issue

- An app that bundles `@little-stack/harness/server` or
  `@little-stack/harness/compiler` with esbuild's Node defaults stops at startup
  with "Cannot find module './impl/format'". esbuild picks the UMD build of the
  new `jsonc-parser` dependency. Set `mainFields: ["module", "main"]` or keep
  `jsonc-parser` external. The main `@little-stack/harness` entry, and all
  entries loaded from `node_modules` without bundling, are not affected.
  Fixed in alpha.14.

### Little Stack Create

- The `company-data` template answers once it is connected to a new project.
  It named `deepseek/deepseek-v4-flash`, which isn't on a new project's model
  list. It now names `deepseek/deepseek-flash`, and its chat route logs errors
  on the server.
- The `document-intake` and `company-data` README files set up with
  `littledb login` and `littledb gateway-keys create`, and say how to cap
  spending. The step that needed the project's owner is gone, and
  `document-intake` no longer falls back to the API key.
- The working hint stays on screen between tool calls on the Company data and
  Support desk pages.

### LittleDB CLI

- When LittleDB refuses an approval with a known status and error code, the CLI
  shows LittleDB's own message. 20 more refusals are covered, including HTTP 400
  `bad_request`. Other refusals get fixed guidance or the status only.

### Little Harness

- Trigger tool help explains the optional cases file, the ordered `tools`
  entries `{tool, input?, output}`, and `expect` fields
  `{fire, data?, state?}`. Invalid files expose structured issues on
  `TriggerSourceError.caseIssues`.

### Managed Harness snapshots

- A trusted hosted Settings limit can stop a verified Format 1 snapshot stream
  early without changing its installed ceiling, identity, or parked receipts.
- A versioned Format 1 install policy omits inherited model steps and ends a
  repeated tool request after budget refusal with a normal completion notice.
- Installations that select the versioned step policy can run reviewed Format 2
  and Format 3 code. An authored step ceiling still applies, and standalone
  Harness keeps its 20-step default.

## [0.2.0-alpha.12] - 2026-12-22

### Breaking

#### LittleDB CLI

- `memory documents add` and `replace` require a saved terminal sign-in and
  browser approval. They no longer accept `LITTLEDB_API_KEY` or
  `LITTLEDB_SESSION_TOKEN`. They need a LittleDB service with document upload
  approval, which hosted LittleDB has had since 22 December 2026.

### LittleDB CLI

- `gateway-keys create --label <name>`, `gateway-keys list` and
  `gateway-keys revoke <id>` manage keys that can only call models on the
  project's credits. `create` prints the gateway URL and the key once.
- `limits <agent> --max-steps none` and
  `settings set <agent> --limits '{"maxSteps":null}'` clear a hosted agent's
  stored step limit.

### Little Harness

- A local tool that fails in a chat with an attached file reports its own
  error. Before, it showed as "The attachment model request failed."
- When an agent has no skills, `load_skill` tells the model to answer without
  one. An unknown skill name lists the skills already offered, where the
  installed disclosure policy allows it.

### Examples

- `recipes/openui-dashboards` shows an HR team asking an agent for a dashboard
  and getting a live one drawn with OpenUI. It runs without keys on a stand-in
  model, or on DeepSeek with a key.

## [0.2.0-alpha.11] - 2026-12-22

### Little Stack Create

- The `company-data` template sends the whole chat, so follow-up questions keep
  their context. Before, only the newest question reached the model.
- The `company-data` template answers with its gateway model when a connected
  app can't reach LittleDB. Before, it answered with the stand-in model's canned
  text.
- The `document-intake` template signs in with plain
  `littledb login --project`, with no address. The unfinished README sections
  in `document-intake` and `company-data` are gone.

## [0.2.0-alpha.10] - 2026-12-22

### Breaking

#### LittleDB client

- A managed chat ignores browser-supplied `context.params`. Move trusted
  values into the optional JSON `params` passed to `signUserToken` on your
  backend. Put untrusted UI state in a separate `context` field. Tools read
  `harnessToolContext(options).params` and can call `refreshParams()` on that
  tool context to request fresh values. To refresh from your backend, mount
  `paramsRefreshRoute` and configure the route for the agent branch.
- The browser no longer defaults to shrinking photos to 2,576 pixels on the
  longest edge. Set `resizeImages: { maxSide: 2576 }` to retain that limit.
  The client uses the smaller of your page's limit and the agent's `imageEdge`
  when both are present. If an older service returns 404 for attachment limits,
  images that meet the byte limits go as chosen unless the page sets a limit.

### Little Stack Create

- Discover bundled use-case projects with `--list-templates` or
  `--list-templates --json`, and scaffold one by name with `--template`.
  The release bundles `support-desk`, `company-data`, and `document-intake`.
  Each uses the existing plan and recovery flow and supplies a keyless check.
- The `support-desk` and `company-data` templates use shadcn/ui. Their
  components are copied into the project under `components/ui`, and light and
  dark mode follow the system setting.

### Little Harness

- Tools can read and refresh session parameters, including tools in sub-agents.
  Hosts can supply `refreshParams` to `streamHarness` and `generateHarness`.
  MCP HTTP and SSE connections can use parameter-backed credentials and
  refresh once after an unauthorized response.
- Writable attached-memory edits check document references before reporting
  success to a tool. A refused or unavailable check rolls back the edit and
  reports the reason during the turn.

### LittleDB client

- Before its first attachment upload to a chat, the client asks
  `GET /chats/<id>/files` for per-kind limits. When the service has offered a
  larger upload, the client sends the final bytes with `x-littledb-sha256` in
  one request. If the service first makes the offer in a refusal, the client
  retries once with the hash. The browser and CLI share the upload behavior.
- Standalone connection recipes for Vercel AI SDK, OpenAI Agents SDK,
  LangGraph.js and Claude Agent SDK demonstrate version resolution, traces,
  feedback and a pinned evaluation with fictional cases.
- `@little-stack/littledb/practice` runs scripted scenarios against a mock
  harness or an authorized managed test agent, checks results, and reports
  thumbs and session outcomes. Repeating a run ID skips finished scenarios.

### LittleDB CLI

#### Sign-in

- `littledb login` signs in to hosted LittleDB at `https://app.littledb.dev`
  when `--url`, `LITTLEDB_URL` and a saved sign-in name no other address. A
  supplied key still needs its address: it is never sent to the default.
- `littledb deploy --project <slug>` names the chosen project in its "Runs report
  to" line, not the project of the saved sign-in.

#### Agent settings and testing

- Pass tester session parameters with `test-user --params` or named
  `chat --params`. Use branch-scoped `settings set --params-refresh-url` to
  configure the backend refresh route and branchless `settings set --test-params`
  to set a fixture for experiments. Both settings have corresponding clear flags.
- Control attachment handling with `settings set --documents-for-model`,
  `--image-edge`, `--max-file-bytes` and `--earlier-files`. `settings show`
  displays the selected options.

#### Versions and rollout

- `status` shows the live LittleDB prompt version and trial traffic.
  `versions` lists versions LittleDB made separately from code deployments.
  Its `--branch` filter applies to code deployments only.
- `agents reviewer-code-rollout <agent> trial-format3 <version-id> --share <fraction>`
  requests browser approval to trial a format 3 Reviewer Code version.

#### Checks and triggers

- `checks apply` imports evaluator and dataset files, supports dry-run
  comparisons, requests browser approval for expected answers, and can draft
  guardrails on demand. `deploy --checks` applies checks after deployment and
  keeps check and practice files out of the deployed source.
- `triggers` list, show and logs explain failed deliveries and incomplete
  turns. JSON output keeps reason codes such as `turn_incomplete`.

#### Memory

- `memory documents` lists, inspects, downloads, adds and replaces shared
  memory documents. Use `memory changes document` to download a document from
  a waiting change you can review.

## [0.2.0-alpha.9] - 2026-12-17

### Breaking

#### Little Harness and Little Workflow

- Agent Group tools no longer accept group deadlines. Use `maxWaitMs` to
  choose when to recheck a join and `cancel_agent_group` to stop children.
  An omitted wait uses `agents.limits.joinWaitMs` (five minutes by default).
  Replace `maxJoinWaitMs` with `joinWaitMs` for the default and remove
  `maxDeadlineMs`. A join timing out leaves the children running.
- Snapshot turn-limit hooks can set step and cost ceilings. Move any hook
  `deadlineMs` to developer-owned `turnLimits.deadlineMs`; legacy hook
  deadlines are ignored. Remove `modelCallTimeoutMs`. Set `maxRuntimeMs`
  explicitly if a one-shot workflow needs a runtime cap.
- The shell tool schema accepts `command` and optional `cwd`. Move per-command
  `timeoutMs` to the host's `runtime.codeRuns.capMs` if you need a different
  cap. The default cap is ten minutes. On cancellable sandboxes with session
  tasks, commands still running after the check-in return a task ID. Use the
  task tools to inspect, await or cancel the command.
- New Reviewer Code installations default to a ten-minute execution ceiling.
  Set `limits.wallMs: 1000` to keep the previous standalone one-second
  ceiling. Existing format 2 snapshots with the old default pin still load.

#### LittleDB client

- `signUserToken` now signs `lut4` (SHA-384) tokens. It needs a LittleDB agents
  service from 7 December 2026 or later. Upgrade the service before upgrading
  your signing backend. Regenerate any cached tokens and update code that
  checks the `lut3.` prefix.

#### LittleDB CLI

- Replace `settings set reviewer-code-format-3` with
  `littledb login` followed by `littledb settings set sub-agent-code on|off`.
  That setting no longer uses `LITTLEDB_SESSION_TOKEN`. For a change that
  needs browser review, use `littledb settings request-reviewer-format-3`.
- Staff console commands under `littledb admin` were removed from the customer
  CLI. Use your LittleDB installation's staff console for operator work.
- New managed agent deployments require signed users and start with no allowed
  browser origins. Use `littledb chat <agent> [--branch <branch>]` after
  `littledb login` for tester access. For a website, configure its exact
  origin with `littledb settings set <agent> --allowed-origins '["https://app.example.com"]'`
  and generate tokens on your backend. For an intentionally public demo,
  explicitly select `--users anonymous` and keep the same origin restriction.

### Little Stack Create

- Generated Next.js projects explain how to test a private managed agent by
  name and how to configure browser access if you connect the page directly
  to LittleDB. Agent-import projects install the matching LittleDB client.

### Little Harness

- Context policy can prepare a summary before compression, reuse verified
  in-turn summaries, and prepare against projected next-step input.
  `prepareAt`, an admitted alternate summary model and `summaryInstructions`
  let the host adjust preparation. Recursive Zod tool schemas contribute to
  context estimates through their JSON Schema.
- Human-input, checkpoint, memory, skill and Agent Group tools accept larger
  inputs and report when they bound results. Memory `write_file` rejects
  content above 256 KiB and reports the UTF-8 byte size. Memory mounts can keep
  approved pins in view and explain writes that await review.
- Developer sub-agents use the shared `AgentRunner` contract for scoped calls,
  tools, child usage and typed results. Reviewer Code format 3 adds scoped
  agent calls and retains invocation inputs for safe recovery. Managed
  Reviewer Code checks authority before effects and disclosure, keeps host
  checks separate from the runner wall, and records protected stream usage.
- The opt-in `createWorkspaceFileTools` helper provides bounded read, write and
  edit operations on a workspace. Annotate custom tools with `withEffect`.
  Turn-level `toolGate` can refuse or stub calls before dispatch.
  `safeToolGate` allows tools declared as reads and guards child calls too.
- Use `defineTrigger` for periodic, scheduled or event-driven turns. Local
  Harness supports approved triggers, authenticated events, and saving and
  replaying trigger cases. Snapshot turns expose the trigger tools when the
  installed capabilities admit them.
- Managed attachment references can be resolved in a turn without copying
  file contents into context summaries. Harness carries declared structured
  output through turn results and traces.
- Cancellable shell tiers can return a check-in task inside a turn and report
  the host cap consistently. A subprocess that exceeds the cap during startup
  is retired and its pending requests settle. Managed turns settle priced
  model usage across retries and cancelled streams.

### Little Workflow

- LWIR `wait` (`until` or `durationMs`) and `approval` (`message`, `show`)
  steps pause a hosted run until the time passes or a person decides.
- LWIR agent steps can call a host-supplied `WorkflowAgentRunner` with scoped
  grants and bounded admission. Hosted execution can run a published plan on
  Workerd without invoking a planner. Workflow authoring, deployment and
  tracing preserve declared input and output schemas.
- Workflow code can emit authenticated trigger events through the installed
  trigger host using `emit`.

### LittleDB client

- `db.workflows` starts hosted runs, reads status and output, opens the event
  stream and cancels a run. Run status includes timed waits and pending
  approvals. Types generated by `littledb pull --types` give known workflow
  slugs their declared output types.
- `db.outcomes` records, batches and retracts session or trace outcomes.
  The v1 wire contract and conformance fixtures cover the supported client,
  worker and outcome payloads. Safe evaluation claims fail closed when they
  cannot enforce the read-only tool gate.
- Managed memory supports explicit environment selection, audited People
  Open, pending erasure and per-turn memory roles. Sign only roles authorized
  on your backend. Attached memory receipts bind to the reserved turn and
  can be retried if delivery is interrupted.
- Managed chat supports file uploads and verified downloads. The browser
  client fits images to the service's upload limit by default and accepts
  `resizeImages: false` to opt out. Agent bundles retain the tool effects,
  trigger sources and output declarations used at deploy time.
- The client normalizes, hashes and compares declared output shapes and
  carries accepted shapes and bounded structured results in managed resolves
  and traces.

### LittleDB CLI

#### Agent settings, chat and reviewer

- `littledb policy show|set [--agent]` reads or edits the goal, deciding score
  and standing instructions. It also manages review thresholds, outcome gates
  and trial policy. `littledb settings set sub-agent-code on|off` and
  `littledb promote` work with `littledb login`.
- Inspect and change agent settings, knowledge, reviewer schedules and
  version-specific review thresholds. `agents code-editing` can set Off or
  Propose directly. Automatic and Reviewer Code shadow, trial and stop can
  request browser approval. Secret lists include actor metadata.
- Terminal chat by agent name uses the signed-in tester identity. The CLI
  can select memory roles and environments for testing, and list or save
  verified files from stored traces and dataset cases.
- Inspect proposals, reviewer activity, improvement queues, evals and
  trials. File proposals with a brief and concern titles, draft guardrail
  changes, and flag traces for review.

#### Hosted workflows, triggers and sub-agents

- Use `littledb workflows create|draft|edit|try|publish` to manage hosted
  drafts and `workflows graph` to inspect the saved plan. Deploy hosted
  workflow folders to a branch and pull back their source, schemas and
  generated types.
- Use `littledb workflows approve|reject <slug> <runId> [--version] [--approval-id] [--note]`
  to decide a pending approval. `workflows try` stops at a pending approval.
  Scripts should pass the exact `--approval-id` and the Try run's version.
- `littledb triggers` lists triggers, shows retained source, and can run,
  pause, resume, approve, decline or remove a trigger. Inspect logs, approval
  and spend limits by production or branch scope.
- `littledb sub-agents` inspects named and one-off sub-agents, child runs,
  example and evaluation history, and parent trace relationships.

#### Memory

- Browse people and shared copies, record an audited People Open, and
  preview or confirm a managed Forget request. The CLI shows pending
  erasures. Use `--env` to inspect a named test memory environment.
- Manage memory environments, assign them to agent branches and control
  read-only production fallback. Inspect layer roles and waiting changes,
  change layer access and set or clear fixed connection memory roles.
- Configure shared learning, schedule or inspect a tidy, and undo tidy
  changes. Manage organization memory with `org memory` and your personal
  Ask LittleDB memory with `me memory`.

#### Outcomes, models and migration

- `littledb outcomes` defines, records, lists and withdraws outcomes and
  reports outcome and cost statistics. `models upkeep` manages upkeep rules and
  `models events` shows catalog assessments. Model and context commands cover per-model limit overrides
  and project or agent context preparation and summary settings.
- `littledb check` reports shape upload status and `littledb shapes` shows
  accepted shape history and diffs.
- `littledb migrate` installs a migration skill for Codex or Claude Code.
  `migrate check` (also `doctor`) inspects a project locally, with opt-in
  execution and live verification. `migrate report` previews check history
  before any consented submission.

#### Organization and browser approvals

- Saved sign-in supports organization and project inspection, project
  membership counts, key listing, audit history and per-day spend. It
  also supports personal inbox items, saved views and streaming Ask LittleDB.
- Request browser review for proposal decisions, evaluator labels and
  examples, trace scores, expected outputs, memory changes, project settings,
  reviewer rollout or key revocation. Use `--no-wait` to keep the request ID
  and `approvals status` to check it in the same project.

## [0.2.0-alpha.8] - 2026-12-02

### Breaking

- Harness context policy v2 defaults to compression at 90% of the model window
  and summaries on the session model when enabled with `contextPolicy: {}`.
  Harness uses token estimates, preserves the current request and newest tool
  round, and retries one context overflow per turn if the rejected step has
  emitted no output.
  - Move `triggerTokens` to `compressAt`. Keep the numeric token threshold or use
    a percentage when the model window is known.
  - Replace `keepLastTurns` with a recent-token budget in `keepRecentTokens`.
  - Replace `summaryModel: false` with `summaries: false`. If you used a model
    name, remove it and use `summaries: true` or omit the field to summarize with
    the session model.
  - Rename `maxCompactionCostUsdPerSession` to `maxSummaryCostUsdPerChat`.

### Project creation

- `npm create @little-stack@alpha -- --agent <name>` wraps a standard LittleDB
  web agent and its production instructions and knowledge in a runnable local
  project.

### Little Harness and Little Workflow

- **Breaking**. Shell tool inputs accept the command and an optional working
  directory. The host applies a 10-minute cap. With a session task ledger and
  a cancellable sandbox, commands still running at 30 seconds return a task ID
  that the model can check, await, schedule a wakeup for, or cancel.
- `asHarnessWorkflow` passes each fixed-plan tool step's argument and validated
  result to the host through the optional `observation.observeToolStep` hook
  (`HarnessWorkflowToolStepObservation`), so a host such as LittleDB can show
  step inputs and outputs under its own trace content policy.

### LittleDB client

- The client accepts the optional resolve `context` object with model limit
  provenance, agent and project policies, and output overrides.
- `littledb models limits` shows context windows and output limits with their
  sources. `littledb models limit` sets or clears project overrides by model.
  Use `littledb context` and `littledb context set` to read or update compression,
  summaries and output caps for the project or an agent.
- `littledb pull` now writes inline knowledge files, such as ones Ask LittleDB
  proposed, under `knowledge/` next to stored originals.
- `littledb deploy` no longer keeps local `.little-workflow/` run state as agent
  source, at any depth. Pulling a deployment that an older CLI made with that
  state stops with a message to redeploy.

## [0.2.0-alpha.7] - 2026-12-01

### Project creation

- **Breaking:** Removed `little setup`, `little init`, `little-harness init`, and
  `@little-stack/workflow/scaffold`. Run `npm create @little-stack@alpha` to
  start a project, use `@little-stack/create` for programmatic setup, and use
  `little add workflow` or `little add harness` to extend an existing project.
- `npm create @little-stack@alpha` scaffolds Node.js and Next.js agent projects
  with an optional durable workflow and can add an agent to an existing project.
  The Create package exports planning and transaction recovery. See
  [Create a project](https://little-stack.dev/docs/get-started/setup).

### LittleDB client

- **Breaking:** Removed `littleChat`. Serve chat from a route that calls
  `streamHarness` on a `createHarness` agent, with AI SDK `useChat` on the page.
  Use `db.chats` for stored chat access.
- The CLI bundles an agent's `workflows/` folder with portable Workerd
  dependencies when deploying the agent.
- The read-only `littledb agents code-editing <agent>` command shows the
  configured and effective code-editing settings.
- `littledb settings show` and `settings set --memory-keys` manage connection
  memory keys. `littledb test-user` creates a tester token with optional keys and
  a display name. The commands support a selected branch.
- `littledb skills list`, `show` and `archive` manage organization skills using a current admin's terminal sign-in. Archive requires `--yes` and preserves existing agent pins.
- `db.managedHarness({ trace: { userId } })` also takes a function of the turn, so each trace can name the person from `extraBody`. `db.harnessTracer` takes `userIdFor(sessionId)`.
- A Harness using `db.managedHarness` can omit `subject` in
  `db.memory.layers({ keys })` to load the layers attached to that agent each
  turn.
- `littledb skills upload preview <file.md|directory|->` and
  `littledb skills upload confirm <preview-id> <candidate-id>` save a markdown
  file or a folder with a `SKILL.md` as an organization skill. They need a current
  organization admin signed in with `littledb login`; a plain API key is refused.
  `--into <skill-id>` saves a new version of a skill that was uploaded before.

## [0.2.0-alpha.6] - 2026-12-01

The three SDK commands now report their installed package version with `--version`.

### Little Harness

- `createHarnessCodeHooks(registry, options)` runs read-only hooks on format 2
  snapshots. For a registry with managed capabilities, install the code-tool
  policy and pin the snapshot with `registry.capabilityPins`. Deliver only
  read-only tools and start a fresh session turn.

### Little Workflow

- **Breaking:** Removed `runOrchestration` and its planning and execution tools.
  Parallel calls plan independently under the workflow's normal reuse policy.
- Retired the orchestrator fan-out, ticket factory, and hiring candidates demos.
  The delegated candidates demo runs a single workflow, and `demos/kill-resume`
  demonstrates durability.

### LittleDB client

- **Breaking:** `agent.chats()` requires an argument.
- **Breaking:** The `littledb` CLI removes sign-in through
  `~/.config/littledb/agents.json` and `LITTLEDB_AGENTS_KEY`.

### Documentation

- Retired the standalone Harness and Compute docs apps. Find both products at [little-stack.dev](https://little-stack.dev/docs).
- Feedback examples use top-level `role` and `expected`.
- Moved historical planning notes to `docs/archive/`.

### Migrations

- Replace `runOrchestration` with `asHarnessWorkflow` for each workflow and pass
  the adapted workflows to `createHarness({ workflows })`.
- Call `agent.chats({})` for the first page and read its `chats` array. Pass the
  returned `cursor` to `agent.chats({ cursor })` for the next page.
- Run `littledb login` for terminal sign-in or set `LITTLEDB_MANAGEMENT_KEY`.

## [0.2.0-alpha.5] - 2026-11-30

### Little Harness

- `createHarness({ memory })` accepts `HarnessTurnMemory` to select backend
  memories for each turn invocation. The mounts, file tools and built-in guidance
  follow the invocation, and writable mounts store after the turn.
- `virtualHost({ fs })` given one filesystem for every session runs those
  sessions' turns one at a time because they share a workspace. Pass a function
  that returns a filesystem for each session to keep their turns concurrent.
- **Breaking:** an MCP server URL with userinfo (`https://user:pass@host/...`) or a
  scheme other than HTTP or HTTPS is now refused for every `http` and `sse` server,
  including servers with no `auth`.
  **Migration:** use an HTTP(S) URL without userinfo and put credentials in
  `transport.headers` or declare `auth`.
- An MCP server on the `http` or `sse` transport can declare how it signs in:
  `auth: { agent: { bearer: "SECRET_NAME" } }` or `auth: { agent: { header, secret } }`
  for the agent's own account, and `auth: { user: "oauth", scopes }` for each user's
  account. A server with no `auth` connects as before. The new guide is "Connect MCP
  servers".
- `mcp.auth` is a resolver that Little Harness calls once per turn for each server that
  declares `auth`. It answers `ready` with headers or a `fetch`, `connect`, or
  `unavailable`. On `connect` the model gets a `connect_<server id>` tool in place of
  the server's tools. Calling it returns
  `{ type: "little.mcp.connect", server, title, host }`, emits
  `harness.mcp.connect_requested` and stops the turn after the current step.
  `unavailable` leaves the server out, with an `mcp_server_unavailable` warning and a
  `harness.mcp.server_unavailable` event. New types: `HarnessMcpAuthConfig`,
  `HarnessMcpAuthRequest`, `HarnessMcpAuthResolver` and `HarnessMcpAuthResult`.
- Credentials that Little Harness knows are removed from what an MCP server sends back:
  tool results, tool lists with their descriptions and schemas, and the server's own
  error message. An exact copy becomes `[redacted]`, and a number equal to one becomes
  `0`. Known are every header a resolver returns, and a `transport.headers` or URL
  query value whose name holds a credential word such as `authorization`, `token`,
  `key` or `secret`, or that starts with `Bearer ` or `Basic `. This applies to a
  server with no `auth` too. A value needs 12 characters to be searched for. A shorter
  one from a resolver makes the server unavailable for the turn. A shorter one wired
  by hand is not searched for, and the turn gets one `mcp_credential_not_searched`
  warning for each such header or query parameter.
- MCP failures no longer carry the MCP client's own error text for an `http` or `sse`
  server that has `auth`, headers, a query string, a custom `fetch` or an
  `authProvider`. A server's own JSON-RPC error reads
  `MCP tool call failed for <server> (<origin and path>): <code> <message>`, with the
  message cut at 500 characters. Any other failure names the server, its origin and
  path, and the HTTP status when there is one. A server with none of those keeps the
  MCP client's errors.
- The metadata of a tool event for an MCP call carries `mcp: { server, tool, auth }`:
  the server id, the server's own tool name and the account mode (`none`, `agent` or
  `user`).

- Harness turns accept `reasoningLevel` as a per-turn override. The selected
  provider adapter applies it only where the model supports it.
- Harness added the reviewer code runner, pinned code tools, result shapers and
  declared outputs. Pinned application code flows run inline through `codeFlow`
  on generate and stream turns with host-supplied execution and authorization.
- A host can install managed MCP, memory and human-input bindings for format 1
  and format 2 execution snapshots. Each dispatch requires the installed
  capability and current authorization.

### Little Workflow

- `createPinnedCodeFlowPlan` and `runPinnedCodeWorkflow` let a pinned Harness code
  flow run a Workflow child inline and return its projected result. The host
  supplies the pinned runner and result authority.

### LittleDB client

- **Breaking:** Removed `db.memory.org()` and `db.memory.user()`.
  **Migration:** Declare `db.memory.layers({ subject, keys })` once on
  `createHarness`. Move `user` to `keys.person`, `org` to `keys.org` and each
  `space` to a layer attached in LittleDB. Move `canWrite` and `review` to the
  layer's rules. Add files in LittleDB or keep shared instructions in a skill
  in place of `seed`, which has no SDK replacement. Move `localMemoryDir` or
  `LITTLEDB_MEMORY_DIR` configuration to Harness `memory: { sourceDir }`.
  The client removes `ManagedMemoryOption`, `MemoryPerson`, `OrgMemoryOptions`,
  `UserMemoryOptions` and `isManagedMemory`. Type layer declarations with
  `LayersMemoryOptions` and `LayersMemory`. Harness exports `HarnessTurnMemory`.
- Managed workflows can read the layers attached in LittleDB with
  `run.memory.note()`.
- `littledb api <METHOD> <path> [--data <json> | --data @file] [--project <slug>]`
  sends one manual request to a `/v1` route at the saved terminal login's
  origin. LittleDB enforces that key's existing scopes. The command prints
  successful JSON, stops at redirects and reports HTTP errors with status
  and a short error code and message when available.
- `littledb deploy` records an agent's `http` and `sse` MCP servers in the deploy
  manifest as `manifest.mcp`: id, description, transport, the URL's origin and path,
  and the sign-in mode with the names of the secrets it needs, never their values.
  `stdio` servers are left out with a warning, because they do not run in a managed
  agent. `ManifestMcpServer` and `parseManifestMcp` are exported from
  `@little-stack/littledb/agents/protocol`. The hosted service stores the list and
  does not use it yet.
- The Harness tracer adds `mcp.server`, `mcp.tool` and `mcp.auth` to the span of an
  MCP tool call.
- The package ships the `littledb` coding-agent skill from the repository's root
  `skills/littledb/`, as Harness and Workflow ship theirs: connecting and tracing,
  the `littledb` command, managed agents, experiments and the eval worker, models
  and provider keys, and private networks. Read it at
  `node_modules/@little-stack/littledb/skills/littledb/SKILL.md`.
- The Harness tracer exports running turn, model and tool spans as work starts.
  It adds turn input when available and records refused model tool calls as a
  single error span.
- Library connection failures retain their cause and report safe proxy, TLS and
  reachability problems with actionable hints and timeout durations. Ingest errors
  include lost-item and actual-attempt counts. `db.check()` proves ingest/read
  access without changing project data; authentication may record key usage.
  Checks reject intercepted pages and wrong JSON shapes without logging response
  bodies, and only LittleDB's `forbidden` code implies a missing permission.
  Warning limits group HTTP failures by operation/status/code rather than run IDs;
  direct target DNS failures with proxy opt-in explain Node's startup-only settings.
- The CLI honors proxy environment variables automatically on supported Node.js,
  preserves piped chat input, and reports safe nested connection causes with
  proxy and company-CA hints (`--verbose` includes the full cause chain).
- The client accepts optional synchronous `redact` admission for traces, spans, scores, feedback and
  eval completions, including `littleDBFromEnv` and `testLittleDB`. Owned JSON snapshots
  protect content-only masking across queueing and retries; failures withhold content.
  `redactStrings` visits content strings and object keys, preserving structural fields.
  Caller validation keeps its existing errors before the hook runs. The package exports `FeedbackRequest`
  and `CompleteRun` from the package root for typed redaction helpers. Default warnings for
  withheld items are limited per redaction reason, without ids.

- `db.memory.attached()` loads configured layers for one turn and can report
  store receipts and correlate memory with traces. The server-side
  `signUserToken` helper accepts memory keys and a display name.
- The client added `littleChat` and stored-chat APIs for resuming conversations,
  paging and updating chats. The CLI can pull retained managed-agent source.

### Documentation

- New LittleDB page, "Inside a private network": an agent that runs next to an internal
  database and sends its traces to a LittleDB hosted elsewhere. It covers the key
  permissions (`ingest` and `read`), approving every change, the proxy and certificate
  settings for Node, and what a trace carries.

## [0.2.0-alpha.4] - 2026-11-16

### LittleDB client and setup

- First public release of `@little-stack/littledb` and its `littledb` command.
  Browser sign-in with `login`, agent-folder `deploy` (including `--all`, preview
  branches and `--dry-run`) and terminal `chat` use an existing LittleDB service.
  A LittleDB account is required; this package does not install the LittleDB server.
- `little setup --littledb` writes a starter that uses the project's managed model.
  Local skills and additive existing Node/Next.js setup share the same agent folder.

### LittleDB passage feedback

- Feedback can point at a highlighted passage: `selection`, plus `tags`, `expected` text and
  `role`. Each highlight gets its own stable id, scoped per user. Whole-reply feedback ids and
  revision/retraction behaviour are unchanged.
- Add the browser-safe `@little-stack/littledb/selection` entry (`selectionIn` and
  `textSelection`) for capturing a highlight. The local fakes match anchors exactly.
- **Changed:** the browser feedback handler always removes `metadata.role` and
  `metadata.correction` from requests and takes `role` only from `authorize()`. Return the
  role from `authorize()`; send the corrected text as `expected`.

### Context and compaction

- Node and compiled Harness folder loaders accept per-instance `{ host, context }`
  and call factories with `(host, context)`. Context stays trusted and isolate-local;
  it is not automatically added to prompts, tools, traces, files or shell variables.
- Add opt-in `contextPolicy` for measured request projection, older-text trimming,
  optional summary models and immutable replay checkpoints. The SDK default is off;
  set `contextPolicy: false` to disable an inherited policy. Canonical history stays
  unchanged, pending calls/approvals and media stay intact, and irreducible input that
  cannot fit fails before a model call. Workflow projects previous tool rounds within
  its current task rather than summarizing the user task.

### Onboarding scaffolds

- Add starter local skills, additive existing-node setup, and LittleDB-managed model scaffolds.
- Make Harness new fill missing runtime dependencies and workspace configuration.

### LittleDB workflow plans

- Add the optional `World.readWorkflowVersion(id)` capability to local and virtual Worlds.
  Existing custom Worlds continue to work without it.
- Automatically upload workflow plans from tracing Worlds, attach the plan hash to the trace
  and workflow span, attach the workflow slug to each root, and record structural `stepKey`,
  decision, loop and exact parallel-branch facts on step spans.
  Plan uploads are background work included in `flush()` and `shutdown()`.
- With `captureContent: false`, upload a structural plan and omit new item-key fields.
  Existing step paths still expose URL-encoded item keys; privacy-safe paths are separate work.

### Changed — Little Harness tool budgets

- Enforce defaults of 100 tool execution attempts per turn (including nested bridge
  calls) and 10 concurrent execution chains. Tool deadlines abort/discard the result
  but cannot terminate arbitrary JavaScript or undo side effects; non-cooperative
  calls retain their slot until settled. Emit at most one warning per policy per turn.
- Apply the model-step cap even with caller `stopWhen`: explicit `turnLimits.maxSteps`
  takes precedence over `workflowBudgets.maxModelSteps` (default 20), preserving
  `StepLimitExceeded`. Preserve SDK/step and turn abort signals when gating tools.
- **Breaking:** remove unused public budget fields `maxAutonomousTurns`,
  `workflowDeadlineMs`, `maxDynamicWorkflowTokens`, and `maxDynamicWorkflowOutputBytes`.

### Changed

- Harness built-in hosts keep trace content/diff spills out of model-visible artifacts,
  with a legacy-compatible `session.traceContent.read` API. Default tool-result spools
  move to `/session/.tool-results` and no longer store redundant diffs. Existing
  artifacts remain visible; custom spool directories still work.

### Little Harness

- Qualify Harness tests and both workerd demos on just-bash 3.6.0; classify quoted and escaped command names, including denied names, and supported process substitutions. Re-pin the capability registry with `mktemp` and `yes`. The declared `^3.0.3` dependency range is unchanged.
- Add a writable `/tmp` to the virtual shell: an in-memory scratch mount that lasts one turn, capped at 16 MiB in total (`ENOSPC` past it). It is never an artifact, a file event or part of the trace. `mktemp` and `mktemp -d` with no destination now run at Tier 0 there; a `mktemp` with an explicit or dynamic destination, or a script that assigns `TMPDIR`, still escalates. A real-shell tier keeps its own `/tmp`.
- Docs: the README and `docs/` shipped in both npm packages no longer link outside the package, the Workflow package docs gain the Virtual World and Setup Recovery pages, and each skill states the release it describes. Tests keep all three from drifting.
- Both npm packages now carry their coding-agent skill: `node_modules/@little-stack/harness/skills/little-harness/` and `node_modules/@little-stack/workflow/skills/little-workflow/` (`SKILL.md`, `references/`, `agents/`). Each is byte-identical to the repository's `skills/` folder at that release, so a coding agent can read the guidance that matches the installed version instead of a copy fetched from another revision. The repository-root folders stay the only source: the copy is made when a package is packed, and the release checks fail if a packed tarball lacks it.
- Add `trace.redaction.values`: known secret strings that are replaced with `[redacted]` in everything the trace keeps as text (previews, spilled content, event metadata), before a preview is cut or a spill is written. `bytes` and `sha256` describe the masked text, and a masked capture carries `redactionReason: "value"`. Values are literal and non-empty, and the harness's and the turn's lists are merged. Only the trace is masked: the model, tools and the agent's files keep the original.
- `@little-stack/harness/internals` exports `sanitizeTraceValue`, `redactTraceText`, `attachTraceContentStore` and `createTraceContentStore`, so a first-party host with its own file writer can mask its own captures and keep spilled trace content out of `/artifacts`, as the bundled hosts do. A custom file writer with no store attached still spills under `/artifacts/trace`.
- `policy.denyCommands` and the capability matrix now apply to a command started through a runner: `command`, `builtin`, `exec`, `env`, `timeout`, `nice`, `nohup`, `xargs`, `setsid`, `stdbuf`, `sudo` and `find -exec` (and its variants). `env cat f` and `echo f | xargs rm` are refused like `cat f` and `rm f`, `xargs cargo build` escalates before anything runs, and `env TMPDIR=/session mktemp` keeps `mktemp`'s destination rule. The bundled tier-0 adapters also leave denied commands out of their command set, so a name the classifier cannot read (`tool=rm; env "$tool" f`) is refused there with exit 126 and is never retried on the next tier. On a real-shell tier the deny list guards against accidents and is not a security boundary; a custom tier-0 adapter enforces its own policy. No new option.
- **Breaking:** the task tools (`list_tasks`, `get_task`, `task_result`, `await_tasks`, `set_task_wakeup`) and the workflow tools (`list_workflows`, `get_workflow`, `get_workflow_task`, `get_workflow_run`) are offered to the model only when the agent can use them. Before, every turn offered the four workflow tools, and on a host with durable services the five task tools as well. Now the workflow tools need at least one entry in `workflows`, and the task tools need `workflows`, `agents` or `humanInput` on a host with durable services. `dynamicWorkflows` alone turns on neither. An agent with one tool and bash sends 2 tool definitions instead of 11 (728 bytes instead of 4,176). Two new `createHarness` options decide it explicitly: `taskTools` and `workflowTools` (`true` offers the group, `false` withholds it). To get the old list back, set `taskTools: true, workflowTools: true`. A host that reserves tasks itself through the orchestration services sets `taskTools: true`. `taskTools: true` on a turn without durable services, and `taskTools: false` together with the `ask_person` tool, are input errors (`humanInput: { tool: false }` with `taskTools: false` is allowed). The nine names stay reserved whether or not the tools are offered.

## [0.2.0-alpha.3] - 2026-11-12

### Little Harness

- **Added:** Node-only `@little-stack/harness/compiler` exports `compileHarnessFolder`
  and `compileHarnessWorkspace`; `/compiled` runs their static agent registries on
  standalone workerd. Instructions and bounded binary skill assets bundle offline;
  host-factory agent exports create chat-local tools. Includes `demos/workerd-folders`.
- **Added:** `/remote-tools` validating contracts, portable HTTP/service-binding
  clients and authenticated Fetch handlers; `listenRemoteTools` in `/server`.
  Principal-scoped dedupe metadata and call-local `invocationId` support application-owned
  idempotency stores; retained unfinished replays preserve their occurrence.
- **Added:** admitted per-turn execution snapshots and owner-installed registries,
  isolated effective tools/skills/hooks, pinned provenance and a managed-client seam.
  LittleDB itself remains private.
- **Changed:** ordinary remote-tool wire serialization honors Date/toJSON and omits
  undefined object fields without weakening strict identity hashing. All remote-tool
  endpoints refuse redirects portably without forwarding credentials or retrying.
- **Changed:** `demos/workerd-chats` streams AI SDK replies through durable finalization,
  exposes parked input requests in stream metadata, and includes a loopback SQLite
  remote-orders example.
- **Fixed:** synthetic `/dev/null` supports shell redirection without persisting device
  files. Structural guards protect synthetic directories; command `executionId` correlates
  start, completion, denial and escalation without losing private attempt identity.
- **Fixed:** default Node folder factories share host session queues; explicit hosts stay
  isolated. Persistence failures remain visible; compiled skill validation rejects malformed
  or mixed inputs. just-bash minimum is 3.0.3 for upstream descriptor routing.

### Little Workflow and shared documentation

- **Breaking:** the bundled model catalog no longer includes four unverified models;
  see the migration note below.
- **Changed:** model-price records were re-verified after their 90-day check window;
  DeepSeek and Mistral rates were corrected and current verification dates recorded.
- **Changed:** unified Little Stack docs use little-stack.dev canonical routes, retaining
  historical URLs and marking which Compute and LittleDB features are unpublished.
- **Fixed:** setup verification preserves server diagnostics on architecture qualification
  failures; docs clarify scaffold defaults and existing Next setup flags.

**Migration:** the bundled model catalog drops `openai/o4-mini`, `perplexity/sonar-pro`,
`groq/llama-3.3-70b-versatile` and `amazon/nova-pro`, whose prices could not be
re-verified. Those models remain usable through AI SDK, but lose bundled description and price
metadata. Choose a priced catalog model when relying on SDK cost estimates, or
account for unpriced calls. Runtime API additions otherwise preserve alpha.2 usage.
Little Compute remains under Unreleased above.

## [0.2.0-alpha.2] - 2026-11-03

The first release under the `@little-stack` npm scope: `@little-stack/harness`
and `@little-stack/workflow`, both `0.2.0-alpha.2`.

- Little Harness: `virtualHost({ dataFs })` backs `localDir()` and memory with a
  just-bash filesystem, defaulting to hidden `/.little-harness/data/` in the
  session's filesystem.
- Little Harness: `dynamicWorkflows()` runs one-shot plans and defined workflows
  on `virtualHost()` through `virtualWorld`, with run files and kept plans in
  `dataFs`. App workflows and `once()` records use the virtual session's data
  directory too, with persistence inherited from the filesystem. The workerd
  chat example includes `plan:`, `define:` and `use:` flows
  and local workflow traces; restart reuse covers completed data only.
- Little Workflow: `virtualWorld({ fs, dataDir })` keeps events, artifacts and run
  files in a supplied filesystem, with shared event rules and process-local locks
  scoped by filesystem object and data root. Restricted runtimes use interpreted
  draft-07 validation; Node keeps Ajv. Persistence is inherited from the filesystem.

Workflow depends on Harness with `workspace:^`, which publishes as
`^0.2.0-alpha.2` instead of an exact pin. `pnpm run publish:alpha` checks that
neither version is on npm yet before it publishes. Little Compute
(`@little-stack/compute` `0.1.0-alpha.0`) is not part of this release; its notes
are under Unreleased.

### Breaking changes

- **Packages move to the `@little-stack` npm scope.** `little-harness` becomes
  `@little-stack/harness`, `little-workflow` becomes `@little-stack/workflow`,
  Little Compute ships as `@little-stack/compute`, and the private LittleDB
  client becomes `@little-stack/littledb`. Replace dependency names and import
  specifiers, including subpaths (`little-harness/connectors` becomes
  `@little-stack/harness/connectors`). Command names (`little-harness`, `little`,
  `little-compute`) are unchanged, and the versions already published under the
  old names stay installable. `little setup`, `little init` and
  `little-harness init` generate projects with the scoped names.

#### Little Harness

- **One name per sandbox concept.** The sandbox an agent's `bash` tool runs in
  is called a sandbox everywhere:
  - `localHost({ executionEnvironment })` is `localHost({ sandbox })`.
  - `HarnessExecutionEnvironmentMode` is `HarnessSandboxMode`.
  - `HarnessRuntime` and `HarnessExecutionEnvironment` are `HarnessSandbox`.
  - `HarnessExecutionEnvironmentFactory` is `HarnessSandboxFactory`.
  - `CreateExecutionEnvironmentOptions` and `CreateJustBashRuntimeOptions` are
    `CreateSandboxOptions`.
  - `tieredExecutionEnvironment()` is `tieredSandbox()`, with
    `TieredSandboxOptions`.
  - `createJustBashRuntime`, passed uncalled, is `justBashSandbox()`, which you
    call and which returns the factory. The deprecated `justBashRuntime()` is
    removed.
- **Session logs:** `createFileSessionLog()` is `fileSessionLog()` and
  `createInMemorySessionLog()` is `inMemorySessionLog()`. The `durability:`
  option on `createHarness`, `generateHarness` and `streamHarness` is removed;
  use `sessionLog:`.
- **Aliases are gone, with no deprecation period**, because no `@little-stack`
  version has been published:
  - `HarnessDurableServices`: use `HarnessOrchestrationServices`.
  - `HarnessDurabilitySink`: use `HarnessSessionLog`.
  - `GenerateHarnessResult` and `StreamHarnessFinished`: use `HarnessTurnResult`
    and `StreamHarnessTurnFinished`.
  - `HarnessWorkflowInheritance` and `HarnessToolProxy`.
- **Each symbol has one import path.**
  - The `./execution` and `./workspace` subpaths are removed; the same names are
    on the root, except the folder discovery helpers (see below).
  - The durable event contract (`emitHarnessOccurrence`,
    `canonicalHarnessEventRequestDigest`, `HarnessSessionLog`, the event
    validators) is only on `@little-stack/harness/events`.
  - Session-log transports (`fileSessionLog`, `inMemorySessionLog`,
    `remoteSessionLog`, `startSessionLogServer`) are only on
    `@little-stack/harness/remote-session`.
  - Agent Group ports, protocol types, errors and the 22 ledger projection types
    moved to the new experimental `@little-stack/harness/agents`. The root keeps
    only `HarnessAgentGroupsOptions`.
  - `createCheckpointTools` and `HARNESS_CHECKPOINT_TOOL_NAMES` are no longer
    exported; configure `createHarness({ checkpoints })`.
- **The root entry keeps 28 of its values** (33 with the new `once`, `resumeParked`,
  `answerInputRequest`, `listInputRequests` and `defineSchedule`), the ones an app
  needs to build and run an agent; `src/index.test.ts` pins the list. The other 126
  values moved, with no behavior change:
  - Sandbox building blocks (`createShellRuntime`, the tool bridges,
    `localSessionWorkspace`, `resolveSandbox`, `selectSandboxMode`,
    tracked-mount helpers, `classifyCommand`, `detectEmulationGap`,
    `tier0CapabilityMatrix` and the `TIER0_*` constants) moved to the new
    `@little-stack/harness/sandbox`.
  - Host building blocks (`createInMemoryOrchestrationServices`,
    `createDurableOrchestrationServices`, the durable stores,
    `HarnessOrchestrationServices`, `PreparedTurn`, `LocalSessionStore`,
    `LocalSessionQueue`, local paths, `sessionKeyToPathKey` and the local trace
    readers) moved to the new `@little-stack/harness/host`.
  - The event names (`HARNESS_EVENT_TYPES`, `isHarnessEventType` and the
    side-channel pair) moved to `@little-stack/harness/events`.
  - What Little Workflow and Little Compute build on (hashing and id helpers,
    skill and MCP resolution, workflow-tool plumbing, `discoverTools`,
    `discoverSkills`, `discoverWorkflows`) moved to the new
    `@little-stack/harness/internals`, which has no stability promise.
- **Agent Group launchers take one `paged` object.** The three optional
  `watchAgentGroupPage`, `joinAgentGroupPage` and `cancelAgentGroupPage` methods
  are one optional `paged: { watch, join, cancel }`, so a launcher has all three
  or none.
- **Parked turns are typed.** `generateHarness()` now returns, and
  `streamHarness().finished` now resolves to, the `status`-discriminated union the
  runtime already produced (`HarnessTurnResult` / `StreamHarnessTurnFinished`).
  A parked turn was previously cast to the completed type, so `output` could be
  `undefined` where the types promised a value. Check
  `status === "completed"` before reading `text`, `output`, `persistence` or
  `commitManual`; a parked result carries `continuationId` and `pending`.
- **`checkpoint` is a reserved tool name**, alongside `bash` and the five Agent
  Group tools, for configured and folder-discovered tools, even when
  `checkpoints` is not configured. Rename an existing tool called `checkpoint`.
- **Custom `sessionLog` implementations:** `DurableHarnessEventInput` requires
  `appendIdempotencyKey`, persisted events carry `canonicalRequestDigest`, and an
  event may carry `payloadArtifactId` instead of an inline `payload`. Little
  Workflow's recorder still requires inline payloads.

#### Little Workflow

- **One way to run a workflow.** `runWorkflow(workflow, input, options?)` and
  `workflow.run(input, options?)` take the same `RunWorkflowOptions`; `world`
  defaults to `localWorld()` and `tools` to the workflow's inline tools. The
  options-object form `runWorkflow({ world, workflows, input })` is removed.
  Deprecated multi-workflow orchestration moved to
  `runOrchestration({ workflows, orchestrator, input })`.
- **`defineWorkflow` takes the full workflow config**: `model` or `models`,
  `planner` as a model or a `PlannerConfig`, tools as a record, a
  `ToolRegistry` or names, `toolSelection`, `workflowVersionReuseStrategy`,
  `worker`, `memory` and `bash`. `createLittleWorkflow` moved to
  `@little-stack/workflow/internals`.
- **The root is an explicit, tested export list.** LWIR validation and
  registration moved to `@little-stack/workflow/lwir`, eval sets to
  `@little-stack/workflow/eval`, and runtime plumbing (world storage functions,
  harness plumbing, pricing, run reports, `runWorkflowCycle`,
  `executeWorkflowVersion`) to `@little-stack/workflow/internals`. Test helpers
  are no longer exported.
- **One scaffolder vocabulary.** `--here` always means the current directory;
  existing-Next mode is `--template existing-next`. `--workflow` is a boolean
  and `--workflow-name <name>` names the workflow. Flags a command ignores are
  rejected, and `little init` rejects `--yes`, `--no-install` and `--install`.
  `openai` is the default provider in `little setup`, `little init`,
  `little-harness init` and `little-harness new`.
- `rollbackSetup` is no longer exported from `@little-stack/workflow/scaffold`;
  use `recoverSetup()`.

### Added

- `@little-stack/harness`: an outcome report can carry a `revision`, the
  caller's order for reports under one `reportKey` (`reportHarnessOutcome`,
  `POST /sessions/<session>/outcomes`). A late retry of an older report no
  longer overrides a newer one: the trace reader ranks reports under a key by
  revision. At one revision the first report stands and a retraction wins. The
  route refuses a revision that isn't a whole number from 0, or comes without a
  `reportKey`. A sink can answer `{ ok: true, stale: true }` when its store
  already holds something newer; `HarnessOutcomeResult.stale` and the route's
  `stale` count those. In the private LittleDB client, `db.outcomeSink()` sends
  the revision on, and `db.feedback({ id, revision })` and
  `db.retractFeedback(id, { revision })` let LittleDB keep the highest revision
  it has applied per id. A retraction's revision is kept too. An older change is
  answered `stale: true` with the revision held, and changes nothing; a
  different report at the revision applied is a 409.
- `@little-stack/harness`: `turnLimits.refusedBeforeEffect(error, { provider, modelId })`,
  opt-in with `accounting: "logical-turn"`. The host says which rejected provider calls
  had no effect, such as Anthropic's 429 and 529. Harness asks only when the provider
  call itself rejects, never for an abort or an error inside a stream that began. A
  `true` settles the reservation as `refused`: no usage, no cost, still one step. A
  priced turn can then retry after an overload instead of stopping with
  `BudgetStateUnavailable`. Unset, every unknown attempt stays held, as before.
- `@little-stack/harness`: a turn limit reached on a model call AI SDK retried now fails the
  turn with the limit's own `HarnessTurnLimitError` and `reason`, instead of AI SDK's
  `RetryError` around it, so the agent server answers a failed turn with its reason, not a 500.
- `@little-stack/harness`: `virtualHost({ fs })`, a host that keeps each session's
  workspace and status in a just-bash filesystem instead of on disk, and the
  package now loads on workerd with a normal bundle. One self-hosted workerd
  process can serve many chats, each a Durable Object with its own files and
  `bash`; routing, saving each chat's files and sharding stay with the app. On
  workerd just-bash loads its browser build, so `python3`, `node` (`js-exec`),
  `sqlite3`, `tar`, `yq` and `xan` are unavailable: the harness turns Python and
  JavaScript off there and says so in the agent's system prompt, and Tier-0
  classification sends every command to `tieredSandbox()`'s next tier.
  `justBashSandbox()` runs over `workspace.filesystem` when a host sets it, and
  `subprocessSandbox()` refuses such a workspace. `createFsFileWriter` is on
  `@little-stack/harness/host`. `demos/workerd-chats` runs it end to end.
- `@little-stack/harness`: `createHarness({ turnOptions })`, a hook that decides
  each turn's model, system prompt and other per-run options from its session
  (`sessionId`, `session`, `extraBody`, `trigger`). It is awaited once per turn on
  every path that runs one: `generateHarness`, `streamHarness`, connectors,
  schedules and `little-harness start`. A call's own options win.
- `@little-stack/workflow`: `versionedHarnessWorkflow(source, build)` builds a
  workflow a harness calls per run, from the version its session runs, and
  `agentWorkflow(definition, { tools, models, planner })` builds an agent-made
  workflow so it runs outside its harness.
- `@little-stack/littledb` (unpublished): `db.managedHarness()` hands a harness's
  prompt and model to LittleDB through one `turnOptions` hook, with a declared
  content `schema`, model slots and per-turn tracing; `db.managedWorkflow()` does
  the same for a workflow's steps. An edit to the bootstrap after version 1 now
  becomes a "Changed in code" proposal instead of being ignored. Sessions leave a
  rolled-back version at their next check; resolve has a circuit breaker and an
  optional `lastKnownFile`; `littleDBFromEnv()` runs offline without
  `LITTLEDB_URL`; `@little-stack/littledb/testing` runs LittleDB in memory. Agent-made
  workflows honor LittleDB's trials, are redefined on the version the session was
  offered, and get `registry.world()` and `db.agentWorkflowEvalWorker()`.
- `little-harness`: Agent Groups (`createHarness({ agents })`) and environment
  milestones (`createHarness({ checkpoints })`), plus the `@little-stack/harness/events`
  and `@little-stack/harness/remote-session` subpaths, which resolve for both `import`
  and `require()`.
- `@little-stack/workflow/scaffold` exports `recoverSetup()`, which reports how setup
  recovery ended.
- `@little-stack/harness/connectors`: `emailConnector()` gives an agent its own
  email address. Add `connectors/email/connector.ts` with a Resend adapter and a
  sender allowlist, point Resend's `email.received` webhook at the connector's
  route, and each email thread becomes one session whose reply goes back in the
  same thread. It refuses auto-replies, unlisted senders and mail that fails DMARC
  before the agent sees them, removes quoted text, and marks replies
  `Auto-Submitted`. DMARC is read only from the `Authentication-Results` header of
  the server named by `senders.authServId`, which is required while
  `requireDmarc` is on. Unverified: no real email has been received through Resend
  Inbound yet, and whether Resend adds that header (and its authserv-id) is
  unconfirmed.
- `loadHarness(dir, { host })` runs a folder's agent on another host, such as a
  `localHost()` with your own data directory or sandbox.
- `harnessToolContext()` and `tryHarnessToolContext()` are exported from the
  Harness root, so a tool reads its typed context without a connector import.
- `@little-stack/harness/agents` exports `HARNESS_AGENT_GROUPS_PROTOCOL_VERSION`
  and `HARNESS_AGENT_GROUP_PAGES_PROTOCOL_VERSION`.
- `defineWorkflow({ plan })` defines a fixed-plan workflow that needs no model.
  `plan` is `{ steps }` or a full LWIR document.
- `isRunFailedError(error)` narrows a caught error to `RunFailedError`.
- The `little setup --workflow` starter is a fixed-plan `starter_echo` workflow
  with no model, loaded with `loadWorkflow`.
- `pnpm run check:unpublished-versions` fails when a package version about to be
  published is already on npm.
- The bundled model registry prices `anthropic/claude-sonnet-5-5` ($2 input, $10
  output and $0.20 cached input per million tokens), so its runs report a cost
  instead of counting as unpriced.
- `run_ad_hoc_plan` spells out the plan's shape in its input schema and names the
  template syntax and the model slots in its description. A step with a field its
  type does not take, an `ai.generate` step with no prompt, and `$input.x`-style
  references are rejected at submission with a message naming the right field, and
  missing `needs` are added as for planner drafts.
- `search_authored_plans` returns up to five plans whose last run completed, newest
  first, one per distinct plan, instead of every recorded run.
- `dynamicWorkflows({ models })` adds model slots, such as a cheaper model, for a
  plan's `ai.generate` steps besides `default`, the agent's own model.
- `dynamicWorkflows()` also gives the agent `define_workflow`, for work it expects
  to repeat. The agent sends an id, a description, input and output JSON Schemas, the
  tools to use, an optional policy and optionally the model slots its steps may use;
  the result is a `defineWorkflow` workflow that the agent's model plans once. From the
  next turn on, in every session on the same host `dataDir`, it is a tool named after
  its id, and `runWith` runs it in the defining call. Definitions are stored under
  `/persistent/dynamic-plans/workflows/`, and runs share one store,
  `<dataDir>/agent-workflows`, so the plan is kept across sessions. An id whose tool
  name is reserved (`bash`) or belongs to another of its workflows is refused, and a
  stored workflow that no longer checks out is left out of a turn with a warning
  instead of failing it. `dynamicWorkflows({ define: false })` leaves the tool out.
- `dynamicWorkflows({ registry })` decides what happens to the workflows an agent
  defines. `registry.defined(record, ctx)` runs after `define_workflow` stores a
  revision; the note it returns replaces the default note in the tool's answer,
  and its metadata reaches the run `runWith` starts. `registry.resolve(records, ctx)` runs at the
  start of each turn and returns which definitions, at which revision, the turn
  offers. Without a registry every stored definition is offered, as before; when
  `resolve` throws, the turn offers none and carries a warning.
- `dynamicWorkflows({ world })` takes a World, or a function that returns one per
  run, for runs of agent-defined workflows and one-shot plans, so a host can wrap
  them (to trace them, for example). The function is told the run's kind, ids,
  handle, `dataDir`, session and turn, and for a defined workflow its revision and
  the registry's metadata. The default is still a Local World in the harness's
  store. `@little-stack/workflow` exports the `DynamicWorkflowWorld` types.
- Little Harness turns on Anthropic prompt caching for the agent's model calls: a
  cache point on the system prompt, so the next session reads the tools and
  instructions from the cache, and Anthropic's automatic cache point at the end of
  the conversation, so each step reads what the step before it sent. That uses 2 of
  Anthropic's 4 cache points per request. On Amazon Bedrock (provider id starting
  with `bedrock`) only the system prompt's cache point is sent, since Bedrock
  rejects the automatic one for older Claude models; providers that do not read
  `providerOptions.anthropic` ignore both. `createHarness({ promptCaching: false })`
  turns it off, and a caller's own `providerOptions.anthropic.cacheControl` (a 1-hour
  TTL, say) is kept.
- `generateHarness` and `streamHarness` take `prompt`, one user message as plain
  text, so a script no longer builds UI message parts for one sentence. A message
  without `parts` (the AI SDK's `{ role, content }` shape) is now refused with an
  error that names it; it used to fail inside the AI SDK with "Cannot read
  properties of undefined".
- `once(tool, { key? })` marks a tool that writes. When a workflow step (in an ad-hoc
  plan, a workflow the agent defined, or a configured workflow) calls it again in the
  same session with the same input (or the same `key`), it gets the recorded result
  back and the tool does not run, so a resubmitted plan no longer writes twice. A
  result that cannot be saved (not JSON, or a failed disk write) makes a repeat fail
  with `HarnessPersistenceError` instead of running again. Calls the agent makes
  itself are not recorded. Every tool call those steps make now also gets the
  harness context of the agent's call (`harnessToolContext(options)` used to throw
  there) and an `idempotencyKey`.
- `humanInput` lets the agent ask a person without waiting: the `ask_person` tool
  returns at once with a task id, and `await_tasks` returns the answer, or parks
  the turn until it comes. Your `deliver` hook sends each question;
  `answerInputRequest()` records the reply (checked against the question's options
  or `answerSchema`), and `listInputRequests()` lists open questions. Tools can ask
  too, through `harnessToolContext(options).ask()`.
- `resumeParked()` continues turns that parked in `await_tasks` once their wait is
  over (tasks finished, an answer came, or `maxWaitMs` passed). A parked turn now
  saves its system prompt and conversation, and the continued turn starts from
  them with `await_tasks` returning what it waited for. Before this, nothing
  continued a parked turn.
- `PreparedTurn.dataDir`: a host may name a directory every session shares. `localHost`
  sets it to its `dataDir`.
- `little-harness start <name>` serves an agent folder: every connector in
  `connectors/` at `POST /connectors/<id>`, an HTTP API for messages, Input Type
  jobs and answers to the agent's questions (behind `--token`, or loopback only
  without one), the folder's schedules, and `resumeParked()` every 15 seconds.
  `little-harness dev <name>` runs it in a child process that restarts when a file
  changes, with a chat in the terminal (`:questions`, `:answer`).
- `schedules/*.ts` in an agent folder default-export `defineSchedule({ cron,
  timezone?, prompt | type + input, session?, catchUp? })`. The last run is
  recorded before it starts, so a restart never repeats a run, and runs missed
  while the server was down become one run. `little-harness schedules <name>`
  lists them; `schedules run <name> <id>` runs one now.
- `HarnessHost.dataDir`: the host's data directory, where `start` keeps schedule
  state. `localHost` sets it.
- An `ai.generate` step whose output failed the workflow's output schema now gets
  its self-repair run. With the default worker harness the repair failed with
  "Append key ... was already used with another request", because the repair's step
  events reused the original attempt's keys. They are now keyed by repair attempt.
- The registry also prices `anthropic/claude-haiku-5-5` ($0.10 input, $0.50 output
  and $0.01 cached input per million tokens, its rate for prompts up to 100k tokens).
- `result.plan` on every completed `runWorkflow` result says how the run got its
  plan: `kind` is `"drafted"`, `"kept"`, `"adapted"` or `"fixed"`, with
  `plannerCalled`, `workflowVersionId`, and for a kept or adapted plan
  `previousWorkflowVersionId` and the planner's `rationale`. `little run` prints
  it. `runOrchestration` results have no `plan`.
- `readWorkflowVersion(world, id)` reads the plan (LWIR) a run executed, so code
  no longer reads `<dataDir>/workflow-versions/<id>.json`.
- `workflowVersionReuseStrategy: "planner_reviews_each_run"` shows the planner the
  newest plan on every run, for workflows whose input values change what the
  plan should be.
- `defineWorkflow({ policy })`: rules the runtime adds, word for word, to the
  system prompt of every `ai.generate` step, whoever wrote the plan. The planner
  sees the policy and is told not to copy it into steps; it is part of the
  planning snapshot and the definition hash, so a change sends a saved plan back
  for review. A workflow without a policy keeps its hashes.
- `gradeRun(world, runId, { verdict, reason?, gradedBy? })` and
  `listRunGrades(world, { runId?, workflowVersionId? })`. Grades are stored under
  `<dataDir>/run-grades/`, outside the event log. A `"fail"` grade is a warning
  on the plan that run executed, with its reason in the planner's brief, so the
  next run goes to the planner instead of keeping the plan without a call; once
  the planner has weighed it, the plan is kept without a call again.
- A planner's draft that reads an earlier step's output without listing it in
  `needs` gets the entry added before validation, instead of a repair call. Only
  references within the same step list are inferred; a missing step, a
  reference out of a `parallel` body, or an entry that would close a cycle is
  still a validation error. Fixed plans are validated as written.
- The private LittleDB client (`@little-stack/littledb`, unpublished) sends what
  end users say about a turn to LittleDB as user feedback (scores with source
  `user`), which LittleDB's reviews, trials and rollback weigh next to its
  judges. `db.feedback({ traceId | sessionId, thumbs, rating, comment, survey,
  answers, userId, id })` sends it from your backend and `db.retractFeedback(id)`
  withdraws it; `feedbackId(userId, messageId)` builds a stable id.
  `db.feedbackHandler({ authorize, resolveTrace })` is a Fetch handler to mount
  on your own backend, so the browser can send feedback without holding the API
  key: it stores the user `authorize` returns, scopes ids to that user and
  refuses bodies over 16 KiB. `db.outcomeSink({ tracer })` sends Harness
  outcomes and chat reactions as feedback again, which the rebuilt client had
  stopped doing: `success` and `failure` are a thumbs up and down, `partial` is a
  rating of 3 out of 5, and a retraction withdraws the report.
  `tracer.traceIdForTurn(sessionId, turnId)` gives the trace of a turn. The
  vite-builder demo collects a thumb on each reply and a short session survey.
- The private LittleDB client (`@little-stack/littledb`, unpublished) can run a
  workflow's experiments: `db.workflowEvalWorker({ workflow, world, run, grade })`
  hands `run` each experiment run's version content, the dataset item's input
  and your World wrapped with the tracing World, so a code-defined workflow
  whose step prompts and models come from its LittleDB version is built from
  the candidate's content, traced into the run's trace and graded. With
  LittleDB's matching server changes, its reviewer reads a workflow's steps and
  proposes a change to one step's prompt or model, classified as a prompt or
  model change rather than a structural one. The tracing World now records an
  `ai.generate` step's prompt, with its expressions filled in, on the step's
  model call (`input.prompt`, and the model slot as `attributes.modelSlot`):
  the runtime's model-call event holds only the step input, so the prompt the
  step ran with never reached LittleDB.
- A session reads start to finish in LittleDB. `generateHarness` and
  `streamHarness` take `trigger` (`HarnessTrigger`: `{ kind, source?, from?,
  label? }`) for how the turn started; it goes on `harness.session.started` as
  string metadata (`triggerKind`, `triggerSource`, `triggerFrom`,
  `triggerLabel`), never in the session log or the prompt. The schedules
  runner (`schedule`, the schedule id and description), the Chat SDK, email
  and web connectors (`message`, the platform and the sender; email adds the
  subject), the agent server (`api`) and the REPL (`cli`) set one, and a
  trigger the caller passes wins. `runWorkflow` takes `trigger` (`RunTrigger`,
  with `sessionId`, `turnId` and `toolCallId` for a run a tool call started),
  recorded on the top-level `RunStarted` only; `asHarnessWorkflow` tools and
  dynamic workflows set it. The one-shot plan run context now carries the
  model's tool call id instead of the run id, and `DynamicWorkflowWorldContext`
  gains `toolCallId`. The private LittleDB client (`@little-stack/littledb`,
  unpublished) puts the trigger on the turn's trace and sends each run's trace
  with its trigger, the turn's session, and `parentTraceId` / `parentSpanId`
  pointing at the turn's trace and the tool call's span (a sub-run points at
  its parent run); the tracing World's `sessionId` is now only an override.
  `Trigger` is exported.
- Docs: [Guardrails and autonomy](apps/little-workflow-doc/content/docs/littledb/guardrails.mdx)
  covers LittleDB's new server features: how much of the improvement loop goes
  live without you (`review`, `guarded`, `auto`), guardrails in your own words
  with exact checks, the LittleDB agent you steer in plain words, and a money
  threshold enforced in two layers: at run time in the Harness tool with
  `harnessToolContext(options).ask`, which no version of the prompt can change,
  and as a LittleDB guardrail the loop must keep. No client changes are needed.

### Changed

- The private LittleDB client (`@little-stack/littledb`, unpublished) is rebuilt
  for the new LittleDB server: `createLittleDB({ url, apiKey })` replaces
  `littleDB()` and `littledb()`, and one client with one URL and one project API
  key does everything. `db.resolve()` picks the version (`{ system, model }`, for
  example) a session or run uses, with your code's config as the bootstrap;
  `db.harnessTracer()` and `db.tracingWorld()` send Harness turns and Workflow
  runs as traces in the background; `db.score()` records scores;
  `db.agentWorkflowRegistry()` makes each `define_workflow` definition a draft
  version with a proposal a person approves; and `db.evalWorker()` runs
  LittleDB's experiments inside your app. The package no longer depends on the
  Harness or Workflow packages at runtime. LittleDB also accepts OTLP/HTTP
  traces directly.
- `workflowVersionReuseStrategy: "planner_reviewed"` keeps the newest successful
  WorkflowVersion without calling the planner when the planner would read nothing
  new: the same definition, tools, model slots, output contract and input shape,
  with no reuse warning or block and no outer-loop note. Only input values
  differ. The run records a `reuse_unchanged` decision whose rationale starts
  "Kept without a planner call", and no `PlannerStarted` event. Once the planner
  has reviewed a change and kept the plan, later runs with nothing new keep it
  the same way. Anything else
  still goes to the planner, which keeps, adapts or replaces the candidate. A
  planned loan pre-approval workflow used to spend about 27k input tokens per run
  on a review that always kept the plan.
- The planner prompt tells the model to copy any rules, policy or thresholds in
  the workflow description word for word into the step that applies them, and to
  add, drop, tighten or loosen none. A planner on Claude used to paraphrase a
  lending policy into its own cut-offs and decline cases the policy never
  covered.

### Fixed

- `versionedHarnessWorkflow` runs a resumed run (the same reserved run id, for
  example after a crash) on the version it started on. Before, it asked for the
  session's version again, so a run that resumed after a version with a different
  definition went live failed with a manifest-changed error and could never finish.
  The version is now pinned in the World's `dataDir` (`run-pins/<runId>.json`)
  before the run's first event, and `prepare` gets it back as `pinned`; when two
  processes start the same run, both run and trace the first pin written. A run
  with a log but no pin runs as before, so the runtime still refuses it if the
  definition changed; a pin whose hash doesn't match its content or version fails
  the run instead of running the live version. `db.managedWorkflow().prepare({ pinned })`
  traces the run as the version it started on without resolving again, and refuses
  version metadata it didn't return.
- A durable Harness turn no longer runs a model-called tool twice when its
  `execute` returns nothing. The success record now says the result was
  `undefined`, so replay returns it instead of treating the call as still in
  flight. Success records written before this fix still replay as in flight.
- A durable Harness turn fails instead of reporting `completed` when the session
  log refuses a required record. A model-called tool runs only after its start
  record is acknowledged, a refused tool or model record stops later steps, and
  `streamHarness` now handles refused model-response records as
  `generateHarness` does.
- `streamHarness` gives model-called tools their model position, so the
  `checkpoint` tool works under streaming as it does under `generateHarness`.
- An outer loop (`maxOuterCycles > 1`) is driven by one caller at a time for a
  data directory and `outerLoopId`. A second caller waits, then returns the
  decision the first committed. The manifest always matches the committed
  supervise decision.
- Resuming an outer loop with different input fails with
  `outer_loop_input_mismatch` instead of returning the earlier result or running
  later cycles on the new input. Manifests record an `inputHash`; older ones
  take it from their first cycle's run.
- `@little-stack/littledb` (unpublished): eval workers name their claim
  (`workerId` and `attempt`) on every heartbeat and completion, and drop a run
  whose completion LittleDB refused because another worker holds it.
- `@little-stack/littledb` (unpublished): when several workflow runs or Harness
  turns share one `traceId`, their step, model-call, tool-call and memory spans
  keep separate ids instead of overwriting each other.
- `@little-stack/littledb` (unpublished): an outage no longer sends new sessions to
  a trial candidate (only live answers are kept as the fallback); the project
  holdout's `mode: "holdout"` is read and traced as `holdout` instead of failing
  the resolve; and an experiment run's pinned agent versions (`pins`) are used
  inside the run, whose traces are tagged `experiment`.

- The private LittleDB client no longer hangs after a scheduled send finds its
  queue already empty. That send stayed marked as running, so nothing queued
  after it was sent and the next `db.flush()` spun forever without yielding.
  An eval worker, which flushes before completing each run, hit it within a
  few runs at a concurrency of four.
- `little setup --rollback` reports what it did: nothing to recover, rolled back,
  finished cleanup of a committed setup, or manual recovery required. It no longer
  reports success when it found no setup journal. The interrupted-setup message
  names the real project directory, shell-quoted. `--rollback` now needs a
  project directory or `--here`.
- TypeScript projects that set `skipLibCheck: false` can type-check the public
  declarations without adding type packages themselves. `little-harness` now
  depends on `@types/json-schema`, which the AI SDK types it re-exports need, and
  `little-compute` depends on `@types/pg` and `@types/ws`.
- Every Little Harness error extends `LittleHarnessError` and carries a stable
  `code`, including the Agent Group, session-event, remote-session and
  file-session-log errors.
- Durable `loadWorkflow` treats installed packages as external when it bundles
  a workflow's import graph.
- `ai.generate` steps: `{{ }}` expressions in `with.prompt` and `with.system`
  are filled in before the model call, with the same roots as `input` (`input`,
  `steps.<id>.output`, `item`, `workflow`, `step`). The model used to receive the
  literal braces. A value that resolves to an object is sent as JSON.
- `ai.generate` steps: `with.system` reaches the model, after the worker's own
  system prompt. It used to be dropped.
- `ai.generate` steps are no longer offered the workflow's tools or `bash`.
  Free-text steps used to be offered all of them, but the step is a single model
  call that runs no tool, so a tool call ended the step with empty output. Call
  tools with `tool.call` steps. This includes `run_ad_hoc_plan` steps marked
  `bash: true`, which never got a working shell. A custom `aiLoop` adapter now
  receives an empty `tools` record for `ai.generate` steps; planner tasks
  keep `bash` and orchestrator tasks keep their tools.
- A `{{ steps.X.lastOutput }}` or `{{ steps.X.allVisits }}` read of a loop step
  that has not run yet (a back-edge read on the first pass) gives no value and
  `[]` instead of failing the run. An embedded expression with no value now
  renders as empty text instead of `undefined`. A run started before this
  change and resumed after it calls the model again for its next `ai.generate`
  step, because the recorded request no longer matches.
- A failed model call in the planner or an `ai.generate` step now fails the run
  with the provider's own error, such as a 401, 429 or 529. The AI SDK adapter
  used to swallow it: the planner got an empty draft, retried it as a bad draft,
  hit the same error, and the run ended with
  `EventAppendIdempotencyConflictError`. The AI SDK no longer prints the error to
  the console either.
- A planner, fixer or orchestrator model turn that ends in tool calls runs those
  tools and calls the model again. With the AI SDK the turn reports empty text,
  which used to end the task at once, so the tools never ran and the planner
  returned an empty draft.
- The planner is offered only `bash`, not the workflow's tools, so planning can
  no longer run a tool with side effects. Its prompt still lists every tool with
  its schemas for writing `tool.call` steps. A compile resumed after this change
  calls the planner model again, because its recorded request no longer matches.
- Each planner repair retry names its revision in the prompt. A planner that
  returned the same rejected draft twice used to replay its earlier session and
  fail with `EventAppendIdempotencyConflictError`; it is now asked again.
- The planner prompt shows each tool's output schema after its input schema, when
  the tool has one, so the plan can read `{{ steps.<id>.output.<field> }}` with
  the tool's real field names.
- The planner works on Claude. The AI SDK adapter asked for the plan as an
  object with an open schema, and `@ai-sdk/anthropic` sends every object schema
  to Claude's structured output with `additionalProperties: false`, so Claude
  could only answer `{}` and every compile failed with
  `planner_validation_exhausted`. The planner is now asked for text and its JSON
  is read from the reply, bare or inside a markdown fence. A reuse decision with
  an `lwir` field (`adapt`, `draft_fresh`) now reaches the compiler whole instead
  of being cut down to its `lwir`.
- When a reuse candidate is on offer, the planner prompt now shows the three
  decision objects (`reuse_unchanged`, `adapt`, `draft_fresh`) with the
  candidate's id and any warnings to acknowledge. A model planner was never told
  the format, so it drafted a new plan on every run.
- An `ai.generate` step with no `with.system` no longer sends an empty system
  prompt, which Claude rejects with "system: text content blocks must be
  non-empty".
- The default workflow harness sends a plan task's planning instructions once, in
  the system prompt. They also went into the first user message, so every planner
  call paid for them twice.
- A planner, fixer or orchestrator model turn that calls a tool that fails, with
  arguments the tool rejects or a tool name that does not exist, gets the error
  back as the tool result (`error-text` with the AI SDK) and can try again. It
  used to fail the whole compile. Permission refusals and cancellation still end
  the task.
- `ai.generate`, fixer and orchestrator model calls record the AI SDK model's
  real provider, so they are priced. The AI SDK's model classes define `provider`
  as a getter, which the runtime did not read, so these calls were recorded as
  provider `runtime` and every one ran unpriced on Claude, OpenAI and the rest.
  Only plain-object models with an own `provider` field were priced.

## [0.2.0-alpha.1]

A `little-workflow`-only release; `little-harness` stays at `0.2.0-alpha.0`.

### Added

- **`little setup`** creates a Node or Next.js project with a Little Harness agent
  and, with `--workflow`, a sample workflow, or adds them to an existing Next.js
  app. It is keyless by default, disables dependency lifecycle scripts, has no
  `--force`, previews with `--plan` without writing, and journals its writes so
  an interrupted run can be recovered with `--rollback`. See
  `packages/little-workflow/docs/setup.md`.
- `@little-stack/workflow/scaffold` exports `planSetup()`, `applySetupPlan()` and
  `rollbackSetup()`.

## [0.2.0-alpha.0] - 2026-10-01

The first npm release since `0.1.0-alpha.1`, and the first Apache-2.0 release on
npm (`0.1.0-alpha.2` was tagged in the repository but never published). Both
packages now run on **AI SDK 7** and **Node.js 22+**.

### Breaking changes

- **AI SDK 7.** `ai` is a peer dependency (`^7.0.0`) of both packages instead of a
  bundled dependency: install `ai@^7` and an AI SDK 7 provider package. AI SDK 6
  is no longer supported.
- **Node.js >= 22**, the AI SDK 7 floor.
- **`localHost()` defaults `executionEnvironment` to `"auto"`** (was
  `"in-process"`): a turn that can run model-authored code or reach the network
  runs in the subprocess sandbox. Pass `executionEnvironment: "in-process"` to keep
  the old behavior.
- **Turn-failure semantics.** A mid-stream provider `error` chunk now fails the
  turn in `streamHarness`/`generateHarness`: `result.text`, `result.output`, and
  `result.finished` reject, and after-turn Persistent Dir commits are skipped.
- **Abstract (execute-less) tools are hidden from the model** on every run path,
  not just connector-loaded runs; each emits a `policy_warning`.
- **Harness ports.** `createJustBashRuntime` takes `{ workspace }` instead of
  `{ session }`, and `toolContext` is required when `tools` are provided at the
  factory boundary. `HarnessSession` gains `setStatus`, `markMessageStaged`, and
  the read-only-persistent-dir accessors; `HarnessHost.kind` widens to `string`.
- **Tool context key.** Harness and workflow code that calls a tool directly now
  passes its context on the AI SDK 7 `context` execute option (was
  `experimental_context`). Custom tools reading `callerRunIdentity`,
  `sequenceIndex`, `modelStepId`, or a workflow `signal` from
  `experimental_context` must read `context`.
- **Workflow stores of harness turns** live under the session data dir
  (`<dataDir>/sessions/<session>/workflows`) instead of
  `<cwd>/<sessionId>/workflows`. Runs recorded under the old path are not found on
  resume.
- **The orchestrator composition surface is deprecated** (`LWF_DEP_ORCHESTRATOR`):
  `plan_workflow`/`run_workflow`/`start_workflow` and
  `runWorkflow({ workflows, orchestrator })`. Compose with `defineWorkflow` ->
  `asHarnessWorkflow` -> `createHarness({ workflows })`.
- **LWIR rejects declared-but-unimplemented fields** (secrets broker, egress
  allowlist, escalated repair, step cache) instead of accepting and ignoring them,
  and rejects records keyed by a non-string schema (`z.record(z.number(), V)`).
- **Scaffolds pin versions.** `little-harness init`/`new` and `little init`/`add`
  write the CLI's own version and AI SDK 7-compatible ranges instead of `latest`.
- `ChatSdkConnectorOptions.transport` (the no-op `{ mode: "webhook" }`) is removed.
- Durable replay: a recorded model request that carried file parts re-records,
  because AI SDK 7 tags file-part data. Text-only requests replay unchanged.

### little-workflow

#### Added
- **`defineWorkflow`** and a typed `runWorkflow(definition, input)`; folder
  workflows (`little-workflow.json` + `workflows/<name>/workflow.ts`) loaded with
  `loadWorkflow`.
- **`asHarnessWorkflow`** adapts a workflow into a Little Harness tool. It accepts
  a `defineWorkflow` result directly; `definitionIdentity` is required.
- **CLI:** `little init`, `little add workflow|harness`, `little test`, and
  `little report` (JSON or `--table`). `little init --help` and `little add --help`
  print usage.
- **Real USD costs** per step, session, and run (`RunResult.usage.costUsd`,
  `runReport`/`formatRunReport`, `priceModelCall`) from a bundled model registry
  with pricing provenance and a staleness gate.
- **Dynamic workflows** — opt in with `dynamicWorkflows: dynamicWorkflows()` on
  `createHarness`. The agent gains `run_ad_hoc_plan` (author and run a one-shot
  `tool.call`/`ai.generate` step-DAG for a request no configured workflow fits) and
  `search_authored_plans` (recall a plan authored on a prior run). A one-shot plan
  is frozen under a canonical hash, runs once inline, is never added to the
  workflow library, and can never exceed the agent's own capability snapshot
  (tools, MCP, and agentic bash; skills are not a plan capability in v1).
  Capability drift is re-checked on resubmission (`capability_not_allowed`).
  Configure with `dynamicWorkflows({ exclude, limits })`; agentic bash inside a
  plan runs with network disabled in v1.
- The workflow tool's result carries an `outputSummary` (compact, at most 4096
  characters) so the calling model sees what a completed run produced.
- `z.record()` schemas: LWIR accepts `propertyNames` for string- and enum-keyed
  records, enforced at run time.
- LWIR accepts the annotation keywords `description`, `title`, and `examples`
  (so `.describe()` works on workflow and tool schemas).
- `lwir-input-cone@v1` (`inputConeHash`/`inputConeSnapshot`) and experimental
  eval-set bundles with a local content-addressed store.
- `ai.generate` steps self-repair malformed structured output.

#### Changed
- The AI SDK adapter targets AI SDK 7: `instructions` instead of `system`, and
  `usage` as the all-steps total.
- `little init` writes `pnpm.onlyBuiltDependencies: ["better-sqlite3"]` so pnpm 10
  builds the event store's native binding.
- Package exports use the `default` condition and expose `./package.json`.

#### Fixed
- Cached input and reasoning tokens are read from AI SDK 7's `inputTokenDetails` /
  `outputTokenDetails`; without this, cached input was priced at the full rate.
- Registry prices corrected and delisted models removed.
- `little init`/`add` reject unknown options instead of treating them as names.

### little-harness

#### Added
- **Connectors.** Chat SDK and web-rich connectors (`@little-stack/harness/connectors`,
  `/connectors/runtime`, `/connectors/discovery`) with descriptor-owned tools and
  mirror delivery, a session connector registry with first-class mirror lifecycle
  (`detachSessionConnector`, `setSessionConnectorDelivery`, `previousActive`),
  `waitUntil` for serverless hosts, test helpers (`createTestChat`, a loaded
  connector's `simulateInbound`), and
  `little-harness test <agent> --connector <id>` / `little-harness connectors <agent>`.
- **Chat attachments.** Files on an inbound Chat SDK message become UIMessage
  `file` parts that reach `chat.stageMessage` and the model (per-file cap 10 MiB
  via `attachments: { maxBytes }`; opt out with `attachments: false`).
- **Outcome capture.** `outcome.reported` trace events, `reportHarnessOutcome` /
  `createHarnessOutcomeReporter`, Chat SDK reactions as outcomes (on by default;
  `reactions: false` to opt out), and the `little-harness outcomes` CLI.
- **Agent folders and project CLI.** `little-harness init`, `new`, and `test`
  scaffold and chat with agent folders (`agents/<name>/agent.ts`, `tools/`,
  `instructions.md`) across 24 AI SDK providers; `@little-stack/harness/scaffold` exposes
  the scaffolders and the pinned dependency table.
- **Execution environments.** `localHost({ executionEnvironment })` takes
  `"auto"`, `"in-process"`, `"subprocess"`, or a factory.
  `subprocessSandbox()` runs just-bash in a child process with an empty
  environment, a SIGKILL watchdog (`watchdogGraceMs`), and an init deadline
  (`initTimeoutMs`). `HarnessExecutionEnvironmentFactory` +
  `HarnessWorkspaceSpec` build environments from a host-neutral mount table, and
  the custom-adapter surface (`createShellRuntime`, `resolveTraceOptions`,
  `createEnvironmentToolBridge`, `buildWorkspaceFs`, `bashOptionsForRuntime`,
  `execBashSafely`) is exported. The subprocess wire protocol is not.
- **Tiered execution** (`tieredExecutionEnvironment`, opt-in). One runtime that
  owns Tier-0 and a lazily provisioned `nextTier`, switching mid-turn when
  `classifyCommand` returns `"escalate"` or `detectEmulationGap` finds a gap
  (retried once). Escalation carries env and cwd only; a command that needs an
  unavailable tier is refused with exit code 126. New events
  `harness.runtime.tier.escalated`, `harness.runtime.tier.unavailable`,
  `harness.runtime.command.denied`, and `harness.runtime.dispose.failed`; disposal
  reports what a higher tier writes to tracked mounts
  (`snapshotTrackedMounts`/`emitTrackedMountFileChanges`).
- **Command classification.** `classifyCommand`, `detectEmulationGap`, and the
  versioned `tier0CapabilityMatrix()`.
- **Remote session log.** `startSessionLogServer()` (append-only HTTP log with
  optional bearer auth and a body cap), `remoteSessionLog()` (with per-request
  `timeoutMs`), `createInMemorySessionLog()`, and `createFileSessionLog()`. A fresh
  process can resume a recorded run from the remote log alone.
- **Orchestration ports.** `createInMemoryOrchestrationServices()` and
  `createDurableOrchestrationServices({ rootDir, store })` over a five-method
  `DurableJsonStore`; `localHost({ orchestration })` injects alternatives.
- **Task ledger and scheduling**: task control tools, park/resume, a workflow
  scheduler, and workflow inspection tools.
- `workflowBudgets.maxConcurrentWorkflowRuns` / `maxQueuedWorkflowRuns` bound
  inline workflow-tool fan-out (FIFO queue).
- `sessionLog` is the canonical name of the durable event log option
  (`durability` remains as an alias); `HarnessSessionLog` and
  `HarnessOrchestrationServices` are the canonical type names.
- `harnessToolContext` / `tryHarnessToolContext` typed tool-context helpers (from
  `@little-stack/harness/connectors`).
- `HarnessSession.dataDir` (optional; set by `localHost`) and re-exported
  `LanguageModel`, `ModelMessage`, and `UIMessage` types.

#### Changed
- The model loops use the AI SDK 7 callbacks (`onStepStart`, `onStepEnd`,
  `onToolExecutionStart`/`End`, `onEnd`), `instructions`, `isStepCount`, and the
  stateless `toUIMessageStream`. Tool-call trace payloads and durable tool replay
  keep their shape: the loops restore the step number and outcome that AI SDK 7
  tool-execution events no longer carry.
- Core types no longer import just-bash's `NetworkConfig`;
  `HarnessNetworkPolicy` is the structurally compatible neutral type.
- Chat SDK `history: { source: "thread" }` honors `fallback` and returns just the
  inbound message for an empty thread; transcript dedupe also matches
  `platformMessageId`.
- Package exports use the `default` condition (so `require()` works on Node's
  `require(esm)`) and expose `./package.json`.

#### Fixed
- A pre-dispose workspace snapshot that throws no longer skips tier disposal.
- `doctor` counts `harness.runtime.dispose.failed` as a failure.
- The subprocess sandbox survives worker-pipe errors, attributes proxied tool
  calls to the right shell call under concurrency, and retires a worker that
  reports a fatal error.
- Turn loops dispose the execution environment before closing the MCP gateway,
  and failure-path event emission no longer masks the original turn error.
- Durable replay bridges recordings made before the abstract-tool filter existed.
- The session-registry lock spans jiti module graphs.
- The Tier-0 hardening asymmetry between the two just-bash adapters is one
  documented rule, `defenseInDepthForAdapter`.
- Scaffolds no longer emit retired DeepSeek model ids.

## [0.1.0-alpha.2] - 2026-06-16

First release published as open source. Tagged in the repository; never published
to npm, where the next release after `0.1.0-alpha.1` is `0.2.0-alpha.0`.

### Changed
- **Relicensed to the [Apache License 2.0](./LICENSE)** (OSI-approved). The
  earlier `0.1.0-alpha.0`/`0.1.0-alpha.1` packages on npm carried a
  source-available license; from this release the project is open source.

### Added
- Open-source project files: `README.md`, `CONTRIBUTING.md`, `SECURITY.md`,
  and `CODE_OF_CONDUCT.md`.
- A CI workflow running build, lint, typecheck, and tests on pull requests.

## [0.1.0-alpha.1] - 2026-06-15

### Added
- Initial public alpha of `little-workflow` (workflow authoring, planner
  compilation, LWIR validation, durable Local World execution/replay, and the
  `little` CLI) and `little-harness` (local-first agent runtime primitives and
  the workflow harness adapter).
