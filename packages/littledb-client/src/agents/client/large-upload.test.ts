import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { littleAgent, type LittleAgentOptions } from "./index.js";

const base = "https://agent.example/c/lc_fixture";
const chatId = "test:chat";
const upload = `${base}/chats/test%3Achat/files`;
const header = "x-littledb-sha256";
const pdf = "application/pdf";
const jpeg = "image/jpeg";
const inline = 2_359_296;
const imageLimit = 7_500_000;
const messageLimit = 91_281_408;
const reference = `littledb-file:${"a".repeat(64)}`;

function file(size: number, type = jpeg) {
  return new Blob([new Uint8Array(size).fill(7)], { type });
}

function refusal(maxBytes = inline, maxMessageBytes?: number, maxBytesWithSha256?: number) {
  return Response.json({ code: "attachment_too_large", maxBytes, maxMessageBytes, maxBytesWithSha256 }, { status: 413 });
}

function success(request: Request) {
  if (request.url.endsWith("/chat")) return new Response("data: [DONE]\n\n");
  return Response.json({ url: reference, mediaType: request.headers.get("content-type"), bytes: 1 }, { status: 201 });
}

function isLimitsAsk(request: Request) {
  return request.method === "GET" && new URL(request.url).pathname.endsWith("/files");
}

function fixture(replies: (Response | undefined)[], options: LittleAgentOptions = {}) {
  const calls: Request[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (isLimitsAsk(request)) return new Response(null, { status: 405 });
    calls.push(request);
    return replies.shift() ?? success(request);
  };
  const agent = littleAgent(base, { user: "anon:fixture", fetch, ...options });
  return { calls, agent, fetch };
}

function canvas(bytes: number) {
  const encode = vi.fn(async () => file(bytes));
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 800, height: 400, close() {} })));
  vi.stubGlobal("OffscreenCanvas", class {
    getContext() { return { drawImage() {}, fillRect() {} }; }
    convertToBlob = encode;
  });
  return encode;
}

async function checkHash(request: Request, expected: Blob) {
  const bytes = Buffer.from(await request.arrayBuffer());
  expect(bytes.equals(Buffer.from(await expected.arrayBuffer()))).toBe(true);
  expect(request.headers.get(header)).toBe(createHash("sha256").update(bytes).digest("hex"));
}

function hashed(calls: Request[]) {
  return calls.map(request => request.headers.has(header));
}

afterEach(() => vi.unstubAllGlobals());

it("negotiates a 5 MB PDF once, hashes the exact Blob or view and keeps the header off small files and other kinds", async () => {
  const { agent, calls } = fixture([refusal(inline, messageLimit, messageLimit)]);
  const first = file(5_000_000, pdf);
  await agent.uploadFile(chatId, first);
  const data = new Uint8Array(5_000_002).fill(3).subarray(1, 5_000_001);
  await agent.uploadFile(chatId, { data, mediaType: pdf });
  await agent.uploadFile(chatId, file(inline, pdf));
  await agent.uploadFile(chatId, file(5_000_000));
  expect(calls.every(request => request.url === upload && request.redirect === "manual")).toBe(true);
  expect(hashed(calls)).toEqual([false, true, true, false, false]);
  await checkHash(calls[1]!, first);
  await checkHash(calls[2]!, new Blob([data]));
});

it("fits a 9 MB image to the offered ceiling before hashing the JPEG", async () => {
  const encode = canvas(imageLimit);
  const { agent, calls } = fixture([refusal(inline, messageLimit, imageLimit)]);
  await agent.uploadFile(chatId, new File([file(9_000_000)], "photo.png", { type: "image/png" }));
  expect(encode).toHaveBeenCalledOnce();
  expect(hashed(calls)).toEqual([false, true]);
  expect(calls[1]!.url).toBe(`${upload}?name=photo.jpg`);
  expect(calls[1]!.headers.get("content-type")).toBe(jpeg);
  await checkHash(calls[1]!, file(imageLimit));
});

it.each([pdf, jpeg])("reports the offered size after a single oversized %s post", async type => {
  const encode = canvas(1);
  const { agent, calls } = fixture([refusal(inline, messageLimit, imageLimit)], { resizeImages: false });
  const chat = agent.chat({ id: chatId });
  await chat.send({ files: [file(imageLimit + 1, type)] });
  expect(chat.errorDetails).toMatchObject({
    status: 413, code: "attachment_too_large", maxBytes: inline, maxMessageBytes: messageLimit,
    maxBytesWithSha256: imageLimit, message: expect.stringContaining("The limit is 7.2 MB."),
  });
  expect(hashed(calls)).toEqual([false]);
  expect(encode).not.toHaveBeenCalled();
});

