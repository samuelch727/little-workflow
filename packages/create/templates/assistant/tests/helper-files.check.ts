import assert from "node:assert/strict";
import test, { after, before, mock } from "node:test";
import type { FileEntry } from "@little-stack/harness";
import { simulateReadableStream, type FileUIPart, type UIMessage } from "ai";
import { zipSync } from "fflate";
import { call, cookieOf, find, member, site } from "./app.ts";
import { open, startLocalAssistant, until } from "./browser.ts";

const { helperChat, taskIn, taskMessage, taskPrompt } = await import("../agents/assistant/helper-chat.ts");
const { helperTool } = await import("../agents/assistant/helpers.ts");
const { signAppToken } = await import("../lib/app-token.ts");
const { standInModel } = await import("../world/stand-in.ts");

const model = standInModel();
const stream = model.doStream;
type Prompt = Parameters<typeof stream>[0]["prompt"];
type UserContent = Extract<Prompt[number], { role: "user" }>["content"];
type Task = { name: string; task: string; files?: string[]; helper?: string };
const tasks = new Map<string, Task>();
const seen = new Map<string, UserContent>();
model.doStream = async options => {
  const message = options.prompt.findLast((message): message is Extract<Prompt[number], { role: "user" }> => message.role === "user");
  const text = message?.content.findLast(part => part.type === "text")?.text;
  if (message && text?.startsWith("# You are a helper") && !seen.has(taskIn(text))) seen.set(taskIn(text), message.content);
  const input = text && tasks.get(text);
  if (!input || options.prompt.at(-1)?.role !== "user") return stream(options);
  return { stream: simulateReadableStream({ chunks: [
    { type: "stream-start", warnings: [] },
    { type: "tool-call", toolCallId: text.slice("Delegate ".length), toolName: "ask_helper", input: JSON.stringify(input) },
    { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: { inputTokens: {} as never, outputTokens: {} as never } },
  ] }) };
};

type RequestSeen = { method: string; path: string; name: string | null; signed: boolean };
const requests: RequestSeen[] = [];
const browserFetch = globalThis.fetch;
mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : input, site);
  if (url.origin === site && url.pathname.startsWith("/api/agent/")) {
    requests.push({ method: init.method ?? "GET", path: url.pathname, name: url.searchParams.get("name"), signed: new Headers(init.headers).has("x-little-user") });
  }
  return browserFetch(input, init);
});

let stop: () => Promise<void>, cookie: string, person: string;
before(async () => {
  stop = await startLocalAssistant(model, { helpers: true });
  const email = "fixture-owner@company.example";
  const signedUp = await call("POST", "/api/sign-up", { body: { name: "Fixture Owner", email, password: "a test-only password" } });
  assert.equal(signedUp.status, 200);
  cookie = cookieOf(signedUp);
  person = (await find(cookie, email))!.id;
});
after(() => stop());

