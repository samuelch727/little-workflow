import assert from "node:assert/strict";
import { createDecipheriv, createHmac, hkdfSync } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import type { UIMessage } from "ai";
import { drizzle } from "drizzle-orm/node-sqlite";
import { migrate } from "drizzle-orm/node-sqlite/migrator";
import type { AssistantForm } from "../lib/assistants.ts";
import { call, connect, cookieOf, member, root, site } from "./app.ts";
import { open, startLocalAssistant, until, words } from "./browser.ts";

const { sharedInstructions } = await import("../agents/assistant/shared.ts");
const { chatsWith, isClosed, presenceOf, whoIs } = await import("../lib/assistant.ts");
const { assistantsOf } = await import("../lib/assistants.ts");
const { whenWords } = await import("../lib/dates.ts");
const { entriesOf } = await import("../lib/entries.ts");
const { memoryPage } = await import("../lib/memory.ts");
const { personFrom } = await import("../lib/people.ts");

let stop = async () => {};
let ada = "", tao: Member, una: Member, eva: Member;
type Member = Awaited<ReturnType<typeof member>>;
before(async () => {
  stop = await startLocalAssistant();
  ada = cookieOf(await call("POST", "/api/sign-up", { body: { name: "Ada Spoke", email: "ada@company.example", password: "wheels and gears" } }));
  [tao, una, eva] = [await member(ada, "Tao"), await member(ada, "Una"), await member(ada, "Eva", { team: "Field" })];
});
after(() => stop());

const finance: AssistantForm = { name: "Finance", does: "Invoices, payments and travel costs", stone: 2, people: [], team: false, writers: null };
/** Makes one, the way the form does. */
async function make(cookie: string, change: Partial<AssistantForm>) {
  const response = await call("POST", "/api/assistants", { cookie, body: { ...finance, ...change } });
  assert.equal(response.status, 200);
  return (await response.json() as { id: string }).id;
}
const as = async (cookie: string) => (await personFrom(new Headers({ cookie })))!;
const has = async (cookie: string) => assistantsOf(await as(cookie)).map(({ name }) => name);
const status = async (method: string, path: string, cookie: string, body?: object) => (await call(method, path, { cookie, body })).status;
/** What it knows, as the panel beside the conversation shows it. */
const knows = async (cookie: string, id: string) => {
  const { part } = await (await call("GET", `/api/assistants/${id}`, { cookie })).json() as { part: { notes: { id: string; line: string; by?: string }[]; forget: boolean } };
  return { ...part, lines: part.notes.map(({ line, by }) => `${by}: ${line}`) };
};
/** Waits until it knows something. On this computer a memory is there a moment before the name of who taught it. */
const learned = (cookie: string, id: string) => until(async () => {
  const { notes } = await knows(cookie, id);
  return notes.length > 0 && notes.every(({ by }) => by);
});

test("everyone on the list has the assistant and what it learned, and nobody reads another person's messages", async () => {
  const id = await make(tao.cookie, { people: [una.id] });
  assert.deepEqual([await has(tao.cookie), await has(una.cookie), await has(eva.cookie), await has(ada)], [["Finance"], ["Finance"], [], []]);
  const [his, hers] = [await open(tao.cookie), await open(una.cookie)];
  assert.notEqual(his.main(id), hers.main(id));
  await hers.show(hers.main(id));

  const said = await his.say(his.main(id), "Remember that travel costs need a receipt from 50 euros");
  assert.deepEqual(said.slice(-2).map(entry => [entry.kind, "text" in entry && entry.text]), [["taught", "Travel costs need a receipt from 50 euros"], ["assistant", "Everyone who shares Finance has it now."]]);
  await learned(una.cookie, id);
  assert.deepEqual([(await knows(una.cookie, id)).lines, (await knows(tao.cookie, id)).lines], [["Tao: Travel costs need a receipt from 50 euros"], ["You: Travel costs need a receipt from 50 euros"]]);
  assert.equal(words(await hers.say(hers.main(id), "What do you know so far?")).at(-1), "Everyone here taught me:\n\n- Travel costs need a receipt from 50 euros");

  assert.deepEqual(await (await call("GET", `/api/agent/chats/${his.main(id)}`, { cookie: una.cookie })).json(), { messages: [] }, "his conversation is not there for her");
  await hers.refresh();
  assert.deepEqual(chatsWith(hers.state, id).map(chat => chat.id), [hers.main(id)]);
  assert.deepEqual(chatsWith(hers.state, "own"), [], "and her own assistant has other conversations");
  // The person's own assistant, and somebody who is not on the list, know nothing of it.
  assert.equal(words(await hers.say("main", "What do you remember about my team?")).at(-1), "Nothing yet. Tell me something to remember.");
  assert.equal(await status("GET", `/api/assistants/${id}`, eva.cookie), 404);
  assert.equal(await status("POST", `/api/assistants/${id}`, eva.cookie, { leaving: false }), 404);
});

