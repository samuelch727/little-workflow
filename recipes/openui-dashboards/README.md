# Pebble Bikes HR dashboards

Ask for a headcount dashboard and the agent writes an OpenUI program. The browser fills it with
live aggregates from fictional Pebble Bikes records, which always run up to today. Try sharing as Mei Lin, the HR partner, then
opening it as Omar Haddad, the Workshop manager. The layout is the same and Omar sees Workshop
figures. Headcount is a period-end snapshot. Attrition and leave per person use average daily
headcount for the selected period.

The developer's Next app owns the page, demo sign-in, HR API, and SQLite dashboard store.
Saved dashboards contain the program and sharing metadata. The browser re-runs queries as the
current viewer. The agent writes and validates programs in both modes. In connected mode LittleDB
runs the agent and chat, and the developer's app still checks every HR request. The localhost
viewer picker is only for this fictional demo.

## Run on a laptop

Use Node 22.18 or newer. Build and pack the checkout SDK, which has session parameters ahead of
the published alpha. From the repository root:

```sh
export OPENUI_TELEMETRY_DISABLED=1 NEXT_TELEMETRY_DISABLED=1
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec turbo run build --filter=@little-stack/littledb
mkdir -p "$PWD/.little-harness/openui-packs"
packs="$PWD/.little-harness/openui-packs"
pnpm --filter @little-stack/harness --filter @little-stack/littledb pack --pack-destination "$packs"
cd recipes/openui-dashboards
npm install --ignore-scripts --no-audit --no-fund --no-save --no-package-lock \
  "$packs"/little-stack-harness-*.tgz "$packs"/little-stack-littledb-*.tgz
npm run dev
```

Open `http://127.0.0.1:3000` and ask for headcount, attrition, annual leave, or open roles. Without
a model key, a stand-in model draws one ready-made layout for each of the four. Set
`DEEPSEEK_API_KEY` before `npm run dev` to have DeepSeek V4 Flash write the dashboards and change
them when you ask, or name another DeepSeek model in `DEEPSEEK_MODEL`.

The demo sign-in lets anyone pick who they are, so the app only answers on localhost under
`npm run dev`. Put your own sign-in in `server/browser.ts` before you run `npm start` or host it.

Set `OPENUI_TELEMETRY_DISABLED=1` **before installing** to turn off OpenUI's install report.

## Connected reference

Set `NEXT_PUBLIC_AGENT_URL` to the local reference connection URL ending in `/c/<connection>`,
with its synthetic `LITTLEDB_USER_SECRET` in the developer app. The page uses `/api/agent-token`
to load a signed LittleDB user token. Its sealed `params.hrToken` carries the developer's own
credential, which lasts as long as the current demo sign-in. The agent reads it from the verified parameters and sends
it only to the configured `PEBBLE_HR_TOOLS_URL` at `/api/agent-tools`. Changing viewers invalidates
the previous session. Match your loopback origin to the address used to open the app.

The test suite provides the connected reference in process through the agent's fetch binding
and synthetic session parameters. Run `npm test`, `npm run typecheck`, and
`npm run build:agent` with telemetry disabled. Update the checked-in writing guide with
`npm run generate:prompt` after changing the OpenUI library or HR tool contracts.