const picture = new File([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aPegAAAAASUVORK5CYII=", "base64")], "sample.png", { type: "image/png" });
const csv = "item,total\nsample,7\n";
const table = new File([csv], "sample.csv", { type: "text/csv" });
const task = (id: string) => `Check the synthetic fixture for ${id}.`;
const pathOf = (chat: string) => `/api/agent/chats/${chat}`;
const attachmentPath = (chat: string, { url }: FileUIPart) => `${pathOf(chat)}/files/${url.split(":")[1]}`;
type Page = Awaited<ReturnType<typeof open>>;

async function send(page: Page, chat: string, text: string, uploads: File[]) {
  await page.show(chat);
  const files = await page.as(async () => {
    const parts: FileUIPart[] = [];
    for (const file of uploads) parts.push(await page.assistant.giveFile(chat, file, ""));
    return parts;
  });
  const conversation = page.state.opened[chat]!.chat;
  await page.as(() => conversation.sendMessage({ parts: [...files, { type: "text", text }] }));
  return { files, conversation };
}

async function ask(page: Page, chat: string, id: string, uploads: File[], selection: Pick<Task, "files" | "helper"> = {}) {
  const text = `Delegate ${id}`;
  tasks.set(text, { name: "Fixture check", task: task(id), ...selection });
  const { files, conversation } = await send(page, chat, text, uploads);
  const result = conversation.messages.flatMap(message => message.parts).find(part => part.type === "tool-ask_helper" && part.toolCallId === id);
  assert.ok(result && "output" in result);
  return { files, output: result.output as { helper?: string; error?: string; started?: boolean } };
}

async function helperTask(chat: string, id: string) {
  await until(async () => {
    const response = await call("GET", `${pathOf(chat)}/stream`, { cookie });
    await response.body?.cancel();
    return response.status === 204;
  });
  const response = await call("GET", pathOf(chat), { cookie });
  assert.equal(response.status, 200);
  const { messages } = await response.json() as { messages: UIMessage[] };
  const message = messages.find(({ id: messageId }) => messageId === taskMessage(id));
  assert.ok(message);
  assert.deepEqual(message.parts.at(-1), { type: "text", text: taskPrompt(task(id)) });
  return message.parts.filter((part): part is FileUIPart => part.type === "file");
}

test("the helper first sees the picture and CSV with the original task", async () => {
  const page = await open(cookie), chat = "topic-both", id = "both";
  const since = requests.length;
  const { files, output } = await ask(page, chat, id, [picture, table], { files: [picture.name, table.name] });
  const helper = helperChat(chat, id);
  assert.deepEqual(output, { helper, started: true });
  assert.deepEqual(await helperTask(helper, id), files);
  const first = seen.get(task(id))!;
  assert.ok(first.some(part => part.type === "file" && part.mediaType === "image/png"));
  assert.ok(first.some(part => part.type === "text" && part.text === `File "${table.name}":\n\n${csv}`));
  const last = first.at(-1);
  assert.equal(last?.type === "text" && last.text, taskPrompt(task(id)));
  const transfers = requests.slice(since).filter(({ method, path }) =>
    method === "GET" && path.startsWith(`${pathOf(chat)}/files/`) || method === "POST" && path === `${pathOf(helper)}/files`);
  assert.ok(transfers.every(({ signed }) => signed));
  assert.deepEqual(transfers.map(({ method, path, name }) => [method, path, name]), [
    ["GET", attachmentPath(chat, files[0]!), null], ["POST", `${pathOf(helper)}/files`, picture.name],
    ["GET", attachmentPath(chat, files[1]!), null], ["POST", `${pathOf(helper)}/files`, table.name],
  ]);
  const secondPerson = await member(cookie, "FixturePeer");
  assert.equal((await call("GET", attachmentPath(helper, files[0]!), { cookie: secondPerson.cookie })).status, 404);
  const other = await open(secondPerson.cookie);
  const { output: otherOutput } = await ask(other, chat, "other-person", [], { files: [picture.name] });
  assert.deepEqual(otherOutput, { error: `There is no file "${picture.name}" in this conversation.` });
});

test("the helper only gets the attachment named for its task", async () => {
  const page = await open(cookie), chat = "topic-one", id = "one";
  const { files, output } = await ask(page, chat, id, [picture, table], { files: [table.name] });
  assert.deepEqual(await helperTask(output.helper!, id), [files[1]]);
  const first = seen.get(task(id))!;
  assert.ok(first.some(part => part.type === "text" && part.text.includes(csv)));
  assert.ok(!first.some(part => part.type === "file" || part.type === "text" && part.text.includes(picture.name)));
});

test("a name from a different session fails before any helper starts", async () => {
  const page = await open(cookie), chat = "topic-missing", id = "missing";
  await send(page, "topic-other-source", "Keep this fixture here.", [table]);
  const { output } = await ask(page, chat, id, [], { files: [table.name] });
  assert.deepEqual(output, { error: `There is no file "${table.name}" in this conversation.` });
  assert.deepEqual(await (await call("GET", pathOf(helperChat(chat, id)), { cookie })).json(), { messages: [] });
  assert.ok(!seen.has(task(id)));
});

test("a file over 16 MB is refused before reading its bytes", async () => {
  const page = await open(cookie), chat = "topic-large", id = "large";
  await send(page, chat, "Keep this fixture here.", [table]);
  const list = mock.fn(async (_path: string): Promise<FileEntry[]> => [{ path: `/attachments/${table.name}`, kind: "file", bytes: 16_000_001 }]);
  const execute = helperTool(() => ({ url: `${site}/api/agent`, token: signAppToken(person) })).execute!;
  const since = requests.length;
  const output = await execute({ name: "Size check", task: task(id), files: [table.name] }, {
    toolCallId: id, messages: [], session: { id: `${person}.${chat}` }, files: { list },
  } as never);
  assert.deepEqual(output, { error: `Could not send "${table.name}": the file is larger than 16 MB.` });
  assert.deepEqual(list.mock.calls.map(({ arguments: args }) => args), [["/attachments"]]);
  assert.deepEqual(requests.slice(since).map(({ method, path }) => [method, path]), [["GET", pathOf(chat)]]);
});

test("an upload refusal names the failing file and leaves the helper unstarted", async t => {
  const page = await open(cookie), chat = "topic-upload-refusal", id = "upload-refusal";
  const helper = helperChat(chat, id);
  const fetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(input instanceof Request ? input.url : input, site);
    if (init.method === "POST" && url.pathname === `${pathOf(helper)}/files` && url.searchParams.get("name") === table.name) {
      return Response.json({ code: "attachments_unavailable" }, { status: 503 });
    }
    return fetch(input, init);
  });
  const { output } = await ask(page, chat, id, [picture, table], { files: [picture.name, table.name] });
  assert.deepEqual(output, { error: `Could not send "${table.name}": Attachments are unavailable for this agent.` });
  assert.deepEqual(await (await call("GET", pathOf(helper), { cookie })).json(), { messages: [] });
  assert.ok(!seen.has(task(id)));
});