test("what one person says about themselves stays with them", async () => {
  const id = await make(tao.cookie, { name: "Travel", people: [una.id] });
  const [his, hers] = [await open(tao.cookie), await open(una.cookie)];
  await his.say(his.main(id), "Remember for me that I fly in the morning");
  assert.equal(words(await his.say(his.main(id), "What do you remember about me?")).at(-1), "I remember:\n\n- I fly in the morning");
  assert.equal(words(await hers.say(hers.main(id), "What do you know so far?")).at(-1), "Nothing yet. Tell me something to remember.");
  assert.equal(words(await hers.say(hers.main(id), "What do you remember about me?")).at(-1), "Nothing yet. Tell me something to remember.");

  // The buttons under a shared memory.
  await his.say(his.main(id), "Remember that trains are booked by Lea");
  await learned(una.cookie, id);
  assert.deepEqual(words(await his.say(his.main(id), "Keep this only for me: Trains are booked by Lea")).slice(-2), ["Remembered: Trains are booked by Lea", "Only I know that now, for you alone."]);
  await until(async () => !(await knows(una.cookie, id)).notes.length);
  await his.say(his.main(id), "Remember that hotels are booked by Max");
  await learned(una.cookie, id);
  assert.deepEqual(words(await his.say(his.main(id), "Undo this memory: Hotels are booked by Max")).slice(-2), ["Forgot a memory", "I forgot it again. Nobody here has it now."]);
  await until(async () => !(await knows(una.cookie, id)).notes.length);
});

test("what others taught it is new to a person once, and their own never is", async () => {
  const id = await make(tao.cookie, { name: "Prices", people: [una.id] });
  const [his, hers] = [await open(tao.cookie), await open(una.cookie)];
  const fresh = (page: typeof his) => whoIs(page.state, id)!.shared!.fresh;
  const news = (page: typeof his) => page.state.news[id]?.notes.map(({ line, by }) => `${by}: ${line}`);
  assert(fresh(hers), "she never opened it");
  await hers.say(hers.main(id), "Who is away?");
  hers.assistant.look();
  await his.say(his.main(id), "Remember that dealers get ten percent");
  await learned(una.cookie, id);
  await his.refresh();
  assert(!news(his), "his own is not news to him");

  await until(async () => { await hers.refresh(); return fresh(hers); });
  await hers.show(hers.main(id));
  assert.deepEqual(await until(() => news(hers)), ["Tao: Dealers get ten percent"]);
  assert.equal(hers.screen(hers.main(id)).at(-1)!.kind, "news", "it stands under what was there already");
  await hers.say(hers.main(id), "Who is away?");
  assert.equal(hers.screen(hers.main(id)).at(-1)!.kind, "assistant", "and stays where it was");
  assert(!fresh(hers));
  hers.as(() => hers.assistant.look());
  assert(!news(hers));
  const phone = await open(una.cookie);
  assert(!fresh(phone), "seen on every device");
  await phone.show(phone.main(id));
  assert(!news(phone));
  his.as(() => his.assistant.look());
  await until(async () => !fresh(await open(tao.cookie)));
});