it("hashes without resizing and reports a mismatch without retrying or exposing the server text", async () => {
  const encode = canvas(1);
  const mismatch = Response.json({ code: "attachment_hash_mismatch", error: "private detail" }, { status: 400 });
  const { agent, calls } = fixture([refusal(inline, messageLimit, imageLimit), undefined, mismatch]);
  const image = file(5_000_000);
  await agent.uploadFile(chatId, image, { resizeImages: false });
  await expect(agent.uploadFile(chatId, image, { resizeImages: false })).rejects.toMatchObject({
    status: 400, code: "attachment_hash_mismatch", message: "The file changed on the way to the service. Try again.",
  });
  expect(hashed(calls)).toEqual([false, true, true]);
  await checkHash(calls[2]!, image);
  expect(encode).not.toHaveBeenCalled();
});

it("fits to a changed model's lower limit, drops the image offer and keeps the PDF offer", async () => {
  const encode = canvas(inline);
  const { agent, calls } = fixture([
    refusal(inline, messageLimit, messageLimit), undefined,
    refusal(inline, messageLimit, imageLimit), undefined,
    refusal(inline, inline),
  ]);
  const image = file(5_000_000);
  const document = file(5_000_000, pdf);
  await agent.uploadFile(chatId, document);
  await agent.uploadFile(chatId, image);
  await agent.uploadFile(chatId, image);
  await agent.uploadFile(chatId, image);
  await agent.uploadFile(chatId, document);
  expect(hashed(calls)).toEqual([false, true, false, true, true, false, false, true]);
  expect(encode).toHaveBeenCalledTimes(2);
  expect((await calls[5]!.arrayBuffer()).byteLength).toBe(inline);
  expect((await calls[6]!.arrayBuffer()).byteLength).toBe(inline);
});

it("keeps a legacy service's one shared limit across kinds without a digest", async () => {
  const encode = canvas(3);
  const { agent, calls } = fixture([refusal(4)]);
  await expect(agent.uploadFile(chatId, file(5, pdf))).rejects.toMatchObject({ maxBytes: 4 });
  await agent.uploadFile(chatId, file(5));
  expect(hashed(calls)).toEqual([false, false]);
  expect(encode).toHaveBeenCalledOnce();
  expect((await calls[1]!.arrayBuffer()).byteLength).toBe(3);
});

it.each([messageLimit, inline])("fits three images together only to maxMessageBytes %i", async budget => {
  const encode = canvas(750_000);
  const { agent, calls } = fixture([refusal(inline, budget)]);
  await expect(agent.uploadFile(chatId, file(5_000_000, pdf))).rejects.toMatchObject({ maxMessageBytes: budget });
  const chat = agent.chat({ id: chatId });
  await chat.send({ files: Array(3).fill(file(5_000_000)) });
  expect(chat.status).toBe("ready");
  const sizes = await Promise.all(calls.slice(1, 4).map(async request => (await request.arrayBuffer()).byteLength));
  expect(sizes).toEqual(Array(3).fill(budget === inline ? 750_000 : 5_000_000));
  expect(encode).toHaveBeenCalledTimes(budget === inline ? 3 : 0);
  expect(hashed(calls)).toEqual([false, false, false, false, false]);
});

it("learns an image ceiling from a turn, never its hash offer, leaving a PDF and smaller image intact", async () => {
  const encode = canvas(imageLimit);
  const { agent, calls } = fixture([refusal(imageLimit, messageLimit, messageLimit)]);
  const chat = agent.chat({ id: chatId });
  await chat.send("Learn the new image limit.");
  await chat.send({ files: [file(9_000_000), file(5_000_000), file(9_000_000, pdf)] });
  expect(chat.status).toBe("ready");
  expect(encode).toHaveBeenCalledOnce();
  expect(await Promise.all(calls.slice(1, 4).map(async request => (await request.arrayBuffer()).byteLength)))
    .toEqual([imageLimit, 5_000_000, 9_000_000]);
  expect(hashed(calls)).toEqual([false, false, false, false, false]);
});

