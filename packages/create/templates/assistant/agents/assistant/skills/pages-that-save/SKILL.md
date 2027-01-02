---
name: pages-that-save
description: Make a page where people enter something that stays, such as a form, also with photos or files, a list that a team fills in, bookings, votes, a checklist or notes on an order. Read it before you call write_function for one.
---

The page has a database of its own. Everybody who can open it can save in it, under their own name, and sees what the others saved. You have no part in that, so it costs nothing and goes on when you are not here.

What the show-and-keep skill says about a page holds here too.

Call open_page without an id first, and find_databases. open_page lists the person's pages. When one is about the same thing, change that one, as the live-pages skill says under "Change", and make no second one. With the same `store`, everything that people entered stays. When the page is somebody else's, this person can't change it, and a page of their own can't save with its function. Write a new function for it. With its `store`, when this person may change that database, it has the same rows. Otherwise it gets a `store` of its own, and then say that it begins empty. Another page can use the same database too, one of those that find_databases has, and `store` takes its name, or its id when a colleague shares it and lets this person change it.

The SQL here is for SQLite. When find_databases says "PostgreSQL" for the database, or in `newOnes` for a new one, read the postgres skill before you write the function.

When they have a list in Excel to begin with, make the page for the same columns and never type the rows. Show it and save it, and then bring them in as the databases skill says.

## The function

One file does both: what it exports as its default reads, and `save` writes.

```ts
const table = (db) => db.query(`create table if not exists repairs (
  id integer primary key, item text, problem text, by text, email text, at integer, done_by text, done_at integer
)`);

export default async ({ input, db }) => {
  await table(db);
  const { search = "", most = 100 } = input;
  const repairs = await db.query(`select id, item, problem, by, at, done_by as doneBy from repairs
    where lower(item || ' ' || problem) like lower('%' || :search || '%') order by done_at is not null, id desc limit :most`, { search: search.trim(), most });
  const [{ total, open }] = await db.query("select count(*) as total, count(*) - count(done_at) as open from repairs");
  return { repairs, total, open };
};

export async function save({ input, viewer, db }) {
  await table(db);
  if (input.add) {
    const item = String(input.add.item ?? "").trim(), problem = String(input.add.problem ?? "").trim();
    if (!item) throw new Error("Say what needs a repair.");
    await db.query("insert into repairs (item, problem, by, email, at) values (?, ?, ?, ?, ?)", [item, problem, viewer.name, viewer.email, Date.now()]);
  } else if (input.done) {
    const [repair] = await db.query("update repairs set done_by = ?, done_at = ? where id = ? and done_at is null returning id", [viewer.name, Date.now(), input.done]);
    if (!repair) throw new Error("Somebody was faster. This one is done.");
  } else if (input.remove) {
    const [repair] = await db.query("select email from repairs where id = ?", [input.remove]);
    if (repair && repair.email !== viewer.email && viewer.role !== "admin") throw new Error("Only the person who added it can remove it.");
    await db.query("delete from repairs where id = ?", [input.remove]);
  }
}
```

Give it to write_function with a `store` and with `saves`, which is one example for each thing that `save` does, in an order that works: `{ store: "repairs", saves: [{ add: { item: "Printer 2", problem: "The paper jams" } }, { done: 1 }, { remove: 1 }] }`.

- `save` gets `{ input, viewer, db }`. `input` is what the page sends.
- `viewer` is the person who pressed the button, `{ id, name, email, team, role }`, from their sign-in. So the page never asks for a name, and never sends one. Write the name down with what they saved, and the email too when only they may change it.
- Everybody who can open the page can save. When only some may do a thing, check it in `save`, by the role, the team, the email or the id. Never go by the name, because people choose that themselves. A button that isn't there protects nothing.
- `throw new Error("…")` refuses, and the person reads your words. Then nothing of this `save` is kept. Until it ends nobody else saves, so what it looked up is still true when it writes. That keeps two people from booking the same thing.
- `save` reads no server and no `data`. What it returns goes to the page. Often that is nothing.
- `await db.query(sql, values)` runs one statement and returns its rows. The live-pages skill says more, also how a new column gets into a table that is there.
- Today is `select date('now', 'localtime') as today`, and the hour `new Date().getHours()`, both where the person is. `toISOString()` gives the day in UTC, which can be yesterday.
- **A list that grows** goes to the page a part at a time. A page draws about 300 rows well. With many more it doesn't open. So give each query a `limit`, and search, sort and count in the database, as here: a search in the page finds only what it loaded. This goes for the history of who did what too.
- All see the same list here. When each person should see only their own part, set `perPerson` and go by `viewer` in the default function too, as the for-each-person skill says.
- When people want to hear of something new, such as each new booking, add `notifies`, for a notification on their devices. For something you should look at and explain, such as each evening what is still open, add a `schedule` and `wakes`. The live-pages skill says how.

write_function tries your examples in an empty database, so what the first one adds has the id 1, however long the page has been in use. Nothing of them stays. `saves` has what each one returned, and `answerAfter` what the page reads after them. `careful` names a query that nothing limits. In `others`, people with another role and of another team, who don't exist, try each one right before you do, such as to remove what this person added. Read that: can they do only what they should?

## The page