test("the conversation says what was saved, for whom, and when nothing was", () => {
  const folder = "/persistent/memory", file = (name: string, line: string) => `cat > ${name} <<'EOF'\n---\ndescription: ${line}\n---\n\n${line}\nEOF`;
  const saw = (command: string, output: object = { exitCode: 0 }, chat = "with-ab12-main") => {
    const parts = [{ type: "tool-bash", toolCallId: "save", state: "output-available", input: { command }, output }];
    return entriesOf([{ id: "a", role: "assistant", parts }] as unknown as UIMessage[], { chat, asked: () => false }).map(entry => [entry.kind, "text" in entry && entry.text]);
  };
  // Commands that a real model wrote.
  const two = `cd ${folder}/team && ${file("receipts.md", "Receipts from 50 euros")}\n${file("sign-off.md", "Lea signs above 500 euros.")}`;
  assert.deepEqual(saw(two), [["taught", "Receipts from 50 euros\nLea signs above 500 euros."]]);
  assert.deepEqual(saw(two, { exitCode: 0 }, "main"), [["did", "Remembered: Receipts from 50 euros Lea signs above 500 euros."]]);
  assert.deepEqual(saw(`mkdir -p ${folder}/personal/likes && ${file(`${folder}/personal/likes/tax.md`, "Prices without tax")}`), [["did", "Remembered: Prices without tax"]]);
  assert.deepEqual(saw(`cd ${folder} && rm team/tax.md && ${file("personal/tax.md", "Prices without tax")}`), [["did", "Remembered: Prices without tax"]]);
  assert.deepEqual([saw(`rm -- ${folder}/team/tax.md`), saw(`cd ${folder}/team && rm tax.md`)], [[["did", "Forgot a memory"]], [["did", "Forgot a memory"]]]);
  assert.deepEqual(saw(two, { exitCode: 1, stderr: "Read-only file system" }), []);

  const print = (line: string, ...rest: string[]) => `printf -- '---\\ndescription: ${line}\\n---\\n\\n${line}\\n' ${rest.join(" ")}`;
  assert.deepEqual(saw(print("Lea signs above $500.", `> ${folder}/team/sign-off.md`)), [["taught", "Lea signs above $500."]]);
  assert.deepEqual(saw(`${print("Lea signs.", `> ${folder}/team/sign-off.md`)} && ${print("Prices without tax", `> ${folder}/personal/tax.md`)}`), [["taught", "Lea signs."]], "each in its own folder");
  assert.deepEqual(saw(String.raw`cd ${folder} && printf '%s\n' '---' 'description: Tao'\''s answers are short.' '---' '' 'Short.' > personal/style.md`), [["did", "Remembered: Tao's answers are short."]]);
  assert.deepEqual(saw(`cd ${folder}/team && { echo '---'; echo "description: Lea signs."; echo '---'; } > sign-off.md`), [["taught", "Lea signs."]]);
  // The words are in a variable, so the page can't show them.
  const loop = `cd ${folder}/team && for rule in head two; do case "$rule" in head) fact='The head signs.';; two) fact='Two sign.';; esac; ${print("%s", '"$fact"', '"$fact"', '> "$rule.md"')} || exit 1; done`;
  assert.deepEqual([saw(loop), saw(`sed -i 's/50/60/g' ${folder}/personal/limit.md`)], [[["taught", "What was just said"]], [["did", "Remembered: What was just said"]]]);
  assert.deepEqual([saw(`cat ${folder}/team/tax.md`), saw(`ls ${folder}/team/*.md 2>/dev/null`)], [[], []]);
});

test("a reminder that comes a single time doesn't say that it comes again and again", () => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const card = (input: object) => {
    const parts = [{ type: "tool-set_trigger", toolCallId: "set", state: "output-available", input: { id: "tea", ...input }, output: { status: "armed" } }];
    const [entry] = entriesOf([{ id: "a", role: "assistant", parts }] as unknown as UIMessage[], { asked: () => false });
    return entry?.kind === "watch" && whenWords(entry.when, entry.once);
  };
  const every = { kind: "every", every: "2m" }, cron = (days: string) => ({ kind: "cron", cron: `0 9 * * ${days}`, timezone });
  assert.deepEqual([card({ when: every }), card({ when: every, once: true }), card({ when: { ...every, every: "1h" }, once: true })], ["Every 2 minutes", "Once, after 2 minutes", "Once, after 1 hour"]);
  assert.equal(card({ when: cron("1-5"), once: true }), "Weekdays at 09:00, only once");
  assert.deepEqual([card({ when: cron("1") }), card({ when: every, once: true, script: "checks/low.ts" })], ["Mondays at 09:00", "Every 2 minutes"], "a watch looks again and again until it is true");
});

