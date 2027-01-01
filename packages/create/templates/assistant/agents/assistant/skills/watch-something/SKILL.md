---
name: watch-something
description: Turn "tell me when", "remind me" or "every Monday" into a trigger. Read it before you set one.
---

First choose the kind.

- **A report on a server's numbers**, or on what a page keeps, comes from a page that wakes you at that time: read the live-pages skill, and set no trigger.
- **Any other reminder or report** has a time and no check. Call `set_trigger` with `when` and a prompt. You are done. One that comes a single time has a moment, `{ "kind": "at", "at": "2026-12-25T09:00:00+01:00" }`, also for "in ten minutes": run `date '+%Y-%m-%dT%H:%M:%S%z'` first to see what time it is, and count from there yourself, because `date` can't add minutes here.
- **Something on the web**, such as a page that changes, is a trigger with a time and no check, once a day unless the person said how often. Its prompt gives the address of the page in full, or what to search for, and what stands there today, so that you see what is new. It also says to write one short line when nothing is.
- **"Tell me when…"** needs a check: a small script that looks, without waking you, and says whether to. A check can't open an address. To hear of something on a server you can read, make a page that wakes you, with the live-pages skill.
- **A notification** on their phone, iPad or computer comes from a page: read the live-pages skill.
- **Something that needs no thinking**, such as writing down a server's numbers every minute, is a page with a schedule, also with the live-pages skill. It costs nothing.

## Write the check

1. Pick the tool that shows what the person cares about, and call it once to see its answer. A check can call only tools that read, also those of an MCP server. What such a tool returns is text in `content`: `JSON.parse(answer.content[0].text)`.
2. Write `/persistent/checks/<name>.ts`. Checks anywhere else are refused. This one is for a tool called stock_levels:

   ```ts
   import type { TriggerCheck, TriggerCheckResult } from "@little-stack/harness";

   const check: TriggerCheck<{ below: number }> = async ({ tools, args }): Promise<TriggerCheckResult> => {
     const { models } = await tools.stock_levels({}) as { models: { model: string; inStock: number }[] };
     const low = models.filter(({ inStock }) => inStock < args.below);
     return { fire: low.length > 0, data: { low } };
   };

   export default check;
   ```

   To hear of something new, return what you have seen as `state`. The next check gets it as `state`, and the first one gets `null`: then return `fire: false`.

   To watch an app from your list under "Apps", find the call with find_app_calls first. The check makes it with another tool, app_watch_app. If you don't have that one, this app has no address yet where LittleDB can reach it: say that, and write no check. The person has to hear when their sign-in there has ended:

   ```ts
   const { answer, signIn, error } = await tools.app_watch_app({ app: "depot", call: "look_up_stock", input: { model: args.model } }) as { answer?: { free: number }; signIn?: string; error?: string };
   if (signIn) return { fire: true, data: { signIn } };
   if (!answer) throw new Error(error);
   return { fire: answer.free < args.below, data: answer };
   ```

   Return in `data` what you will want to tell the person. Its types are checked before it runs, so keep `Promise<TriggerCheckResult>`, and put only fields into `data` that always have a value: `{ state: order.state }`, and not an `order` that may lack some. A check has no network and no files.

3. Beside it, write `/persistent/checks/<name>.cases.json` with at least one case that should fire and one that should not.

   ```json
   [
     { "name": "low", "args": { "below": 5 },
       "tools": [{ "tool": "stock_levels", "input": {}, "output": { "models": [{ "model": "B-20", "inStock": 4 }] } }],
       "expect": { "fire": true } },
     { "name": "enough", "args": { "below": 5 },
       "tools": [{ "tool": "stock_levels", "input": {}, "output": { "models": [{ "model": "B-20", "inStock": 5 }] } }],
       "expect": { "fire": false } }
   ]
   ```

4. Call `test_trigger` for one case. Wait for the answer before you test the next one.

## Set it

Call `set_trigger` with:

- `id`: a short name, such as `low-stock`.
- `when`: `{ "kind": "every", "every": "1h" }` unless the person said how often. Look as seldom as the person can live with. A time of day is in the person's time zone: give a `cron` that zone as its `timezone`, and write an `at` with its offset, such as `2026-12-25T09:00:00+01:00`.
- `script` and `args` of the check.
- `fire`: `"every"` when the check looks for something new, such as a new order. Leave it out for a state, such as low stock: the person then hears once, when it begins.
- `description`: what is watched, in the person's words. They see it on the Watching page.
- `then.prompt`: what to tell the person when it fires, and what the answer needs to know. The moment has come then, so begin with "Tell the person" and leave the time out. Write what it needs to know as plain facts. That turn can't open Team memory, so it would doubt a fact that says "as recorded in Team memory".

If it is already true now, tell the person now.

Then say in one sentence what you will check and how often. Don't mention scripts or cases.
