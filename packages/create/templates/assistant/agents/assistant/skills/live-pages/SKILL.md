---
name: live-pages
description: Make a page that reads a server and keeps itself up to date, such as a dashboard of a model server, and that can wake you. Read it before you call write_function.
---

You write a small function. The app runs it, and the page asks it for new numbers. You have no part in that, so it costs nothing and goes on when you are not here.

Read the show-and-keep skill too. What it says about a page holds here, except that the data comes from your function.

## 1. Look

See what the server answers before you write: `curl -s http://…/metrics | grep -v '^#'`. When your shell can't reach it, write a function that gives back the first 3000 characters, and read those. The app may reach what you can't.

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

- The file exports one async function as its default. It gets `{ input, last, data }` and returns an object that can be JSON. Nothing else is there: no packages, no files, no keys.
- `fetch` reads the addresses on your list, and only with GET. One goes after the other, also with `Promise.all`. Each gives up by itself after 10 seconds, so give it no `signal`: `AbortSignal` isn't there.
- `last` is what it returned the time before, and undefined the first time. Take rates from it, and keep the history for a chart in it. It fills while somebody has the page open, or while the page may wake you.
- It runs at most once in 5 seconds for everybody together, whatever the page asks, and has 60 seconds.
- Catch a server that doesn't answer, so the others still show.
- Everybody who opens the page gets the same answer, so nothing personal may be in it. When it needs orders, stock, people or the calendar, set `perPerson` and read them with `await data.orders({ … })`. It then runs for each person apart, as that person.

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
- The app writes under the page what it reads and how often, so the page says nothing about that.

Then keep it with save_page.

## Let it wake you

When the person wants to hear of something, such as "tell me when requests keep waiting", give write_function `wakes`, and return `wake`: what you need to know to tell them, or null while all is well. Decide with `last` that it goes on for a while, so one busy moment is no news.

When they have a page that shows it already, change that page and make no second one.

It is off until the person switches it on under the page, so say that in one sentence. From then on the function runs once a minute, also when the page is closed. You are woken once when it begins, and at most once an hour.

## Change

A function never changes, so the versions of a page before go on working. To change one: open_page, read_function with the id in the page, write_function with the new code, then edit_ui to put the new id in, and save_page. Its history begins again.