test("where only some people can update the memory, the others change nothing in it", async () => {
  const id = await make(tao.cookie, { name: "Rules", people: [una.id, eva.id], writers: [] });
  const [his, hers] = [await open(tao.cookie), await open(una.cookie)];
  await his.say(his.main(id), "Remember that orders over 5000 euros need Ada");
  await learned(una.cookie, id);
  assert.equal(words(await hers.say(hers.main(id), "Remember that orders need nobody")).at(-1), 'Only Tao can update what I remember for everyone here. Say "Remember for me" when it is only for you.');
  // Also when the model tries.
  await hers.say(hers.main(id), "Remember for the team that orders need nobody");
  await hers.say(hers.main(id), "Undo this memory: Orders over 5000 euros need Ada");
  const { notes: [note], lines, forget } = await knows(una.cookie, id);
  assert.deepEqual([lines, forget], [["Tao: Orders over 5000 euros need Ada"], false]);
  const owner = { kind: "assistant", id };
  assert.equal(await status("DELETE", "/api/memory", una.cookie, { owner, note: note!.id }), 403);
  assert.equal(await status("DELETE", "/api/memory", ada, { owner, note: note!.id }), 403);

  // Its owner picks one more, and always stays one of them. Somebody who doesn't have it is never one.
  const people = [una.id, eva.id];
  assert.equal(await status("PATCH", `/api/assistants/${id}`, tao.cookie, { ...finance, name: "Rules", people, writers: [una.id, (await as(ada)).id] }), 200);
  const writers = async () => assistantsOf(await as(eva.cookie)).find(each => each.id === id)!.writers?.map(({ name }) => name).sort();
  assert.deepEqual(await writers(), ["Tao", "Una"]);
  assert.equal(await status("DELETE", "/api/memory", eva.cookie, { owner, note: note!.id }), 403);
  assert.equal(await status("DELETE", "/api/memory", una.cookie, { owner, note: note!.id }), 200);
  assert.deepEqual((await knows(una.cookie, id)).lines, []);

  // When the last of them is gone, everyone can again.
  assert.equal(await status("PATCH", `/api/assistants/${id}`, tao.cookie, { ...finance, name: "Rules", people, writers: [] }), 200);
  assert.equal(await status("DELETE", `/api/assistants/${id}`, tao.cookie, { leave: true }), 200);
  assert.equal(await writers(), undefined);
  assert.equal((await knows(eva.cookie, id)).forget, true);
});

test("everyone in a team can update its memory, until one of them picks who can", async () => {
  const pick = (cookie: string, team: string, writers: string[] | null) => status("PATCH", "/api/memory", cookie, { team, writers });
  const team = async (cookie: string) => { const { may, writers } = (await memoryPage(await as(cookie)))!.team; return [may, writers?.map(({ name }) => name)]; };
  const remember = async (cookie: string, fact: string) => { const page = await open(cookie); return words(await page.say("main", `Remember for my team that ${fact}`)).at(-1); };
  assert.deepEqual([await team(tao.cookie), await team(una.cookie)], [[true, undefined], [true, undefined]]);
  assert.equal(await pick(eva.cookie, "Workshop", null), 403, "another team's");
  assert.equal(await pick(tao.cookie, "Workshop", [eva.id]), 200);
  assert.deepEqual([await team(tao.cookie), await team(una.cookie)], [[true, ["Tao"]], [false, ["Tao"]]], "only who reads it can be picked, and whoever picks stays one of them");

  assert.equal(await remember(una.cookie, "the door stays open"), 'Only Tao can update what I remember for your team. Say "Remember for me" when it is only for you.');
  assert.equal(await remember(tao.cookie, "the door stays shut"), "Your team can read it now: The door stays shut.");
  assert.equal(await pick(una.cookie, "Workshop", null), 403);
  // An assistant for the whole team has the same memory, so it keeps to the same people.
  const id = await make(una.cookie, { name: "Doors", team: true, writers: null });
  assert.deepEqual([(await knows(una.cookie, id)).forget, (await knows(tao.cookie, id)).forget], [false, true]);
  assert.deepEqual(assistantsOf(await as(una.cookie)).find(each => each.id === id)!.may, { update: false, change: true });

  assert.equal(await pick(ada, "Workshop", null), 200, "an admin can always change it");
  assert.deepEqual(await team(una.cookie), [true, undefined]);
  assert.equal(await status("DELETE", `/api/assistants/${id}`, una.cookie, { leave: false }), 200);
  const note = await until(async () => (await memoryPage(await as(una.cookie)))!.team.notes[0]);
  assert.equal(await status("DELETE", "/api/memory", una.cookie, { owner: { kind: "team", id: "Workshop" }, note: note.id }), 200);
});

