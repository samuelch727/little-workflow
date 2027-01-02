---
name: live-pages
description: Make a page that reads a server and keeps itself up to date, such as a dashboard of a model server. It can keep a history, do something every minute or every day while nobody looks, wake you, and notify people on their phone, iPad or computer. Read it before you call write_function.
---

You write a small function. The app runs it, and the page asks it for new numbers. You have no part in that, so it costs nothing and goes on when you are not here.

Read the show-and-keep skill too. What it says about a page holds here, except that the data comes from your function. When people should enter something on the page, read the pages-that-save skill.

## 1. Look

Call open_page without an id first. It lists the person's pages. When one is about the same thing, change that one, as under "Change" below, and make no second one. That is also what "also show …" and "add …" mean. Its history goes on, and may already have what they ask for, while a new page begins with nothing.

Then see what the server answers before you write: `curl -s http://…/metrics | grep -v '^#'`. When your shell can't reach it, write a function that gives back the first 3000 characters, and read those. The app may reach what you can't.

## 2. Write the function

```ts
const servers = [
  { name: "vLLM", url: "http://192.168.1.20:8000", kind: "vllm", running: "num_requests_running", waiting: "num_requests_waiting", cache: "kv_cache_usage_perc" },
  { name: "SGLang", url: "http://192.168.1.20:30000", kind: "sglang", running: "num_running_reqs", waiting: "num_queue_reqs", cache: "token_usage" },
];

async function read({ name, url, kind, ...names }, before) {
  const response = await fetch(url + "/metrics").catch(() => undefined);
  if (!response?.ok) return { name, off: true };
  const text = await response.text();
  // A metric has one line for each model and engine.
  const sum = (metric) => text.split("\n").filter((line) => line.startsWith(`${kind}:${metric}{`))
    .reduce((total, line) => total + Number(line.slice(line.lastIndexOf(" "))), 0);
  const count = { at: Date.now(), tokens: sum("generation_tokens_total"), firsts: sum("time_to_first_token_seconds_count"), firstSeconds: sum("time_to_first_token_seconds_sum") };
  // These only ever grow. What happened since the last run is the difference. A server that started again begins at 0.
  const was = before && !before.off && before.count.tokens <= count.tokens ? before.count : undefined;
  const firsts = was ? count.firsts - was.firsts : 0;
  return {
    name, model: /model_name="([^"]+)"/.exec(text)?.[1] ?? "", running: sum(names.running), waiting: sum(names.waiting), cache: sum(names.cache),
    perSecond: was ? Math.round((count.tokens - was.tokens) / ((count.at - was.at) / 1000)) : null,
    firstToken: firsts > 0 ? (count.firstSeconds - was.firstSeconds) / firsts : before?.firstToken ?? null,
    count,
  };
}

export default async ({ last }) => {
  const now = await Promise.all(servers.map((server) => read(server, last?.servers.find(({ name }) => name === server.name))));
  const sum = (key) => now.reduce((total, server) => total + (server[key] ?? 0), 0);
  const point = { at: Date.now(), running: sum("running"), waiting: sum("waiting") };
  for (const { name, perSecond } of now) point[name] = perSecond ?? 0;
  const since = point.waiting > 5 ? last?.since ?? point.at : null;
  return {
    servers: now,
    // An hour, when it runs every 5 seconds.
    points: [...last?.points ?? [], ...now.every(({ perSecond }) => perSecond !== null) ? [point] : []].slice(-720),
    since,
    wake: since !== null && point.at - since >= 60_000 ? { waiting: point.waiting, servers: now.map(({ count, ...server }) => server) } : null,
  };
};
```

- The file exports one async function as its default. It gets `{ input, last, data, viewer, db, scheduled }` and returns an object that can be JSON. Nothing else is there: no packages, no files, no keys.
- `fetch` reads the addresses on your list, and only with GET. One goes after the other, also with `Promise.all`. Each gives up by itself after 10 seconds, so give it no `signal`: `AbortSignal` isn't there.
- `last` is what it returned the time before, and undefined the first time. Take rates from it, and keep the last hour for a chart in it. That fills only while somebody has the page open. For more, see "Keep a history".
- It runs at most once in 5 seconds for everybody together, whatever the page asks, and has 60 seconds.
- A day in it is the person's day: `new Date().setHours(0, 0, 0, 0)` is their midnight, and in SQL `date(at / 1000, 'unixepoch', 'localtime')` their date. It has no `Intl`, so return times as numbers, and let the page write them as words. The page is in their time zone too, so give it no `timeZone`.
- Catch a server that doesn't answer, so the others still show.
- Everybody who opens the page gets the same answer, so nothing personal may be in it. When it needs the company's data, set `perPerson` and read a source as a page does, such as `await data.orders({ … })`. It then runs for each person apart, as that person, and knows them as `viewer`. When some people may see more than others, read the for-each-person skill.

write_function tries it twice and gives you the second answer, or what went wrong. Read the answer: are the names there, and are the numbers what the server says? Correct it before you draw.

vLLM and SGLang write their numbers at `/metrics`. SGLang does so only when it was started with `--enable-metrics`. When something else answers, say so.

## 3. Draw the page

Read the function with `useQuery("run", { function: "<its id>", turn })`. A new `turn` asks again. The answer stands in `data.answer`, and the last one stays while the next is on its way.

```
<script>
const [every, setEvery] = useState("5 s")
const [turn, setTurn] = useState(0)
const seconds = every === "Off" ? 0 : parseInt(every)
useEffect(() => {
  if (!seconds) return
  const timer = setInterval(() => setTurn((turn) => turn + 1), seconds * 1000)
  return () => clearInterval(timer)
}, [seconds])
const { data, error } = useQuery("run", { function: "fn_000000000000", turn })
const clock = (at) => new Date(at).toLocaleTimeString("en-GB")
</script>

<Stack direction="row" justify="between" align="center" wrap>
  <Stack direction="row" align="center" gap="sm">
    <ToggleGroup options={["5 s", "30 s", "Off"]} value={every} onChange={setEvery} />
    <Button variant="outline" onClick={() => setTurn(turn + 1)}>Refresh</Button>
  </Stack>
  {data && <Text size="sm" tone="muted">Read at {clock(data.at)}</Text>}
</Stack>

{error && <Callout tone="warning">{error}</Callout>}
{!data && !error && <Skeleton height={420} />}

<script>
const servers = data?.answer.servers ?? []
const on = servers.filter((server) => !server.off)
const off = servers.filter((server) => server.off)
const sum = (key) => on.reduce((total, server) => total + (server[key] ?? 0), 0)
const slowest = Math.max(0, ...on.map((server) => server.firstToken ?? 0))
const busiest = [...on].sort((a, b) => b.waiting - a.waiting)[0]
</script>

{off.length > 0 && <Callout tone="danger">{off.map((server) => server.name).join(" and ")} {off.length > 1 ? "don't" : "doesn't"} answer.</Callout>}

{sum("waiting") > 0 && <Callout tone="warning">
  <Stack direction="row" justify="between" align="center" gap="sm" wrap>
    <Text weight="medium">{sum("waiting")} waiting, most of them for {busiest.name}</Text>
    <Button size="sm" variant="outline" onClick={() => sendMessage("Why do requests wait for " + busiest.name + "?")}>Ask why</Button>
  </Stack>
</Callout>}

{data && <Grid columns={4}>
  <Stat label="Tokens per second" value={sum("perSecond").toLocaleString("en-GB")} />
  <Stat label="Running requests" value={sum("running")} />
  <Stat label="Waiting requests" value={sum("waiting")} />
  <Stat label="Time to first token" value={slowest.toFixed(2) + " s"} />
</Grid>}

<script>
const points = (data?.answer.points ?? []).slice(-90).map((point) => ({ ...point, time: clock(point.at), Running: point.running, Waiting: point.waiting }))
</script>

{points.length > 1 && <Grid columns={2} gap="lg">
  <Stack>
    ### Tokens per second

    <AreaChart label="Tokens per second" data={points} category="time" series={servers.map((server) => server.name)} stacked />
  </Stack>
  <Stack>
    ### Requests

    <LineChart label="Requests" data={points} category="time" series={["Running", "Waiting"]} />
  </Stack>
</Grid>}

{data && <Table
  columns={[{ key: "name", label: "Server" }, { key: "speed", label: "Tokens/s", align: "right" }, { key: "load", label: "Running", align: "right" }, { key: "cache", label: "Cache full", align: "right" }]}
  rows={servers.map((server) => server.off ? { name: server.name, speed: "Off", load: "", cache: "" } : { name: server.name, speed: server.perSecond ?? 0, load: server.running, cache: Math.round(server.cache * 100) + "%" })}
/>}
```

- Ask again as often as the thing changes: every 5 seconds for requests, every few minutes for a disk. What seldom changes needs only the Refresh button.
- A button can write to you with `sendMessage("…")`, in the person's own conversation. Give one where they would want to ask you something about what they see. Write the message as they would say it, and so that it makes sense without the page.
- The menu of the page (⋯ at the top) says what it reads, how often, whether it goes on while nobody looks, and when it last did. So the page says nothing about that.

Then keep it with save_page.

## Keep a history

When the person wants to look back, such as at last week, or when something should happen while nobody has the page open, give write_function a `store` and a `schedule`: `{ store: "model servers", schedule: { every: "1m" } }`. The function then has a database in `db`, and the app runs it by itself. It is a SQLite, as here, unless find_databases says "PostgreSQL" in `newOnes`: then read the postgres skill first. This goes where the last part of the function above stands:

```ts
export default async ({ input, db, scheduled }) => {
  await db.query("create table if not exists load (server text, at integer, tokens integer, per_second real, running integer, waiting integer, cache real, primary key (server, at))");
  const now = await Promise.all(servers.map((server) => read(server)));
  const at = Date.now();
  // The page runs this too, whenever somebody looks. Only the schedule writes something down.
  if (scheduled) for (const { name, off, count, running, waiting, cache } of now) {
    if (off) continue;
    const [before] = await db.query("select at, tokens from load where server = ? order by at desc limit 1", [name]);
    const perSecond = before && before.tokens <= count.tokens ? (count.tokens - before.tokens) / ((at - before.at) / 1000) : null;
    await db.query("insert into load values (?, ?, ?, ?, ?, ?, ?)", [name, at, count.tokens, perSecond, running, waiting, cache]);
  }
  // Each point is ten minutes, or an hour. That is some hundred points at round times.
  const { hours = 24 } = input;
  const points = await db.query(
    "select at / :step * :step as at, server, avg(per_second) as perSecond, max(waiting) as waiting from load where at > :since group by 1, 2 order by 1",
    { step: hours > 48 ? 3_600_000 : 600_000, since: at - hours * 3_600_000 },
  );
  const [{ since }] = await db.query("select min(at) as since from load");
  return { servers: now.map(({ count, ...server }) => server), points, since };
};
```

- `await db.query(sql, values)` runs one statement and returns its rows as objects. `values` is a list for `?`, or an object for `:name`. What a statement writes is kept at once.
- Write down more than the page shows today, such as the cache here. What wasn't written down is gone.
- Let the query count, add up and group. A chart needs some hundred points, and a year of minutes is half a million rows. A page draws about 300 rows of a table well, and with many more it doesn't open.
- Write only when `scheduled` is true. Everything else would add a row each time somebody looks, and for others who look it can only read. What people enter goes through a `save`, as the pages-that-save skill says.
- Take a rate that you write down from the last row, as above. `last` can be from five seconds ago, when somebody has the page open.
- The page asks for another time with `input`, such as `useQuery("run", { function: "…", input: { hours: 168 }, turn })`. The schedule runs it with the `input` that you give write_function.
- write_function tries it on a copy, so nothing is written twice. When the function is changed later, the same `store` goes on with the same tables. A new column then needs `alter table`, and `select name from pragma_table_info('load')` says whether it is there.
- A schedule is `{ every: "1m" }`, or a time of day where the person is, such as `{ at: "09:00", days: [1, 2, 3, 4, 5] }`. It runs on the computer that runs this app. While that is off or asleep nothing runs, and afterwards it runs once.
- With `perPerson` the schedule runs it as the person you write it for, and only that is written down. The others read the same history, so return only what `viewer` may see of it.
- To answer a question from the history, ask the database itself, as the databases skill says.
- The history begins now. Say so, and show from when it is until there is enough for the whole chart.

It costs nothing, so it is on from the start. The person can stop it in the ⋯ menu of the page and in Watching. To tell the person of the numbers, see "A report" below. When it has nothing to do with a server, it is a reminder: read the watch-something skill.

## Let it wake you

When the person wants to hear of something, such as "tell me when requests keep waiting", give write_function `wakes`, and return `wake`: what you need to know to tell them, or null while all is well. Decide with `last` that it goes on for a while, so one busy moment is no news.

It is off until the person switches it on in the ⋯ menu at the top of the page, so say that in one sentence. From then on the function runs once a minute, also when the page is closed, or by its `schedule` when it has one. You are woken once when it begins, and at most once an hour. With a schedule at a time of day you are woken each time that `wake` is there.

**A report**, such as "every morning at 9, tell me how many tokens the servers made the day before", is a second function on the page that keeps the numbers. It has the same `store`, `schedule: { at: "09:00" }` and `wakes: { when: "the numbers of the day before are there", rule: "Every day at 9" }`. It adds the day up from `db` and returns it as `wake`. Show it on the page too, since a page runs only what it draws. Make no reminder for this: at 9 your shell may not reach the server, and the numbers are in the page.

## Let it notify people

A notification goes to the phone, iPad or computer of whoever switched it on, in your words, and you have no part in it. So it costs nothing. Use it when one sentence says it all, such as "notify me when a server is down", and in a page that people use as an app. `wakes` is for what you should look into and explain. A page can have both.

```ts
export default async () => {
  const up = await fetch("http://192.168.1.20:8000/health").then(({ ok }) => ok, () => false);
  return { up, notify: up ? null : "vLLM doesn't answer" };
};
```

Give write_function `notifies: { when: "vLLM stops answering", rule: "/health gives no answer" }`.

- `notify` is one short sentence that makes sense on a locked screen, or null while all is well. The title of the page stands above it.
- People get each sentence once, and a new one within a minute. So leave out what changes all the time, such as the exact number or the time.
- With `perPerson` each person gets their own sentence, with only what they may see. Otherwise everybody gets the same.
- The app looks once a minute, also when nobody has the page open, or by its `schedule`. With a time of day they get it each time that `notify` is there, such as `schedule: { at: "09:00" }` for a sentence every morning.
- Show what it is about on the page, since a press on the notification opens it, and a page runs only what it draws.

It is off until each person switches it on in the ⋯ menu of the page, on each device. An iPad and an iPhone notify only from an installed page: "Install as an app" stands in the same menu. Say both in one or two sentences.

## Change

A function never changes, so the versions of a page before go on working. To change one: open_page, read_function with the id in the page, write_function with the new code, then edit_ui to put the new id in, and save_page. What it had in `last` begins again. What it has in a `store` stays, when the new one has the same.