it("pins the user through transport retries and the turn, scoping offers to the identity, chat and connection", async () => {
  const user = vi.fn().mockReturnValueOnce("anon:first").mockReturnValue("anon:second");
  const { agent, calls, fetch } = fixture([refusal(1, 20, 10)], { user });
  await agent.transport().sendMessages({
    chatId, messages: [{ id: "msg", role: "user", parts: [{ type: "file", mediaType: pdf, url: "data:application/pdf,%25PDF" }] }],
    trigger: "submit-message", messageId: undefined, abortSignal: undefined,
  });
  expect(user).toHaveBeenCalledOnce();
  expect(calls.map(r => r.headers.get("x-little-user"))).toEqual(Array(3).fill("anon:first"));
  expect(calls.map(r => r.url)).toEqual([upload, upload, `${base}/chat`]);
  expect(calls.every(r => r.redirect === "manual")).toBe(true);
  user.mockReturnValueOnce("anon:first");
  await agent.uploadFile("other", file(4, pdf));
  await littleAgent(base + "-other", { fetch, user: "anon:first" }).uploadFile(chatId, file(4, pdf));
  await agent.uploadFile(chatId, file(4, pdf));
  user.mockReturnValueOnce("anon:first");
  await agent.uploadFile(chatId, file(4, pdf));
  expect(hashed(calls)).toEqual([false, true, false, false, false, false, false]);
});

it.each([0, -1, 1.5, "7", Number.MAX_SAFE_INTEGER + 1])("ignores malformed optional limits %j", async value => {
  const bad = Response.json({ code: "attachment_too_large", maxBytes: 1, maxMessageBytes: value, maxBytesWithSha256: value }, { status: 413 });
  const { agent, calls } = fixture([bad]);
  await expect(agent.uploadFile(chatId, file(4, pdf))).rejects.toMatchObject({ maxMessageBytes: undefined, maxBytesWithSha256: undefined });
  await agent.uploadFile(chatId, file(4, pdf));
  expect(hashed(calls)).toEqual([false, false]);
});

it.each(["redirected", "wrong url", "wrong status", "wrong code", "no maxBytes", "no increase"])("does not negotiate from %s", async problem => {
  const reply = Response.json({
    code: problem === "wrong code" ? "invalid_attachment" : "attachment_too_large",
    maxBytes: problem === "no maxBytes" ? undefined : 1, maxBytesWithSha256: problem === "no increase" ? 1 : 10,
  }, { status: problem === "wrong status" ? 400 : 413 });
  if (problem === "redirected") Object.defineProperty(reply, "redirected", { value: true });
  if (problem === "wrong url") Object.defineProperty(reply, "url", { value: base + "/other" });
  const { agent, calls } = fixture([reply]);
  await expect(agent.uploadFile(chatId, file(4, pdf))).rejects.toThrow();
  await agent.uploadFile(chatId, file(4, pdf));
  expect(hashed(calls)).toEqual([false, false]);
});

it("lets fetch follow a redirect for a plain chat turn", async () => {
  const reply = new Response("data: [DONE]\n\n");
  Object.defineProperties(reply, {
    redirected: { value: true },
    url: { value: `${base}/chat/` },
  });
  const { agent, calls } = fixture([reply]);
  const chat = agent.chat({ id: chatId });
  await chat.send("Hello");
  expect(calls.map(request => [request.url, request.redirect])).toEqual([[`${base}/chat`, "follow"]]);
  expect(chat.status).toBe("ready");
});

it("never follows a redirect with the digest and never exposes a raw fetch failure", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(refusal(1, 20, 10))
    .mockResolvedValueOnce(Response.redirect("https://other.example/", 307))
    .mockRejectedValueOnce(new Error("private network detail"));
  const legacyFetch: typeof globalThis.fetch = (input, init) => isLimitsAsk(new Request(input, init))
    ? Promise.resolve(new Response(null, { status: 405 }))
    : fetch(input, init);
  const agent = littleAgent(base, { user: "anon:fixture", fetch: legacyFetch });
  await expect(agent.uploadFile(chatId, file(4, pdf))).rejects.toMatchObject({ status: 307 });
  await expect(agent.uploadFile(chatId, file(4, pdf))).rejects.toThrow("The attachment request failed.");
  expect(fetch.mock.calls.map(([url, init]) => [url, init?.redirect])).toEqual(Array(3).fill([upload, "manual"]));
});

it("rehashes the fitted bytes if an already hashed upload learns a lower ceiling still above the plain limit", async () => {
  const encode = canvas(5);
  const { agent, calls } = fixture([refusal(2, 30, 10), undefined, refusal(5, 20)]);
  await agent.uploadFile(chatId, file(8));
  await agent.uploadFile(chatId, file(8));
  await agent.uploadFile(chatId, file(8));
  expect(hashed(calls)).toEqual([false, true, true, true, true]);
  expect(encode).toHaveBeenCalledTimes(2);
  await checkHash(calls[3]!, file(5));
  await checkHash(calls[4]!, file(5));
});