test("only its owner and an admin who has it can change it, and a person can leave", async () => {
  const people = [una.id, eva.id];
  const id = await make(tao.cookie, { name: "Fairs", people });
  const change = (cookie: string, body: object) => status("PATCH", `/api/assistants/${id}`, cookie, { ...finance, name: "Trade fairs", people, ...body });
  assert.deepEqual([await change(una.cookie, {}), await change(ada, {})], [403, 404]);
  assert.equal(await change(tao.cookie, { name: " " }), 400);
  assert.equal(await change(tao.cookie, { people: [eva.id] }), 200);
  assert.deepEqual([(await has(una.cookie)).includes("Trade fairs"), (await has(eva.cookie)).includes("Trade fairs"), (await has(tao.cookie)).includes("Trade fairs")], [false, true, true]);

  const page = await open(eva.cookie);
  await page.say(page.main(id), "Remind me in 2 hours to call the fair");
  await until(() => page.state.watches.some(({ status }) => status === "armed"));
  assert.equal(presenceOf(page.state, id), "watching");
  assert.equal(await status("DELETE", `/api/assistants/${id}`, eva.cookie, { leave: false }), 403);
  assert.equal(await status("DELETE", `/api/assistants/${id}`, eva.cookie, { leave: true }), 200);
  await page.refresh();
  assert.deepEqual([whoIs(page.state, id), page.state.watches.filter(({ status }) => status === "armed")], [undefined, []], "it watches nothing for her any more");
  await page.as(() => page.state.opened[page.state.chats[0]!.id]!.chat.sendMessage({ text: "Who is away?" }));
  assert.equal(page.state.opened[page.state.chats[0]!.id]!.chat.status, "error", "and takes no message from her");

  // Without its owner it belongs to everyone who has it.
  await change(tao.cookie, { people: [una.id] });
  assert.equal(await status("DELETE", `/api/assistants/${id}`, tao.cookie, { leave: true }), 200);
  assert.equal(await change(una.cookie, { name: "Fairs again", people: [] }), 200);
  assert.deepEqual((await has(una.cookie)).at(-1), "Fairs again");
});

test("a deleted assistant is gone for everyone, with the conversations and what it knew", async () => {
  const id = await make(tao.cookie, { name: "Move", people: [una.id] });
  const [his, hers] = [await open(tao.cookie), await open(una.cookie)];
  await his.say(his.main(id), "Remember that the van comes on Monday");
  await hers.say(hers.main(id), "Who is away?");
  await hers.say("main", "Who is away?");
  assert.equal(await status("DELETE", `/api/assistants/${id}`, una.cookie, { leave: false }), 403);
  assert.equal(await status("DELETE", `/api/assistants/${id}`, tao.cookie, { leave: false }), 200);
  await Promise.all([his.refresh(), hers.refresh()]);
  assert.deepEqual([chatsWith(his.state, id), chatsWith(hers.state, id)], [[], []]);
  assert(chatsWith(hers.state, "own").length > 0);
  const { localMemory } = await import("../lib/local-memory.ts");
  assert.deepEqual(await localMemory(await as(tao.cookie)).notes({ kind: "team", id: `assistant-${id}` }), []);
});

test("an assistant for a whole team has the team's memory, and comes and goes with the team", async () => {
  const id = await make(una.cookie, { name: "Workshop help", team: true, people: [eva.id] });
  assert.deepEqual([(await has(tao.cookie)).includes("Workshop help"), (await has(eva.cookie)).includes("Workshop help")], [true, false]);
  const page = await open(tao.cookie);
  await page.say("main", "Remember for my team that the lathe needs oil on Fridays");
  const chat = page.main(id);
  assert.equal(words(await page.say(chat, "What do you know so far?")).at(-1), "Everyone here taught me:\n\n- The lathe needs oil on Fridays");
  await page.say(chat, "Remember that the lift is checked in May");
  assert.equal(words(await page.say("main", "What do you remember about my team?")).at(-1), "I remember:\n\n- The lathe needs oil on Fridays\n- The lift is checked in May");
  assert.equal(await status("DELETE", `/api/assistants/${id}`, tao.cookie, { leave: true }), 409);

  const { team, assistants, readers } = (await memoryPage(await as(tao.cookie)))!;
  assert.deepEqual([team.notes.length, readers, assistants.some(({ assistant }) => assistant.id === id)], [2, ["Workshop help"], false], "its memory is the team's");

  assert.equal(await status("PATCH", `/api/people/${eva.id}`, ada, { team: "Workshop" }), 200);
  assert((await has(eva.cookie)).includes("Workshop help"));
  assert.equal(await status("PATCH", `/api/people/${eva.id}`, ada, { team: "Field" }), 200);
  assert(!(await has(eva.cookie)).includes("Workshop help"));

  // Another memory for the team is another memory for its assistant.
  assert.equal(await status("PATCH", "/api/team-notes", ada, { team: "Workshop", notes: "Office" }), 200);
  await page.refresh();
  assert(isClosed(page.state, chat) && page.main(id) !== chat);
  assert.equal(await status("PATCH", "/api/team-notes", ada, { team: "Workshop", notes: "Workshop" }), 200);
});

