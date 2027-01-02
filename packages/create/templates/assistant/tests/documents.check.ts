import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { call, cookieOf, member, people } from "./app.ts";
import { open, startLocalAssistant, until, words } from "./browser.ts";

const { LiveCopy } = await import("../lib/live/copy.ts");
const { liveKind } = await import("../lib/live/kinds.ts");
const { wordText } = await import("../lib/office/word.ts");
type LiveName = Parameters<typeof liveKind>[0];
type Document = import("../lib/documents.ts").Document;
type DocumentEvent = import("../lib/rooms.ts").DocumentEvent;
type Here = import("../lib/rooms.ts").Here;

let ada = "", tao = "", lea = "", stop: () => Promise<void>;
before(async () => {
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  tao = (await member(ada, "Tao", { team: (await people(ada))[0]!.team })).cookie;
  lea = (await member(ada, "Lea", { team: "Shop" })).cookie;
});

after(() => stop());

const ok = async <Answer>(response: Response) => { const answer = await response.json(); assert(response.ok, JSON.stringify(answer)); return answer as Answer; };
const make = async (cookie: string, body: object) => (await ok<{ document: Document }>(await call("POST", "/api/documents/new", { cookie, body }))).document;
const change = async (cookie: string, { id }: Document, body: object) => ok<Document>(await call("PATCH", `/api/documents/${id}`, { cookie, body }));
const look = async (cookie: string, { id }: Document) => ok<Document>(await call("GET", `/api/documents/${id}`, { cookie }));
const fileOf = async (cookie: string, { id }: Document) => new Uint8Array(await (await call("GET", `/api/documents/${id}/file`, { cookie })).arrayBuffer());
const textOf = async (cookie: string, document: Document) => new TextDecoder().decode(await fileOf(cookie, document));

/** One tab of a browser that has a document open, the way `lib/live/session.ts` does it. */
class Tab<State> {
  static #count = 0;
  readonly page = `tab${Tab.#count++}-of-the-test`;
  readonly visit = `${this.page}-visit`;
  copy!: InstanceType<typeof LiveCopy<State>>;
  people: Here[] = [];
  saved = -1;
  gone = false;
  room = "";
  mayChange = false;
  #closed = new AbortController();
  readonly cookie: string;
  readonly document: Document;
  constructor(cookie: string, document: Document) { this.cookie = cookie; this.document = document; }

