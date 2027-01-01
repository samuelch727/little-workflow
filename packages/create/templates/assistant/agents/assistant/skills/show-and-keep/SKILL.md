---
name: show-and-keep
description: Show a chart, a table or something to try in the chat, and keep it as a page. Read it before you call show_ui.
---

## Show

- Read the company's data with `useQuery`, from the sources that show_ui lists. Never copy what a tool told you from one of them into the interface. Read this way, the numbers are right each time somebody opens it, for the person who looks.
- `useQuery("me", {})` is the person who looks at it, with their team and role. When people should see different things, read the for-each-person skill first.
- What no source has, such as numbers from a file, a web page or this conversation, goes into the first script as a list, `const rows = [{ month: "May", costs: 1240 }]`. It stays as it is now, so say below in one line where it comes from and of which day.
- When a source answers with `today`, its data stops on that day. If you don't know it yet, ask the tool with the same data first. Write dates from it into the queries, and never use the clock.
- Count the way the company does: read the skill about that, when there is one. Compute every figure from the answer of the source, in a script.
- The person watches it grow while you write, and a script shows nothing. So write several short scripts, each right above the part that needs it. The first has only the state and the queries, so that the control is there after a few lines. Never compute everything in one script at the top.
- Give show_ui a short `title`, such as "Weekly sales". The app shows it, so the interface has no heading of its own, and no line that says what the person just asked.
- While a source loads, show one `Skeleton` as high as what comes. When it fails, say so in one line.

What it looks like, from top to bottom. Leave out what the question doesn't need:

1. One control, when it helps them decide: pieces or euros, which product, how many weeks.
2. Two or three `Stat` in a `Grid`. Say with `change` how a number compares with the time before. One number alone belongs in your answer.
3. One chart. Bars compare things and weeks, stacked when the parts matter. A line shows many days. A week before the first day of the data is not empty but unknown: leave it out. Write a week as the day it begins, such as "2 Nov".
4. A table with the details. People also read it on a phone, so use four columns at most, with the answer in the second one, right after the name. Put what it was worked out from in one line below.

The app's own colors fit nearly everything, so set none. Use `Theme` and `color` when the person asks for a look, or when a color has a meaning they know, such as that of a team.

The app puts a frame around all of it. So use a `Card` only to hold several things of the same kind, never around one chart or one number.

This one shows sales by week, from a source called `orders`:

```
<script>
const [unit, setUnit] = useState("Pieces")
const { data, error } = useQuery("orders", { kind: "sale", from: "2026-11-02" })
</script>

<ToggleGroup options={["Pieces", "Euros"]} value={unit} onChange={setUnit} />

{error && "The sales could not be loaded."}
{!data && !error && <Skeleton height={360} />}

<script>
const orders = data?.orders ?? []
const sum = (list) => list.reduce((total, order) => total + (unit === "Pieces" ? order.quantity : order.totalEur), 0)
const words = (number) => (unit === "Euros" ? "€" : "") + Math.round(number).toLocaleString("en-GB")
const monday = (date) => {
  const day = new Date(date)
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7)
  return day.toISOString().slice(0, 10)
}
const starts = [...new Set(orders.map((order) => monday(order.date)))].sort()
const inWeek = (start) => orders.filter((order) => monday(order.date) === start)
const change = sum(inWeek(starts.at(-1))) - sum(inWeek(starts.at(-2)))
</script>

{data && <Grid columns={2}>
  <Stat label="This week" value={words(sum(inWeek(starts.at(-1))))} change={(change < 0 ? "−" : "+") + words(Math.abs(change)) + " on last week"} trend={change < 0 ? "down" : "up"} tone={change < 0 ? "danger" : "success"} />
  <Stat label="Since 2 November" value={words(sum(orders))} />
</Grid>}

<script>
const models = [...new Set(orders.map((order) => order.model))].sort()
const weeks = starts.map((start) => {
  const week = { week: new Date(start).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }) }
  for (const model of models) week[model] = sum(inWeek(start).filter((order) => order.model === model))
  return week
})
</script>

{data && <BarChart label="Sales by week" data={weeks} category="week" series={models} stacked prefix={unit === "Euros" ? "€" : ""} />}
```

Then call look with its `uiId`, and see what the person sees. Look for a part that is empty or broken, words that are cut off or lie over each other, a chart whose numbers don't fit what you know, and a table that is too wide. For a page, or when the person is on a phone, look with `phone` too. Correct what is wrong with edit_ui, and look once more. What is only a matter of taste stays.

When it has something to press, choose or fill in, call try_page in place of look. It does what you say in a copy, tells you what changed, and shows you the end. Use every control once, and do what the page is for from the beginning to the end. A step after which nothing changed is a mistake in most cases. Work out yourself what a number must be, such as the total after one row is gone, and compare.

Then say in one or two sentences what stands out. Don't repeat the numbers they can see.

## Keep

A page is an interface that stays: it has its own place in the app, reads its data again each time, and can be shared.

1. Show it with show_ui. Correct every mistake it reports, and what you see with look.
2. Call save_page with its `uiId` and a short title in the person's words, such as "Weekly sales".
3. Say in one sentence what is on the page. The person sees it at once, so give no link. At first only they can open it. They share it with the button on the page, with anyone in the company: you can't do that for them.

People who get the page don't get you, your memory or this conversation with it. But they read all that you write into it. So when you put something there from memory or from this conversation that the others may not know, say so in one sentence before they share it.

**An app** is such a page too. Everybody who can open it can put it on an iPad, a phone or a computer, with an icon of its own: "Install as an app" in the ⋯ menu of the page. So when somebody asks for an app, make a page and tell them that. It can also notify people there: read the live-pages skill.

A page stands on its own, so don't write "as you asked". A button in it can write to you with `sendMessage`. Whoever clicks it asks in their own conversation, so the message has to make sense there without the page.

## Change

- A page from this conversation: call edit_ui with its `uiId`, then save_page with the new `uiId`, the same title and its `pageId`.
- Any other page: call open_page without an id to find it, open it with its `pageId`, then edit and save it the same way.
- Every version is kept, and the person can go back to one. If somebody else made the page, save the changed one without the `pageId`, as this person's own.

When the person pointed at a part, the line above their words says where it is:

- `/pages/` and an id is a page. Open that `pageId` with open_page, also when you have shown the page here before: it may have changed.
- `#ui_…` is an interface in this conversation, and that is its `uiId` for edit_ui. Save it as a page only when it is one already.
- The line has the words as they stand on the screen. Most numbers and names are worked out there, so they are not in the source. Look for the label beside them, for the `label` of a chart, or for the column of a table.
- Change that part, and what has to change with it, such as a second number from the same sum. When they point at all of it, they miss something or want it built another way.
- When they say that a number is wrong, find out first. Ask the tool for the same data and add it up. If the sum is wrong, correct the script. If the data says so, tell them where the number comes from and leave it. Never write their number into the source.
- When you can't tell what they mean, do what fits best and say what you took it for.
- Look at it before you save it, after a small change too. Then you know that it is right.

When you have no save_page tool, the person is not here. Show the interface. They can keep it with the button under it.