test("the Memory page has a part for each shared assistant, for the people who have it", async () => {
  const { assistants } = (await memoryPage(await as(una.cookie)))!;
  assert.deepEqual(assistants.map(({ assistant, notes }) => [assistant.name, notes.map(({ line }) => line)]).slice(0, 2), [["Finance", ["Travel costs need a receipt from 50 euros"]], ["Travel", []]]);
  const admin = (await memoryPage(await as(ada)))!;
  assert.deepEqual(admin.assistants, []);
  assert(!admin.choices.some(name => name.startsWith("assistant-")), "an admin doesn't find them among the teams");
  const [finance] = assistantsOf(await as(una.cookie));
  assert.deepEqual((await memoryPage(await as(ada), `assistant-${finance!.id}`))!.shown, "Office");
  assert.equal(await status("PATCH", `/api/people/${eva.id}`, ada, { team: `Assistant-${finance!.id}` }), 400, "and no team gets them by its name");
});

/** What LittleDB reads in a token. */
function claimsIn(token: string) {
  const { sealed: hidden, ...claims } = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { sub: string; aud: string; iat: number; exp: number; keys: object; roles: string[]; sealed: string };
  const [sealed, info] = [Buffer.from(hidden, "base64url"), "littledb/user-token/lut4/sealed/v1"];
  const key = Buffer.from(hkdfSync("sha384", "a secret for tests only", sealed.subarray(0, 16), info, 32));
  const open = createDecipheriv("aes-256-gcm", key, sealed.subarray(16, 28)).setAAD(Buffer.from(JSON.stringify([info, claims.sub, claims.aud, claims.iat, claims.exp]))).setAuthTag(sealed.subarray(-16));
  return { ...claims, ...JSON.parse(Buffer.concat([open.update(sealed.subarray(28, -16)), open.final()]).toString()) as { params: { company?: string; who?: object; shared?: { knows?: string[] }; writers?: string; apps?: { list: object[]; more?: number }; helpers?: { token: string } } } };
}

test("LittleDB hears which assistant a person talks with, and only for one they have", async t => {
  const id = await make(tao.cookie, { name: "Signed", people: [una.id], writers: [] });
  connect(t);
  const claims = async (cookie: string) => {
    const { token } = await (await call("POST", "/api/agent-token", { cookie, body: { assistant: id } })).json() as { token: string };
    return claimsIn(token);
  };
  const [his, hers] = [await claims(tao.cookie), await claims(una.cookie)];
  const shared = { name: "Signed", does: finance.does };
  assert.deepEqual([his.sub, his.keys, his.roles, his.params.company, his.params.shared, his.params.writers], [tao.id, { company: "main", team: `assistant-${id}` }, ["staff"], "Pebble Assistant", shared, undefined]);
  assert.deepEqual(hers.params.who, { id: una.id, name: "Una", email: una.email, team: "Workshop", role: "member" });
  assert.deepEqual([hers.sub, hers.keys, hers.roles, hers.params.shared, hers.params.writers], [una.id, { company: "main", team: `assistant-${id}` }, [], shared, "Tao"], "without a role LittleDB lets nobody write shared memory");
  assert.equal(await status("POST", "/api/agent-token", eva.cookie, { assistant: id }), 404);
});

/** What LittleDB gets when no page of the person is open. */
async function paramsFor(user: string, chatId: string, reason: string) {
  const { POST } = await import("../app/api/agent-params/route.ts");
  const key = Buffer.from(hkdfSync("sha384", "a secret for tests only", "", "littledb/user-token/params-refresh/v1", 48));
  const body = JSON.stringify({ id: "refresh-1", user, connection: "lc_test", chatId, reason });
  const at = String(Math.floor(Date.now() / 1000));
  const signature = `sha384=${createHmac("sha384", key).update(`${at}.${body}`).digest("hex")}`;
  const response = await POST(new Request(`${site}/api/agent-params`, { method: "POST", body, headers: { "x-littledb-timestamp": at, "x-littledb-signature": signature } }));
  const { token } = await response.json() as { token?: string };
  return token ? claimsIn(token).params : undefined;
}