```
<script>
const list = "fn_000000000000"
const [turn, setTurn] = useState(0)
useEffect(() => {
  const timer = setInterval(() => setTurn((turn) => turn + 1), 15_000)
  return () => clearInterval(timer)
}, [])
const [words, setWords] = useState("")
const [search, setSearch] = useState("")
const [most, setMost] = useState(100)
useEffect(() => {
  const timer = setTimeout(() => setSearch(words), 300)
  return () => clearTimeout(timer)
}, [words])
const { data, error } = useQuery("run", { function: list, input: { search, most }, turn })
const [busy, setBusy] = useState(false)
const [problem, setProblem] = useState("")
const save = async (input) => {
  setBusy(true)
  setProblem("")
  try {
    await actions.save({ function: list, input })
    return true
  } catch (error) {
    setProblem(error.message)
  } finally {
    setTurn((turn) => turn + 1)
    setBusy(false)
  }
}
const [item, setItem] = useState("")
const [what, setWhat] = useState("")
const add = async () => {
  if (await save({ add: { item, problem: what } })) {
    setItem("")
    setWhat("")
  }
}
</script>

<Grid columns={2}>
  <TextInput label="What needs a repair?" placeholder="Printer 2" value={item} onChange={setItem} />
  <TextInput label="What is wrong?" placeholder="The paper jams" value={what} onChange={setWhat} onSubmit={add} />
</Grid>
<Button disabled={busy || !item.trim()} onClick={add}>Add</Button>

{problem && <Callout tone="danger">{problem}</Callout>}
{error && <Callout tone="warning">{error}</Callout>}
{!data && !error && <Skeleton height={240} />}

<script>
const { repairs = [], total = 0 } = data?.answer ?? {}
const open = repairs.filter((repair) => !repair.doneBy)
const done = repairs.filter((repair) => repair.doneBy)
const day = (at) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })
</script>

{(total > 10 || words) && <TextInput label="Search" value={words} onChange={setWords} />}
{data && <Text tone="muted">{data.answer.open ? data.answer.open + " open" : "Nothing to repair."}</Text>}

{open.length > 0 && <Table columns={["Repair", ""]}>
  {open.map((repair) => <TableRow key={repair.id}>
    <TableCell>
      <Stack gap="none">
        <Text weight="medium">{repair.item}</Text>
        {repair.problem && <Text>{repair.problem}</Text>}
        <Text size="sm" tone="muted">{repair.by}, {day(repair.at)}</Text>
      </Stack>
    </TableCell>
    <TableCell align="right"><Button size="sm" variant="outline" disabled={busy} onClick={() => save({ done: repair.id })}>Done</Button></TableCell>
  </TableRow>)}
</Table>}

{done.length > 0 && <Accordion>
  <AccordionItem title={"Done (" + done.length + ")"}>
    <Table columns={["Repair", "Done by"]} rows={done.map((repair) => ({ Repair: repair.item, "Done by": repair.doneBy }))} />
  </AccordionItem>
</Accordion>}

{repairs.length === most && most < 300 && <Button variant="outline" onClick={() => setMost(most + 100)}>Show more</Button>}
```

- Save with `await actions.save({ function: "<its id>", input })`, only after the person pressed or entered something. Then ask again with a new `turn`, also when it was refused, since somebody else may have been faster. The answer has what was saved, at once.
- Turn the buttons off while it saves, so nobody saves twice. When it fails, show the words and keep what the person typed.
- Ask again every 15 seconds or so, so that they see what the others save.
- Search a moment after the last letter, as `words` and `search` do here, so it doesn't ask for each one.
- On a phone a table has room for two columns beside each other, or three short ones. So put who and when under the name, as here, and the button last.
- Ask only for what you need. Take a `Select` where the choices are known, and a `DateInput` for a day. It has the day as "2026-12-31", which is also how to keep it.
- To end one thing that people could do, such as a vote, write the function anew and have `save` refuse it. Without its button alone, a page that is still open somewhere goes on with it.
- Before something that can't be taken back, such as removing what somebody else wrote, ask in a `Dialog`.

## Photos and files

`FileInput` takes them, on a phone also from the camera, and `Files` shows them. Say that a page has a photo with each repair:

```
const [photos, setPhotos] = useState([])

<FileInput label="Photos" photos value={photos} onChange={setPhotos} />

{repair.photos && <Files files={repair.photos} />}
```

- The page sends the list as it is, `{ add: { item, problem, photos } }`, and sets it to `[]` once it is saved. Saving waits for the files that are still on their way.
- In the database it is one column of type text, with `JSON.stringify(input.add.photos ?? [])`. `Files` takes that text as it is. Each file in it is `{ id, name, type, size }`. The app checks these, so `save` only checks what the page needs, such as one photo at least. Count with `json_array_length(photos)`.
- In `saves`, an example is `{ id: "file_00000000000000000000000000000000", name: "wheel.jpg", type: "image/jpeg", size: 412000 }`.
- A file opens for whoever gets it from the function, and for whoever may read the whole database. So when only some people should see a photo, leave its row out for the others, as the for-each-person skill says.
- Without `photos` it takes any file, such as a PDF. `single` is for one file, such as a delivery note. Put `Files` under the words of a row, and not into a narrow column. For one picture as large as its card, take `<Image src={"/api/files/" + photo.id} alt={photo.name} ratio="landscape" />`.
- Files belong to their page. They are in no list of documents or databases. The person whose page it is has all of them under Uploads in its ⋯ menu. A removed row takes its files with it.
- try_page puts examples into it, which are not sent. For the person it takes files once the page is saved, and not in the chat.

show_ui runs the real function, and what the person saves there stays. try_page has a copy of the database, which goes away afterwards. So use the page there from the beginning to the end: add something, go on with it, and do one thing that `save` refuses. Then keep it with save_page, and tell the person in one sentence who can do what, and that they share the page with the button on it. Data in the menu of the page (⋯) has all that people enter. To let a colleague's assistant answer questions from it, they share the database there too.