it("records a refusal on the retry without a third post", async () => {
  const { agent, calls } = fixture([refusal(2, 30, 10), refusal(2, 2)]);
  await expect(agent.uploadFile(chatId, file(8, pdf))).rejects.toMatchObject({ maxBytes: 2, maxMessageBytes: 2 });
  await agent.uploadFile(chatId, file(8, pdf));
  expect(hashed(calls)).toEqual([false, true, false]);
});

it("does not learn from a read or put an upload header on a read", async () => {
  const { agent, calls } = fixture([refusal(1, 20, 10), refusal(1, 20, 10), undefined, new Response("bytes")]);
  await expect(agent.readFile(chatId, { url: reference })).rejects.toMatchObject({ status: 413 });
  await agent.uploadFile(chatId, file(4, pdf));
  await agent.readFile(chatId, { url: reference });
  expect(hashed(calls)).toEqual([false, false, true, false]);
});

it("does not let an old user's late offer teach the new user", async () => {
  let respond!: (value: Response) => void;
  let start!: () => void;
  const waiting = new Promise<Response>(resolve => { respond = resolve; });
  const started = new Promise<void>(resolve => { start = resolve; });
  let user = "anon:first";
  const calls: Request[] = [];
  const agent = littleAgent(base, {
    user: () => user,
    fetch: async (input, init) => {
      const request = new Request(input, init);
      if (isLimitsAsk(request)) return new Response(null, { status: 405 });
      calls.push(request);
      if (calls.length === 1) {
        start();
        return waiting;
      }
      return success(request);
    },
  });
  const first = agent.uploadFile(chatId, file(4, pdf));
  await started;
  user = "anon:second";
  await agent.uploadFile(chatId, file(4, pdf));
  respond(refusal(1, 20, 10));
  await first;
  await agent.uploadFile(chatId, file(4, pdf));
  expect(calls.map(r => r.headers.get("x-little-user"))).toEqual(["anon:first", "anon:second", "anon:first", "anon:second"]);
  expect(hashed(calls)).toEqual([false, false, true, false]);
});

it("resolves a relative connection only once and refuses to append a route inside a query or fragment", async () => {
  const page = { baseURI: "https://agent.example/" };
  vi.stubGlobal("document", page);
  const { fetch, calls } = fixture([refusal(1, 20, 10)]);
  const agent = littleAgent("/c/lc_fixture", { user: "anon:fixture", fetch });
  page.baseURI = "https://other.example/";
  await agent.uploadFile(chatId, file(4, pdf));
  expect(calls.map(r => r.url)).toEqual([upload, upload]);
  for (const suffix of ["?next=", "#alt"]) {
    expect(() => littleAgent(base + suffix, { fetch })).toThrow("Invalid agent connection URL.");
  }
});

it("aborts during hashing without sending the retry", async () => {
  const { agent, calls } = fixture([refusal(1, 20, 10)]);
  const controller = new AbortController();
  const data = file(4, pdf);
  const original = data.arrayBuffer.bind(data);
  vi.spyOn(data, "arrayBuffer").mockImplementation(async () => {
    controller.abort();
    return original();
  });
  await expect(agent.uploadFile(chatId, data, { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(hashed(calls)).toEqual([false]);
});

it("keeps anonymous negotiation local to a client when browser storage is unavailable", async () => {
  vi.stubGlobal("localStorage", undefined);
  const { agent, calls, fetch } = fixture([refusal(1, 20, 10)], { user: undefined });
  await agent.uploadFile(chatId, file(4, pdf));
  await agent.uploadFile(chatId, file(4, pdf));
  await littleAgent(base, { fetch }).uploadFile(chatId, file(4, pdf));
  expect(hashed(calls)).toEqual([false, true, true, false]);
  const users = calls.map(request => request.headers.get("x-little-user"));
  expect(users.slice(0, 3)).toEqual(Array(3).fill(users[0]));
  expect(users[3]).not.toBe(users[0]);
});

it("honors a new message limit independently of the image limit or the ability to hash", async () => {
  const { agent, calls } = fixture([refusal(2, 20, 10), undefined, refusal(6, 6)]);
  await agent.uploadFile(chatId, file(4));
  const chat = agent.chat({ id: chatId });
  await chat.send("Learn the combined limit.");
  await chat.send({ files: [file(4, pdf), file(4, pdf)] });
  expect(chat.errorDetails).toMatchObject({ code: "attachment_too_large", maxBytes: 6, maxMessageBytes: 6 });
  expect(hashed(calls)).toEqual([false, true, false]);
});