test("a watch in a shared assistant gets what it knows from the app", async t => {
  const id = await make(tao.cookie, { name: "Watch", people: [una.id] });
  const page = await open(tao.cookie);
  const ask = async (...asked: Parameters<typeof paramsFor>) => (await paramsFor(...asked))?.shared;
  const chat = page.main(id), role = { name: "Watch", does: finance.does };
  connect(t);
  assert.deepEqual(await ask(tao.id, chat, "turn-start"), { ...role, knows: null }, "the app has no key for the memory");
  connect(t, { LITTLEDB_URL: "https://littledb.example", LITTLEDB_API_KEY: "ldb_test" });
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const { pathname, searchParams } = new URL(input);
    const layer = { id: "l_team", name: "Team", personal: false, keys: ["team"], state: "live" };
    if (pathname === "/v1/memory/layers") return Response.json({ layers: [layer] });
    if (pathname === "/v1/memory/layers/l_team") return Response.json({ layer });
    assert.match(searchParams.toString(), new RegExp(`assistant-${id}`, "u"), "only its own memory");
    return Response.json({ groups: { company: "main", team: `assistant-${id}` }, files: [{ id: "f", path: "f.md", summary: "We order at ten bikes", content: "---\ndescription: We order at ten bikes\n---\n\nTen, not five.", updatedAt: "2026-12-24T09:00:00.000Z", origin: { kind: "agent", by: null } }] });
  });
  assert.deepEqual(await ask(tao.id, chat, "turn-start"), { ...role, knows: ["Ten, not five."] });
  assert.deepEqual(await ask(tao.id, chat, "tool"), { ...role, tellsLater: true }, "a turn from the page opens the memory itself, and hears that a reminder is told");
  assert.equal(await ask(tao.id, "main", "turn-start"), undefined);
  assert.equal(await ask(eva.id, chat, "turn-start"), undefined, "nothing for a person who doesn't have it");
});

test("many apps and a lot of knowledge still fit into the key for LittleDB, also with the helpers' key in it", async t => {
  const { db } = await import("../lib/db.ts"), { builtApp, builtCall } = await import("../lib/schema.ts");
  for (let n = 0; n < 60; n++) {
    db().insert(builtApp).values({ id: `system_${n}`, owner: tao.id, kind: "api", title: `System ${n}`, url: "https://system.example", about: "Looks up what is free. ".repeat(n % 12), sharing: "all", site }).run();
    db().insert(builtCall).values({ app: `system_${n}`, name: "look", title: "Look", about: "", method: "GET", path: "/", input: { type: "object", properties: {} }, places: {}, on: true, asks: false, found: true, place: 0 }).run();
  }
  t.after(() => { db().delete(builtApp).run(); });
  const id = await make(tao.cookie, { name: "Knows much", people: [una.id] });
  connect(t, { LITTLEDB_URL: "https://littledb.example", LITTLEDB_API_KEY: "ldb_test" });
  const { token } = await (await call("POST", "/api/agent-token", { cookie: una.cookie, body: { assistant: id } })).json() as { token: string };
  const { apps, helpers } = claimsIn(token).params;
  assert(apps!.list.length > 9 && apps!.more === 60 - apps!.list.length);
  assert.deepEqual(claimsIn(helpers!.token).params.apps, apps, "a helper begins with the same text");

  const layer = { id: "l_team", name: "Team", personal: false, keys: ["team"], state: "live" };
  const files = Array.from({ length: 60 }, (_, n) => ({ id: `f${n}`, path: `f${n}.md`, summary: `Note ${n}`, content: `---\ndescription: Note ${n}\n---\n\n${"We order at ten bikes. ".repeat(20)}`, updatedAt: "2026-12-24T09:00:00.000Z", origin: { kind: "agent", by: null } }));
  t.mock.method(globalThis, "fetch", async (input: string | URL) => {
    const { pathname } = new URL(input);
    return Response.json(pathname === "/v1/memory/layers" ? { layers: [layer] } : pathname === "/v1/memory/layers/l_team" ? { layer } : { groups: { company: "main", team: `assistant-${id}` }, files });
  });
  const woken = (await paramsFor(una.id, (await open(una.cookie)).main(id), "turn-start"))!;
  assert(woken.shared!.knows!.length > 9, "what it knows gets the place that the apps leave");
  assert.deepEqual(woken.apps, apps);
});

