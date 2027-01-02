---
name: for-each-person
description: Make a page that goes by who looks at it. It greets them, begins with their team or their own part, or shows something only to admins, to one team or to a few people. Read it before you use `me` or `viewer`.
---

A page opens as the person who looks at it. The app knows them from their sign-in, so it never asks who they are. What the show-and-keep skill says about a page holds here too.

## Suit them, or keep something from the others

- **Suit them**: a greeting, their team first, their own orders on top. The others could see all of it too. For this the interface asks for `me`: `const me = useQuery("me", {})`, and then `me.data?.name`, `me.data?.team`.
- **Keep something from the others**: only admins see the amounts, or each person sees only their own target. For this you write a function, as below. Whoever opens a page can read everything that reaches their browser, also what the interface doesn't draw.

A page can't make something secret that people get in another way. The company's data in `useQuery` is there for everybody who can open the page, and they can ask you for it too. When the person wants to keep some of that from others, say so in one sentence: the developer of this app decides who gets it, in lib/company-data.ts.

## The function

```ts
// The person gave these on 31 December.
const targets = [
  { email: "ada@company.example", name: "Ada", target: 40, sold: 31 },
  { email: "tao@company.example", name: "Tao", target: 25, sold: 27 },
];

export default async ({ viewer }) => {
  const all = viewer.role === "admin";
  return { all, targets: targets.filter(({ email }) => all || email === viewer.email).map(({ name, target, sold }) => ({ name, target, sold })) };
};
```

Give it to write_function with `perPerson: true`. It runs for each person apart, and at most once in 5 seconds for each.

- `viewer` is `{ id, name, email, team, role }`. The role is "admin" or "member". Emails are in small letters.
- Go by the role, the team, the email or the id. Never go by the name, because people choose that themselves.
- Say who may see a thing, and give nothing to everybody else. People you didn't think of can open the page too, such as a new team.
- Return only what this person may see, and nothing about the rest: no hidden rows, and no total that gives them away.
- What is secret stands only in the function or its database. The interface, its `data` and the `input` of a query go to everybody who can open the page. The code of such a function is shown only to the person you write it for.
- Look up the email or the id of the people you name, and ask when you can't find it. With a wrong one, that person sees nothing.
- `{ input, last, data, db, scheduled }` are there too. The live-pages skill says what each one does, how to read a server and how to keep a history.

write_function runs it as this person. Then it runs it as somebody with another role and as somebody of another team, who don't exist, and gives you what they get in `others`. Read that: is there anything that they may not see? They read `data` as this person does, so only what the function itself leaves out is different.

**When they enter something**, such as their own hours, read the pages-that-save skill. `save` gets the same `viewer`, so it writes down whose it is.

**With a history**, all of them read the same database. Only what the function does as the person you write it for is kept, such as by its schedule, and what people save. So write only when `scheduled` is true, and pick what each `viewer` gets out of the database in the query.

## The page

```
<script>
const { data, error } = useQuery("run", { function: "fn_000000000000" })
const { all, targets = [] } = data?.answer ?? {}
</script>

{error && <Callout tone="warning">{error}</Callout>}
{!data && !error && <Skeleton height={160} />}

{all && <Table
  columns={[{ key: "name", label: "Name" }, { key: "sold", label: "Sold", align: "right" }, { key: "target", label: "Target", align: "right" }]}
  rows={targets}
/>}
{data && !all && targets.map(({ target, sold }) => <Grid columns={2}>
  <Stat label="You sold" value={sold} />
  <Stat label="Your target" value={target} change={sold < target ? target - sold + " to go" : "Reached"} tone={sold < target ? "neutral" : "success"} />
</Grid>)}
{data && !targets.length && <Text tone="muted">There is no target for you here.</Text>}

{targets.length > 0 && <Text size="sm" tone="muted">{all ? "The others see only their own." : "Only you and the admins see this."}</Text>}
```

- When they see less than others, say on the page who sees it, as in the last line. Then nobody wonders whether the numbers are for everyone.
- Save it with save_page. Then tell the person in one sentence who sees what, and that they share the page with the button on it.