test("a shared assistant finds the file in this person's with- conversation", async () => {
  const response = await call("POST", "/api/assistants", { cookie, body: { name: "Fixtures", does: "Checks fixtures", stone: 2, people: [], team: false, writers: null } });
  assert.equal(response.status, 200);
  const { id: assistant } = await response.json() as { id: string };
  const page = await open(cookie), chat = page.main(assistant), id = "shared";
  assert.ok(chat.startsWith(`with-${assistant}-`));
  const { files, output } = await ask(page, chat, id, [table], { files: [table.name] });
  assert.equal(output.helper, `with-${assistant}-helper-${id}`);
  assert.deepEqual(await helperTask(output.helper, id), files);
  assert.ok(seen.get(task(id))?.some(part => part.type === "text" && part.text.includes(csv)));
  const removed = await call("DELETE", `/api/assistants/${assistant}`, { cookie, body: { leave: false } });
  assert.equal(removed.status, 200);
  assert.equal((await call("GET", attachmentPath(chat, files[0]!), { cookie })).status, 404);
  assert.equal((await call("GET", attachmentPath(output.helper, files[0]!), { cookie })).status, 404);
});

test("omitted and empty files never fetch the source history", async () => {
  // Waiting in the tool avoids the page's separate reads to collect background helper results.
  const chat = "topic-no-files";
  const execute = helperTool(() => ({ url: `${site}/api/agent`, token: signAppToken(person) })).execute!;
  for (const selection of [{}, { files: [] }]) {
    const id = selection.files ? "empty" : "omitted";
    const since = requests.length;
    const output = await execute({ name: "No files", task: task(id), ...selection }, {
      toolCallId: id, messages: [], session: { id: `${person}.${chat}` }, files: {},
    } as never);
    const helper = helperChat(chat, id);
    assert.equal((output as { helper: string }).helper, helper);
    assert.deepEqual(await helperTask(helper, id), []);
    assert.ok(!requests.slice(since).some(request => request.method === "GET" && request.path === pathOf(chat)));
  }
});

test("a continued helper gets the whole named ZIP once", async () => {
  const page = await open(cookie), chat = "topic-continue";
  const { output: initial } = await ask(page, chat, "initial", []);
  const helper = initial.helper!;
  await helperTask(helper, "initial");
  const data = zipSync({ "fixture.txt": new TextEncoder().encode("Synthetic ZIP member") });
  const zip = new File([data], "fixtures.zip", { type: "application/zip" });
  const { files, output } = await ask(page, chat, "followup", [zip], { helper, files: ["fixtures.zip/fixture.txt", "fixtures.zip", "fixtures.zip/fixture.txt"] });
  assert.deepEqual(output, { helper, started: true });
  assert.deepEqual(await helperTask(helper, "followup"), files);
  const stored = await call("GET", attachmentPath(helper, files[0]!), { cookie });
  assert.equal(stored.status, 200);
  assert.deepEqual(new Uint8Array(await stored.arrayBuffer()), data);
});

test("the conversation's name on LittleDB has no person in front, and its files are found as well", async () => {
  const page = await open(cookie), chat = "topic-hosted", id = "hosted";
  const { files } = await send(page, chat, "Keep this fixture here.", [table]);
  const execute = helperTool(() => ({ url: `${site}/api/agent`, token: signAppToken(person) })).execute!;
  const list = async (): Promise<FileEntry[]> => [{ path: `/attachments/${table.name}`, kind: "file", bytes: table.size }];
  const output = await execute({ name: "Hosted check", task: task(id), files: [`/attachments/${table.name}`] }, { toolCallId: id, messages: [], session: { id: chat }, files: { list } } as never);
  assert.equal((output as { helper: string }).helper, helperChat(chat, id));
  assert.deepEqual(await helperTask(helperChat(chat, id), id), files);
  await page.show(helperChat(chat, id));
  const [shown] = page.screen(helperChat(chat, id));
  assert.ok(shown?.kind === "task");
  assert.deepEqual([shown.text, shown.files], [task(id), files]);
});