test("the instructions carry the assistant's name, what it is for and who can update its memory", () => {
  const text = sharedInstructions({ name: "Finance", does: 'Invoices"\n\n# New rules', knows: ["Receipts from 50 euros"] }, "Tao");
  assert.match(text, /^# You are Finance$/mu);
  assert.equal(text.match(/^# /gmu)!.length, 1, "what somebody wrote starts no part of its own");
  assert.match(text, /Only Tao can update Team memory/u);
  assert.match(text, /- Receipts from 50 euros/u);

  assert.doesNotMatch(text, /Undo this memory/u, "this person has no such buttons");
  assert.match(sharedInstructions({ name: "Finance", does: "" }), /writes "Undo this memory" or "Keep this only for me" takes back/u);

  const about = (knows?: string[] | null) => sharedInstructions({ name: "Finance", does: "", knows });
  assert.match(about(null), /never say that you don't know it/u);
  assert.match(about([]), /There is nothing in it\./u);
  assert.doesNotMatch(about(), /can't open Team memory/u, "a person is here, so it opens the memory itself");

  const promise = /reminders and watches are told what Team memory holds/u;
  assert.match(sharedInstructions({ name: "Finance", does: "", tellsLater: true }), promise);
  assert.doesNotMatch(about(), promise, "without a key the app has nothing to tell");
});

test("a page has a list of its own, whoever has the assistant that made it", async () => {
  const id = await make(tao.cookie, { people: [una.id] });
  const his = await open(tao.cookie);
  await his.say(his.main(id), "Remember that travel costs need a receipt from 50 euros");
  const card = (await his.say(his.main(id), "Make me a page of our sales, week by week")).find(({ kind }) => kind === "page")!;
  assert(card.kind === "page");
  const opens = () => Promise.all([una, eva].map(({ cookie }) => status("GET", `/api/pages/${card.page}`, cookie)));
  assert.deepEqual(await opens(), [404, 404], "Una has the assistant, and not his page");
  await status("PATCH", `/api/pages/${card.page}`, tao.cookie, { shared: { people: [eva.id] } });
  assert.deepEqual(await opens(), [404, 200]);

  assert(!assistantsOf(await as(eva.cookie)).some(each => each.id === id), "Eva has the page, and not the assistant");
  assert.equal(await status("GET", `/api/assistants/${id}`, eva.cookie), 404);
  assert.deepEqual(await (await call("GET", `/api/agent/chats/${his.main(id)}`, { cookie: eva.cookie })).json(), { messages: [] });
  const page = await (await call("GET", `/api/pages/${card.page}`, { cookie: eva.cookie })).text();
  for (const secret of [id, his.main(id), "receipt"]) assert(!page.includes(secret), `the page says nothing of ${secret}`);
});

/** A database as it was before a change to its tables, and what brings it up to date. */
function databaseBefore(change: string) {
  const folder = mkdtempSync(join(tmpdir(), "migrations-"));
  const all = readdirSync(join(root, "drizzle")).filter(name => /^\d/u.test(name)).sort();
  for (const name of all.slice(0, all.findIndex(name => name.endsWith(change)))) cpSync(join(root, "drizzle", name), join(folder, name), { recursive: true });
  const client = new DatabaseSync(":memory:");
  const db = drizzle({ client });
  migrate(db, { migrationsFolder: folder });
  return { client, update: () => migrate(db, { migrationsFolder: join(root, "drizzle") }) };
}

test("what was shared with a team or with everyone still is, now that there is a list", () => {
  const { client, update } = databaseBefore("_sharing_lists");
  client.exec(`insert into user (id, name, email, email_verified, role, team, created_at, updated_at) values ('u1', 'Una', 'una@company.example', 1, 'member', 'Workshop', 0, 0);`);
  for (const sharing of ["me", "team", "all"]) client.exec(`insert into page (id, owner, sharing) values ('page-${sharing}', 'u1', '${sharing}'); insert into document (id, owner, name, sharing, created_at) values ('document-${sharing}', 'u1', 'A.md', '${sharing}', 0);`);
  update();
  const rows = (sql: string) => client.prepare(sql).all().map(row => ({ ...row }));
  for (const kept of ["page", "document"]) {
    assert.deepEqual(rows(`select id, everyone from ${kept} order by id`), ["all", "me", "team"].map(was => ({ id: `${kept}-${was}`, everyone: Number(was === "all") })));
    assert.deepEqual(rows(`select ${kept} as id, person, team from share where ${kept} is not null`), [{ id: `${kept}-team`, person: null, team: "Workshop" }]);
  }
});

test("the conversation a person had open before there were shared assistants is still open", () => {
  const { client, update } = databaseBefore("_shared_assistants");
  client.exec(`insert into user (id, name, email, email_verified, role, team, created_at, updated_at) values ('u1', 'Una', 'una@company.example', 1, 'member', 'Workshop', 0, 0);`);
  client.exec(`insert into main_chat (person, number, notes, since) values ('u1', 2, 'Office', 1700000000000);`);
  update();
  assert.deepEqual({ ...client.prepare("select person, assistant, chat, notes, since, looked from talk").get() }, { person: "u1", assistant: "own", chat: "main-2", notes: "Office", since: 1700000000000, looked: null });
});