  async open() {
    this.#closed = new AbortController();
    const { body } = await call("GET", `/api/groups/live?page=${this.page}`, { cookie: this.cookie, signal: this.#closed.signal });
    const waiting: DocumentEvent[] = [];
    let hear = (event: DocumentEvent) => void waiting.push(event);
    void this.#read(body!, event => hear(event));
    const opened = await this.post<{ room: string; people: Here[]; mayChange: boolean; start?: { at: number; change?: unknown }; missed?: Parameters<InstanceType<typeof LiveCopy>["receive"]>[0][] }>({ do: "open", visit: this.visit, ...this.room && { room: this.room, at: this.copy.at } });
    if (opened.missed) for (const missed of opened.missed) this.copy.receive(missed);
    else {
      const kind = await liveKind(this.document.kind as LiveName) as unknown as ConstructorParameters<typeof LiveCopy<State>>[0];
      const file = new Uint8Array(await (await call("GET", `/api/documents/${this.document.id}/live?room=${opened.room}`, { cookie: this.cookie })).arrayBuffer());
      const first = await kind.read(file);
      this.copy = new LiveCopy(kind, this.page.slice(0, 12) + opened.room, opened.start!.at, opened.start!.change === undefined ? first : kind.changed(first, opened.start!.change));
    }
    Object.assign(this, { room: opened.room, people: opened.people, mayChange: opened.mayChange });
    hear = ({ event }) => {
      if (event.type === "change") { this.copy.receive(event.joined); void this.send(); }
      else if (event.type === "people") this.people = event.people;
      else if (event.type === "saved") this.saved = event.at;
      else if (event.type === "gone") this.gone = true;
      else if (event.type === "again") { this.#closed.abort(); void this.open(); }
      else if (event.type === "cursor") this.people = this.people.map(each => each.page === event.page ? { ...each, cursor: event.cursor } : each);
    };
    for (const event of waiting) hear(event);
    void this.send(true);
    return this;
  }
  async #read(body: ReadableStream<Uint8Array>, hear: (event: DocumentEvent) => void) {
    let text = "";
    for await (const part of body.pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>)) {
      text += part;
      const events = text.split("\n\n");
      text = events.pop()!;
      for (const event of events) if (event.startsWith("data: ")) { const read = JSON.parse(event.slice(6)) as DocumentEvent | { kind: "groups" }; if (read.kind === "document") hear(read); }
    }
  }
  async post<Answer>(body: object) { return ok<Answer>(await call("POST", `/api/documents/${this.document.id}/live`, { cookie: this.cookie, body: { page: this.page, ...body } })); }
  async send(again = false) {
    const message = again && this.copy.open || this.copy.send();
    if (!message) return;
    const { page: copy, ...sent } = message;
    await this.post({ do: "change", room: this.room, copy, ...sent });
  }
  type(state: State) { this.copy.change(state); return this.send(); }
  /** The computer goes to sleep. */
  cut() { this.#closed.abort(); }
}

test("two people write in the same text, and both end with all of it", async () => {
  const text = await make(ada, { name: "Plan", markdown: "# Plan\n\nWe start in May.\n\nWe end in June.\n" });
  assert.deepEqual([text.name, text.kind, text.mayChange], ["Plan.md", "markdown", true]);
  assert.equal((await call("GET", `/api/documents/${text.id}`, { cookie: tao })).status, 404);
  await change(ada, text, { shared: { teams: ["Office"] }, open: true });
  const [a, b] = [await new Tab<string>(ada, text).open(), await new Tab<string>(tao, text).open()];
  await until(() => a.people.length === 2);
  assert.deepEqual(a.people.map(({ name }) => name), ["Ada Spoke", "Tao"]);

  await Promise.all([a.type(a.copy.current.replace("in May", "early in May")), b.type(b.copy.current.replace("in June", "in July").concat("\nTao writes the rest.\n"))]);
  const both = "# Plan\n\nWe start early in May.\n\nWe end in July.\n\nTao writes the rest.\n";
  await until(() => a.copy.current === both && b.copy.current === both);

  a.copy.undo();
  await a.send();
  await until(() => b.copy.current === both.replace("early ", ""));
  assert.match(b.copy.current, /in July/u, "taking back leaves what the other one wrote");

  await b.post({ do: "point", room: b.room, cursor: { at: 4 } });
  await until(() => a.people.some(({ cursor }) => cursor !== undefined));
  await until(() => a.saved === a.copy.at);
  assert.equal(await textOf(tao, text), b.copy.current);
  a.cut(); b.cut();
});

test("the assistant changes a document that somebody is writing in", async () => {
  const text = await make(ada, { name: "Notes", markdown: "# Notes\n\nOne.\n\nTwo.\n" });
  const tab = await new Tab<string>(ada, text).open();
  tab.copy.change(tab.copy.current.replace("One.", "One and a half."));
  const { document: answer } = await ok<{ document: Document }>(await call("POST", `/api/documents/${text.id}/changes`, { cookie: ada, body: { changes: [{ replace: "Two.", with: "Two, says the assistant." }] } }));
  assert.equal(answer.version, 2);
  await tab.send();
  await until(() => tab.copy.current.includes("assistant") && !tab.copy.waiting);
  assert.equal(tab.copy.current, "# Notes\n\nOne and a half.\n\nTwo, says the assistant.\n");
  await until(() => tab.saved === tab.copy.at);
  const { versions } = await look(ada, text);
  assert.deepEqual(versions.map(({ by }) => by), ["Ada Spoke", "Pebble", "Ada Spoke"], "what the assistant did is a version of its own");
  // An earlier version comes back for everybody who has it open.
  await change(ada, text, { bringBack: 1 });
  await until(() => tab.copy.current === "# Notes\n\nOne.\n\nTwo.\n");
  tab.cut();
});

test("what somebody writes while the line is cut is there when it comes back", async () => {
  const text = await make(ada, { name: "Away", markdown: "One.\n\nTwo.\n" });
  await change(ada, text, { shared: { teams: ["Office"] }, open: true });
  const [a, b] = [await new Tab<string>(ada, text).open(), await new Tab<string>(tao, text).open()];
  b.cut();
  await until(() => a.people.length === 1);
  await a.type("One, says Ada.\n\nTwo.\n");
  b.copy.change("One.\n\nTwo, says Tao.\n");
  await b.open();
  await until(() => a.copy.current === "One, says Ada.\n\nTwo, says Tao.\n" && b.copy.current === a.copy.current);
  a.cut(); b.cut();
});

test("somebody who left while the app was still busy is not shown in the document", async () => {
  const { whileClosed } = await import("../lib/rooms.ts");
  const listen = (page: string, signal: AbortSignal) => call("GET", `/api/groups/live?page=${page}`, { cookie: ada, signal });
  const open = async (page: string, { id }: Document) => (await call("POST", `/api/documents/${id}/live`, { cookie: ada, body: { do: "open", page, visit: page } })).status;
  const [quick, slow] = [await make(ada, { name: "Quick", markdown: "# Quick\n" }), await make(ada, { name: "Slow", markdown: "# Slow\n" })];

  const early = new AbortController(), line = listen("left-at-once", early.signal);
  early.abort();
  await line;
  assert.equal(await open("left-at-once", quick), 409);

  const late = new AbortController();
  await listen("left-while-it-opened", late.signal);
  let read = () => {};
  const held = whileClosed(slow.id, () => new Promise<void>(resolve => { read = resolve; })), opened = open("left-while-it-opened", slow);
  await new Promise(resolve => setTimeout(resolve, 100));
  late.abort();
  read();
  assert.equal(await held, true);
  assert.equal(await opened, 409);
});

test("a Word document keeps what each of them changed in it", async () => {
  const word = await make(ada, { name: "Letter", word: { markdown: "# Letter\n\nDear all,\n\nWe open on Monday.\n" } });
  await change(ada, word, { shared: { teams: ["Office"] }, open: true });
  const tab = await new Tab<unknown>(tao, word).open();
  await ok(await call("POST", `/api/documents/${word.id}/changes`, { cookie: ada, body: { changes: [{ replace: "Monday", with: "Tuesday" }] } }));
  await ok(await call("POST", `/api/documents/${word.id}/changes`, { cookie: tao, body: { changes: [{ replace: "Dear all", with: "Dear friends" }] } }));
  await until(() => tab.copy.at === 2);
  const [here, kept] = [wordText(await tab.copy.kind.write(tab.copy.current)), wordText(await fileOf(ada, word))];
  assert.match(here, /Dear friends[\s\S]*Tuesday/u);
  assert.equal(here, kept);
  tab.cut();
});

test("who may only read can't change it, and who may not open it any more leaves", async () => {
  const text = await make(ada, { name: "Rules", markdown: "Be kind.\n" });
  await change(ada, text, { shared: { everyone: true } });
  const tab = await new Tab<string>(lea, text).open();
  assert.equal(tab.mayChange, false);
  tab.copy.change("Be late.\n");
  await assert.rejects(tab.send(), /Only Ada Spoke can change this/u);
  assert.equal(await textOf(ada, text), "Be kind.\n");
  await change(ada, text, { shared: { teams: ["Office"] } });
  await until(() => tab.gone);
  assert.equal((await call("GET", `/api/documents/${text.id}/file`, { cookie: lea })).status, 404);
  tab.cut();
  const { id } = (await people(ada)).find(({ name }) => name === "Lea")!;
  await change(ada, text, { shared: { people: [id] }, open: true });
  const { mayChange, shared } = await look(lea, text);
  assert.deepEqual([mayChange, shared, (await call("GET", `/api/documents/${text.id}`, { cookie: tao })).status], [true, { everyone: false, teams: [], people: [] }, 404], "one person, and not their team or the owner's");
});

test("whoever gets a document while it is open gets it as it is then, and not what was taken out before", async () => {
  const text = await make(ada, { name: "Pay", markdown: "# Pay\n\nIvo gets 900.\n" });
  const tab = await new Tab<string>(ada, text).open(), { room } = tab;
  await tab.type("# Pay\n\nIvo gets 900.\n\nUna gets 800.\n");
  await until(() => !tab.copy.waiting);
  // Nothing of this is saved yet when she shares it.
  await tab.type("# Pay\n\nAsk me.\n");
  await change(ada, text, { shared: { everyone: true } });
  await until(() => tab.room !== room && tab.copy.current === "# Pay\n\nAsk me.\n");
  const signal = new AbortController(), page = "page-of-lea";
  await call("GET", `/api/groups/live?page=${page}`, { cookie: lea, signal: signal.signal });
  // Also when her page says that it was there from the start.
  for (const before of [{}, { room, at: 0 }, { room: tab.room, at: 0 }]) {
    const opened = await ok<{ room: string }>(await call("POST", `/api/documents/${text.id}/live`, { cookie: lea, body: { do: "open", page, visit: page, ...before } }));
    const first = await (await call("GET", `/api/documents/${text.id}/live?room=${opened.room}`, { cookie: lea })).text();
    assert.doesNotMatch(JSON.stringify(opened) + first, /900|800/u);
  }
  signal.abort();

  // Ada goes on, and what she shares with nobody new disturbs nobody.
  const reader = await new Tab<string>(lea, text).open(), now = tab.room;
  await tab.type("# Pay\n\nAsk me, or Ivo.\n");
  await until(() => reader.copy.current === "# Pay\n\nAsk me, or Ivo.\n");
  await change(ada, text, { shared: { everyone: true }, open: true });
  assert.deepEqual([tab.room, reader.gone], [now, false]);
  tab.cut(); reader.cut();
});

test("a page hears only of documents that its own person has open", async () => {
  const text = await make(ada, { name: "Mine", markdown: "One.\n" }), tab = await new Tab<string>(ada, text).open(), closed = new AbortController();
  // Everybody who has a document open with somebody knows the id of that page.
  const { body } = await call("GET", `/api/groups/live?page=${tab.page}`, { cookie: lea, signal: closed.signal });
  let heard = "";
  void (async () => { for await (const part of body!) heard += new TextDecoder().decode(part); })();
  await tab.type("One and two.\n");
  await until(() => tab.saved === tab.copy.at);
  closed.abort();
  assert.match(heard, /"kind":"groups"/u);
  assert.doesNotMatch(heard, /"kind":"document"/u);
  assert.equal(tab.people.length, 1, "and when it closes, the other one stays");
  tab.cut();
});

test("somebody who goes to another team, or is blocked, leaves the documents they have open", async () => {
  const ivo = await member(ada, "Ivo", { team: "Office" }), set = (body: object) => call("PATCH", `/api/people/${ivo.id}`, { cookie: ada, body });
  const [team, all] = [await make(ada, { name: "Team", markdown: "One.\n" }), await make(ada, { name: "All", markdown: "One.\n" })];
  await change(ada, team, { shared: { teams: ["Office"] } });
  await change(ada, all, { shared: { everyone: true } });
  const [a, b] = [await new Tab<string>(ivo.cookie, team).open(), await new Tab<string>(ivo.cookie, all).open()];
  await set({ team: "Shop" });
  await until(() => a.gone);
  assert.equal(b.gone, false);
  await set({ blocked: true });
  await until(() => b.gone);
  a.cut(); b.cut();
});

test("what somebody wrote while they could change it is saved, and nothing that comes after", async () => {
  const text = await make(ada, { name: "Shared", markdown: "One.\n" });
  await change(ada, text, { shared: { teams: ["Office"] }, open: true });
  const [a, b] = [await new Tab<string>(ada, text).open(), await new Tab<string>(tao, text).open()];
  await b.type("One, says Tao.\n");
  await change(ada, text, { open: false });
  await until(() => a.copy.at === 1 && a.saved === 1);
  assert.equal(await textOf(ada, text), "One, says Tao.\n");

  // To make the new file takes a while, and meanwhile Ada takes the right away. It is the same when nobody has it open.
  const { rewrite } = await import("../lib/documents.ts"), { owner: { team } } = text, { id } = (await people(ada)).find(({ name }) => name === "Tao")!;
  const late = async () => {
    await change(ada, text, { open: true });
    return rewrite({ id, team }, text.id, async () => { await change(ada, text, { open: false }); return new TextEncoder().encode("Too late.\n"); });
  };
  await assert.rejects(late(), /Only Ada Spoke can change this/u);
  assert.equal(a.copy.current, "One, says Tao.\n", "nobody saw it");
  const { roomOf } = await import("../lib/rooms.ts");
  for (const tab of [a, b]) { await tab.post({ do: "leave", visit: tab.visit }); tab.cut(); }
  await (await roomOf(text.id))!.close();
  await assert.rejects(late(), /Only Ada Spoke can change this/u);
  assert.equal(await textOf(ada, text), "One, says Tao.\n");
  assert.equal((await call("PATCH", `/api/documents/${text.id}`, { cookie: ada, body: { sharing: "me" } })).status, 400, "what the app doesn't know it refuses");
});

test("a browser keeps a picture, and asks each time whether the person may still see it", async () => {
  const text = await make(ada, { name: "Pictures", markdown: "One.\n" });
  const dot = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const { address } = await ok<{ address: string }>(await call("POST", `/api/documents/${text.id}/pictures`, { cookie: ada, file: new Blob([dot]) }));
  await change(ada, text, { shared: { everyone: true } });
  const first = await call("GET", address, { cookie: lea }), headers = { "if-none-match": first.headers.get("etag")! };
  assert.deepEqual([first.status, first.headers.get("cache-control"), Buffer.from(await first.arrayBuffer()).equals(dot)], [200, "private, no-cache", true]);
  const again = async (cookie?: string) => (await call("GET", address, { cookie, headers })).status;
  assert.deepEqual([await again(lea), await again()], [304, 401]);
  await change(ada, text, { shared: {} });
  assert.equal(await again(lea), 404);
});

const letter = "# Offer\n\nThank you for your visit.\n\n## What you get\n\nTwelve City 2.\n\n## Delivery\n\nIn March.";

test("what the assistant writes arrives piece by piece, and never twice", async () => {
  const write = (call: string, markdown: string, writing?: true) => make(ada, { name: "Offer", word: { markdown }, call, ...writing && { writing } });
  const begun = await write("call-1", letter.slice(0, letter.indexOf("## What")), true);
  const read = async () => wordText(await fileOf(ada, begun));
  assert.match(await read(), /Thank you for your visit\.$/u);
  // The page loaded again, and sends what is there already.
  const [again, further] = await Promise.all([write("call-1", letter.slice(0, letter.indexOf("## What")), true), write("call-1", letter.slice(0, letter.indexOf("## Delivery")), true)]);
  assert.deepEqual([again.id, further.id], [begun.id, begun.id]);
  assert.equal((await call("POST", `/api/documents/${begun.id}/changes`, { cookie: tao, body: { changes: [{ replace: "a", with: "b" }] } })).status, 404);
  // Ada changes a word while it is being written.
  await ok(await call("POST", `/api/documents/${begun.id}/changes`, { cookie: ada, body: { changes: [{ replace: "Twelve", with: "Twenty" }] } }));
  await write("call-1", letter);
  await write("call-1", letter);
  assert.equal(await read(), "1 (Title): Offer\n2: Thank you for your visit.\n3: # What you get\n4: Twenty City 2.\n5: # Delivery\n6: In March.");
  assert.deepEqual((await look(ada, begun)).versions.map(({ version }) => version).length, 2, "the pieces make no versions, only the change in between does");
  assert.notEqual((await write("call-2", letter)).id, begun.id);
  assert.equal((await call("POST", "/api/documents/new", { cookie: ada, body: { name: "x", slides: [{ title: "a", chart: { kind: "donut" } }] } })).status, 400);
});

test("somebody can open a document in the middle of a change, or leave it then", async () => {
  const plan = await make(ada, { name: "Plan", markdown: "# Plan" });
  const { rewrite } = await import("../lib/documents.ts"), { roomOf } = await import("../lib/rooms.ts"), { owner: { id }, version } = await look(ada, plan);
  const add = (words: string, meanwhile: () => unknown) => rewrite({ id, team: "" }, plan.id, async data => {
    void meanwhile();
    await new Promise(resolve => setTimeout(resolve, 100));
    return new TextEncoder().encode(`${new TextDecoder().decode(data).trimEnd()}\n\n${words}\n`);
  }, { assistant: true });
  const tab = new Tab<string>(ada, plan);
  let opened!: Promise<unknown>;
  await add("One.", () => opened = tab.open());
  await opened;
  assert.equal(tab.copy.current, "# Plan\n\nOne.\n");
  await add("Two.", async () => { tab.cut(); await tab.post({ do: "leave", visit: tab.visit }); await (await roomOf(plan.id))!.close(); });
  await add("Three.", () => {});
  assert.equal(await textOf(ada, plan), "# Plan\n\nOne.\n\nTwo.\n\nThree.\n");
  assert.equal((await look(ada, plan)).version, version + 3);
});

test("the assistant hears of a mistake in a flowchart, and when it is gone", async () => {
  const flow = (end: string) => `# Orders\n\n\`\`\`mermaid\nflowchart TD\n  A[Order] --> B[Sent${end}\n\`\`\`\n`;
  const made = await ok<{ document: Document; errors?: string[] }>(await call("POST", "/api/documents/new", { cookie: ada, body: { name: "Orders", markdown: flow("") } }));
  assert.match(made.errors![0]!, /^Block 2: /u);
  const mended = await ok<{ errors?: string[] }>(await call("POST", `/api/documents/${made.document.id}/changes`, { cookie: ada, body: { changes: [{ replace: "Sent", with: "Sent]" }] } }));
  assert.equal(mended.errors, undefined);
  assert.equal(await textOf(ada, made.document), flow("]"));
});

test("what the assistant wrote stays when its last part is refused", async () => {
  const page = await open(ada), { Writing } = await import("../lib/writing.ts");
  const begun: Document[] = [], writing = new Writing((_, document) => begun.push(document));
  const text = JSON.stringify({ name: "Letter", markdown: "# Letter\n\nDear Bo,\n\nThank you." });
  await page.as(async () => {
    const chunks = [{ type: "tool-input-start", toolCallId: "letter", toolName: "make_document" }, { type: "tool-input-delta", toolCallId: "letter", inputTextDelta: text }] as const;
    await writing.watch(new ReadableStream({ start(on) { for (const chunk of chunks) on.enqueue(chunk); on.close(); } })).pipeTo(new WritableStream());
    await until(() => begun.length);
    const { document, problem } = await writing.finish("letter", { name: "Letter", markdown: 5 });
    assert.equal(document.id, begun[0]!.id);
    assert.match(problem!, /change_document/u);
    assert.equal((await textOf(ada, document)).trimEnd(), "# Letter\n\nDear Bo,");
  });
});

test("the assistant writes a document in a conversation, reads it again and changes it", async () => {
  const page = await open(ada), id = page.main();
  const screen = await page.say(id, "Write an offer for Mori Cycles as a Word document");
  const card = screen.find(entry => entry.kind === "document")!;
  assert(card.kind === "document" && card.did === "made" && card.name === "Offer for Mori Cycles" && card.is === "word" && !card.writing);
  assert.deepEqual(page.state.shown, { chat: id, kind: "document", id: card.document }, "it opens beside the conversation");
  assert.deepEqual(page.state.drafts, {});
  const changed = await page.say(id, `[Offer for Mori Cycles.docx](/documents/${card.document})\n\nreplace "Lyon" with "Paris"`);
  assert.equal(words(changed).at(-1), 'It says "Paris" now.');
  const you = changed.findLast(({ kind }) => kind === "you")!;
  assert(you.kind === "you" && you.text === 'replace "Lyon" with "Paris"' && you.documents?.[0]?.id === card.document, "the page shows the document, and not its link");
  assert.match(wordText(await fileOf(ada, { id: card.document! } as Document)), /Paris/u);
  assert.equal((await call("GET", `/api/documents/${card.document}`, { cookie: tao })).status, 404, "what the assistant makes is only the person's own");
  // What can't be done comes back to the assistant, and it says so.
  assert.match(words(await page.say(id, 'change "Paris" to "Nantes"')).at(-1)!, /Nantes/u, "the one it worked on last");
  assert.match(words(await page.say(id, `[Offer for Mori Cycles.docx](/documents/${card.document})\n\nreplace "Berlin" with "Rome"`)).at(-1)!, /Rome|didn't|can't/u);
});

test("a file from a conversation is one document, however often it is opened", async () => {
  const add = (source: string) => call("POST", `/api/documents?${new URLSearchParams({ name: "prices.csv", source })}`, { cookie: ada, file: new Blob(["bike,price\nCity 2,890"]), headers: { "content-type": "text/csv" } }).then(ok<Document>);
  const [one, again, other] = [await add("file:a"), await add("file:a"), await add("file:b")];
  assert.equal(one.id, again.id);
  assert.notEqual(one.id, other.id);
  const found = await ok<Document[]>(await call("GET", "/api/documents?search=prices", { cookie: ada }));
  assert.equal(found.length, 2);
  assert.deepEqual(await ok<Document[]>(await call("GET", "/api/documents?search=prices", { cookie: tao })), []);
});
