import { createHash } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { littleAgent, type LittleAgentOptions, type ResizeImages } from "./index.js";

const base = "https://agent.example/c/lc_fixture";
const chatId = "fixture:chat";
const route = base + "/chats/fixture%3Achat/files";
const jpeg = "image/jpeg";
const pdf = "application/pdf";
const hashHeader = "x-littledb-sha256";
const maxBytes = 2_359_296;
const maxBytesWithSha256 = 7_500_000;
const maxMessageBytes = 91_281_408;
const advice = {
  image: { maxBytes, maxBytesWithSha256 },
  pdf: { maxBytes, maxBytesWithSha256: maxMessageBytes },
  maxMessageBytes,
};

function file(size: number, type = jpeg) {
  return new Blob([new Uint8Array(size).fill(7)], { type });
}

function uploaded(request: Request, imageEdge?: unknown) {
  if (request.url.endsWith("/chat")) return new Response("data: [DONE]\n\n");
  return Response.json({
    url: "littledb-file:" + "a".repeat(64), mediaType: request.headers.get("content-type"), bytes: 1, imageEdge,
  }, { status: 201 });
}

function fixture(
  ask: (request: Request) => Response | Promise<Response>,
  post: (request: Request) => Response | Promise<Response> = uploaded,
  options: Pick<LittleAgentOptions, "user" | "resizeImages"> = {},
) {
  const calls: Request[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    calls.push(request);
    return request.method === "GET" ? ask(request) : post(request);
  };
  const agent = littleAgent(base, { user: "anon:fixture", fetch, ...options });
  return { agent, calls, fetch };
}

function canvas(encode: (side: number, quality: number | undefined) => Blob = () => file(3_000_000)) {
  const decode = vi.fn(async (_blob: Blob) => ({ width: 4000, height: 3000, close() {} }));
  const drawn = vi.fn(encode);
  vi.stubGlobal("createImageBitmap", decode);
  vi.stubGlobal("OffscreenCanvas", class {
    constructor(private readonly width: number, private readonly height: number) {}
    getContext() { return { drawImage() {}, fillRect() {} }; }
    async convertToBlob({ quality }: { quality?: number }) {
      return drawn(Math.max(this.width, this.height), quality);
    }
  });
  return { drawn, decode };
}

async function expectBytes(request: Request, expected: Blob, hashed: boolean) {
  const bytes = Buffer.from(await request.arrayBuffer());
  expect(bytes.equals(Buffer.from(await expected.arrayBuffer()))).toBe(true);
  expect(request.headers.get(hashHeader)).toBe(hashed ? createHash("sha256").update(bytes).digest("hex") : null);
}

const methods = (calls: Request[]) => calls.map(request => request.method);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, decline) => {
    resolve = accept;
    reject = decline;
  });
  return { promise, resolve, reject };
}

afterEach(() => vi.unstubAllGlobals());

const word = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

it("uses the upload advice for each document's own kind and sends the original bytes", async () => {
  const { agent, calls } = fixture(() => Response.json({
    ...advice,
    word: { maxBytes: 4, maxBytesWithSha256: 16 },
    sheet: { maxBytes: 5, maxBytesWithSha256: 16 },
    deck: { maxBytes: 6, maxBytesWithSha256: 16 },
    text: { maxBytes: 7, maxBytesWithSha256: 16 },
    other: { maxBytes: 8, maxBytesWithSha256: 16 },
  }));
  const files = [
    new File(["PK\x03\x04word"], "synthetic.docx", { type: word }),
    new File(["PK\x03\x04s"], "synthetic.ods", { type: "application/vnd.oasis.opendocument.spreadsheet" }),
    new File(["PK\x03\x04deck"], "synthetic.pptx", { type: "" }),
    new File(["a,b,c\n"], "synthetic.csv", { type: "text/plain" }),
    new File(["PK\x03\x04 bundle"], "synthetic.zip", { type: "application/zip" }),
  ];
  for (const document of files) await agent.uploadFile(chatId, document);
  expect(methods(calls)).toEqual(["GET", "POST", "POST", "POST", "POST", "POST"]);
  expect(calls[1]?.headers.get("content-type")).toBe(word);
  expect(calls[3]?.headers.get("content-type")).toBe("application/octet-stream");
  for (const [index, document] of files.entries()) {
    const request = calls[index + 1]!;
    expect(new URL(request.url).searchParams.get("name")).toBe(document.name);
    await expectBytes(request, document, index === 0 || index === 2 || index === 4);
  }
});

it("learns a document offer from a size refusal and leaves unsupported types to the service", async () => {
  let wordPosts = 0;
  const { agent, calls } = fixture(() => new Response(null, { status: 404 }), request => {
    if (request.headers.get("content-type") !== word) {
      return Response.json({ code: "unsupported_attachment_type" }, { status: 415 });
    }
    return wordPosts++ === 0
      ? Response.json({ code: "attachment_too_large", maxBytes: 4, maxBytesWithSha256: 16, maxMessageBytes: 32 }, { status: 413 })
      : uploaded(request);
  });
  const document = new File(["PK\x03\x04word"], "synthetic.docx", { type: word });
  await expect(agent.uploadFile(chatId, document)).resolves.toMatchObject({ mediaType: word });
  await expect(agent.uploadFile(chatId, file(8, "application/x-unknown"))).rejects.toMatchObject({
    code: "unsupported_attachment_type", status: 415,
  });
  expect(methods(calls)).toEqual(["GET", "POST", "POST", "POST"]);
  await expectBytes(calls[1]!, document, false);
  await expectBytes(calls[2]!, document, true);
  expect(calls[3]?.headers.get(hashHeader)).toBeNull();
});

it("asks once and posts the first photo at the stated edge with the hash of the resized bytes", async () => {
  const resized = file(3_000_000);
  const { drawn } = canvas(() => resized);
  const { agent, calls } = fixture(() => Response.json({ ...advice, imageEdge: 2048 }));
  const original = file(5_000_000);
  const controller = new AbortController();
  await agent.uploadFile(chatId, original, { signal: controller.signal });
  expect(methods(calls)).toEqual(["GET", "POST"]);
  expect(calls.map(r => [r.url, r.redirect, r.headers.get("x-little-user")])).toEqual(
    Array(2).fill([route, "manual", "anon:fixture"]),
  );
  expect(calls[0]!.headers.has(hashHeader)).toBe(false);
  expect(calls[0]!.cache).toBe("no-store");
  expect(calls[0]!.body).toBeNull();
  expect(drawn).toHaveBeenCalledExactlyOnceWith(2048, 0.9);
  await expectBytes(calls[1]!, resized, true);
});

it("fits a first photo over the offered byte ceiling before hashing and posting it", async () => {
  const fitted = file(maxBytesWithSha256);
  const { drawn } = canvas(() => fitted);
  const { agent, calls } = fixture(() => Response.json({ ...advice, imageEdge: null }));
  await agent.uploadFile(chatId, file(maxBytesWithSha256 + 1, "image/png"));
  expect(methods(calls)).toEqual(["GET", "POST"]);
  expect(drawn).toHaveBeenCalledExactlyOnceWith(4000, 0.85);
  expect(calls[1]!.headers.get("content-type")).toBe(jpeg);
  await expectBytes(calls[1]!, fitted, true);
});

it.each([
  [null, jpeg],
  [undefined, jpeg],
  [2048, pdf],
] as const)("posts the original with a hash when imageEdge is %s and the type is %s", async (imageEdge, type) => {
  const { decode } = canvas();
  const original = file(5_000_000, type);
  const { agent, calls } = fixture(() => Response.json({ ...advice, imageEdge }));
  await agent.uploadFile(chatId, original);
  expect(methods(calls)).toEqual(["GET", "POST"]);
  expect(decode).not.toHaveBeenCalled();
  await expectBytes(calls[1]!, original, true);
});

it.each([
  [1600, 2048, 1600],
  [3000, 2048, 2048],
  [1600, null, 1600],
] as const)("combines developer maxSide %i and service edge %s into %i", async (maxSide, imageEdge, expected) => {
  const { drawn } = canvas();
  const { agent, calls } = fixture(() => Response.json({ ...advice, imageEdge }));
  await agent.uploadFile(chatId, file(5_000_000), { resizeImages: { maxSide } });
  expect(methods(calls)).toEqual(["GET", "POST"]);
  expect(drawn).toHaveBeenCalledExactlyOnceWith(expected, 0.9);
});

it.each(["client", "upload"] as const)("honors resizing opt-out at the %s for both pixel and byte limits", async where => {
  const { decode } = canvas();
  const resizeImages: ResizeImages | undefined = where === "client" ? false : undefined;
  const { agent, calls } = fixture(() => Response.json({ ...advice, imageEdge: 2048, maxMessageBytes: maxBytes }), uploaded, { resizeImages });
  const original = file(maxBytesWithSha256 + 1);
  if (where === "client") {
    const chat = agent.chat({ id: chatId });
    await chat.send({ files: [original] });
    expect(chat.status).toBe("ready");
    expect(methods(calls)).toEqual(["GET", "POST", "POST"]);
  } else {
    await agent.uploadFile(chatId, original, { resizeImages: false });
    expect(methods(calls)).toEqual(["GET", "POST"]);
  }
  expect(decode).not.toHaveBeenCalled();
  await expectBytes(calls[1]!, original, true);
});

it.each([
  [null, [2048]],
  [1024, [2048, 1024]],
  [undefined, [2048, 2048]],
  [0, [2048, 2048]],
] as const)("uses the edge from a 201 (%s) when preparing the next photo", async (newEdge, edges) => {
  const { drawn } = canvas();
  let posts = 0;
  const { agent, calls } = fixture(() => Response.json({ ...advice, imageEdge: 2048 }),
    request => uploaded(request, posts++ === 0 ? newEdge : undefined));
  const original = file(5_000_000);
  await agent.uploadFile(chatId, original);
  await agent.uploadFile(chatId, original);
  expect(methods(calls)).toEqual(["GET", "POST", "POST"]);
  expect(drawn.mock.calls.map(([side]) => side)).toEqual(edges);
  if (newEdge === null) await expectBytes(calls[2]!, original, true);
});

it("honors a changed edge on the next file in a message with a known combined limit", async () => {
  const { drawn } = canvas();
  let posts = 0;
  const { agent, calls } = fixture(() => Response.json({ ...advice, imageEdge: 2048 }),
    request => uploaded(request, posts++ === 0 ? null : undefined));
  const chat = agent.chat({ id: chatId });
  const original = file(5_000_000);
  await chat.send({ files: [original, original] });
  expect(chat.status).toBe("ready");
  expect(methods(calls)).toEqual(["GET", "POST", "POST", "POST"]);
  expect(drawn.mock.calls.map(([side]) => side)).toEqual([2048, 2048]);
  await expectBytes(calls[2]!, original, true);
});

it.each([false, true])("learns a 413 edge before the single retry, byte fit needed: %s", async needsByteFit => {
  const resized = file(needsByteFit ? 8_000_000 : 3_000_000);
  const fitted = file(maxBytesWithSha256);
  const { drawn, decode } = canvas((_, quality) => quality === 0.9 ? resized : fitted);
  let posts = 0;
  const { agent, calls } = fixture(() => new Response(null, { status: 500 }), request => posts++ === 0
    ? Response.json({ ...advice.image, maxMessageBytes, code: "attachment_too_large", imageEdge: 2048 }, { status: 413 })
    : uploaded(request));
  const original = file(5_000_000);
  await agent.uploadFile(chatId, original);
  expect(methods(calls)).toEqual(["GET", "POST", "POST"]);
  expect(drawn).toHaveBeenNthCalledWith(1, 2048, 0.9);
  if (needsByteFit) expect(decode).toHaveBeenNthCalledWith(2, resized);
  else expect(drawn).toHaveBeenCalledOnce();
  await expectBytes(calls[1]!, original, false);
  await expectBytes(calls[2]!, needsByteFit ? fitted : resized, true);
});

it("uses the original for the retry when a refusal replaces the earlier edge with null", async () => {
  const { drawn } = canvas();
  let posts = 0;
  const { agent, calls } = fixture(() => Response.json({ ...advice, imageEdge: 2048 }), request => posts++ === 0
    ? Response.json({ ...advice.image, maxMessageBytes, code: "attachment_too_large", imageEdge: null }, { status: 413 })
    : uploaded(request));
  const original = file(5_000_000);
  await agent.uploadFile(chatId, original);
  expect(methods(calls)).toEqual(["GET", "POST", "POST"]);
  expect(drawn).toHaveBeenCalledExactlyOnceWith(2048, 0.9);
  await expectBytes(calls[2]!, original, true);
});

it.each([404, 405])("remembers a legacy %i across chats of the same connection and user", async status => {
  const { decode } = canvas();
  let posts = 0;
  const { agent, calls } = fixture(() => new Response(null, { status }), request => posts++ === 0
    ? Response.json({ ...advice.image, maxMessageBytes, code: "attachment_too_large" }, { status: 413 })
    : uploaded(request));
  const original = file(5_000_000);
  await agent.uploadFile(chatId, original);
  await agent.uploadFile("other-chat", original);
  expect(methods(calls)).toEqual(["GET", "POST", "POST", "POST"]);
  expect(decode).not.toHaveBeenCalled();
  await expectBytes(calls[2]!, original, true);
  await expectBytes(calls[3]!, original, false);
});

it.each(["network", "500", "201", "invalid json", "redirected", "different destination"])(
  "falls back after a %s ask and can ask again on the next upload",
  async problem => {
    let asks = 0;
    const { agent, calls } = fixture(() => {
      if (asks++ > 0) return Response.json(advice);
      if (problem === "network") throw new Error("private fixture network detail");
      if (problem === "500") return new Response(null, { status: 500 });
      if (problem === "201") return Response.json(advice, { status: 201 });
      if (problem === "invalid json") return new Response("unparseable");
      const response = problem === "redirected"
        ? Response.json(advice)
        : new Response(null, { status: 404 });
      Object.defineProperty(response, problem === "redirected" ? "redirected" : "url", {
        value: problem === "redirected" ? true : "https://elsewhere.example/chats/fixture%3Achat/files",
      });
      return response;
    });
    const original = file(5_000_000);
    await agent.uploadFile(chatId, original);
    await agent.uploadFile(chatId, original);
    expect(methods(calls)).toEqual(["GET", "POST", "GET", "POST"]);
    expect(calls.every(r => r.url === route && r.redirect === "manual")).toBe(true);
    await expectBytes(calls[1]!, original, false);
    await expectBytes(calls[3]!, original, true);
  },
);

it.each([0, -1, 1.5, "2048", [], Number.MAX_SAFE_INTEGER + 1])("ignores malformed advice values %j and unknown kinds", async value => {
  const { decode } = canvas();
  const { agent, calls } = fixture(() => Response.json({
    image: { maxBytes: value, maxBytesWithSha256 }, pdf: [], maxMessageBytes: value, imageEdge: value,
    future: { maxBytes: 1, maxBytesWithSha256 },
  }));
  const original = file(5_000_000);
  await agent.uploadFile(chatId, original);
  await agent.uploadFile(chatId, original);
  expect(methods(calls)).toEqual(["GET", "POST", "GET", "POST"]);
  expect(decode).not.toHaveBeenCalled();
  await expectBytes(calls[1]!, original, false);
  await expectBytes(calls[3]!, original, false);
});

it("accepts valid fields beside malformed ones without granting a hash from an invalid offer", async () => {
  const { drawn } = canvas();
  const { agent, calls } = fixture(() => Response.json({
    image: { maxBytes: maxBytesWithSha256, maxBytesWithSha256 }, pdf: null, maxMessageBytes: "invalid", imageEdge: 2048,
  }));
  await agent.uploadFile(chatId, file(5_000_000));
  await agent.uploadFile(chatId, file(5_000_000));
  expect(methods(calls)).toEqual(["GET", "POST", "POST"]);
  expect(drawn.mock.calls.map(([side]) => side)).toEqual([2048, 2048]);
  expect(calls.every(request => !request.headers.has(hashHeader))).toBe(true);
});

it("shares one in-flight ask between uploadFile calls and send, which fits its three-file message", async () => {
  const pending = deferred<Response>();
  const { drawn } = canvas(() => file(750_000));
  const { agent, calls } = fixture(() => pending.promise);
  const first = agent.uploadFile(chatId, file(3_000_000, pdf));
  const second = agent.uploadFile(chatId, file(3_000_000, pdf));
  const chat = agent.chat({ id: chatId });
  const send = chat.send({ files: Array(3).fill(file(5_000_000)) });
  await Promise.resolve();
  expect(methods(calls)).toEqual(["GET"]);
  pending.resolve(Response.json({ ...advice, maxMessageBytes: maxBytes }));
  await Promise.all([first, second, send]);
  expect(chat.status).toBe("ready");
  expect(methods(calls)).toEqual(["GET", "POST", "POST", "POST", "POST", "POST", "POST"]);
  const photos = calls.filter(request => request.headers.get("content-type") === jpeg);
  expect(photos).toHaveLength(3);
  for (const photo of photos) await expectBytes(photo, file(750_000), false);
  expect(drawn).toHaveBeenCalledTimes(3);
});

it("makes only one ask for all files when that send's ask fails", async () => {
  const { agent, calls } = fixture(() => new Response(null, { status: 500 }));
  const chat = agent.chat({ id: chatId });
  await chat.send({ files: [file(1), file(2), file(3)] });
  expect(chat.status).toBe("ready");
  expect(methods(calls)).toEqual(["GET", "POST", "POST", "POST", "POST"]);
});

it("does not apply a late ask to the new user or apply one chat's edge or offer to another chat", async () => {
  const pending = deferred<Response>();
  const started = deferred<void>();
  const { drawn } = canvas();
  let user = "anon:first";
  const { agent, calls } = fixture(request => {
    if (request.headers.get("x-little-user") === "anon:first") {
      started.resolve();
      return pending.promise;
    }
    return Response.json(request.url === route ? { ...advice, imageEdge: null } : { image: { maxBytes: maxBytesWithSha256 } });
  }, uploaded, { user: () => user });
  const original = file(5_000_000);
  const first = agent.uploadFile(chatId, original);
  await started.promise;
  user = "anon:second";
  await agent.uploadFile(chatId, original);
  pending.resolve(Response.json({ ...advice, imageEdge: 2048 }));
  await first;
  await agent.uploadFile("other-chat", original);
  expect(methods(calls)).toEqual(["GET", "GET", "POST", "POST", "GET", "POST"]);
  expect(calls.map(r => r.headers.get("x-little-user"))).toEqual([
    "anon:first", "anon:second", "anon:second", "anon:first", "anon:second", "anon:second",
  ]);
  expect(drawn).toHaveBeenCalledExactlyOnceWith(2048, 0.9);
  await expectBytes(calls[2]!, original, true);
  await expectBytes(calls[5]!, original, false);
});

it("scopes an unsupported ask to the connection and identity that received it", async () => {
  const original = file(5_000_000);
  let user = "anon:first";
  const { agent, fetch, calls } = fixture(request => request.url === route && request.headers.get("x-little-user") === "anon:first"
    ? new Response(null, { status: 404 })
    : Response.json(advice), uploaded, { user: () => user });
  await agent.uploadFile(chatId, original);
  await agent.uploadFile("second-chat", original);
  user = "anon:second";
  await agent.uploadFile(chatId, original);
  await littleAgent(base + "-other", { fetch, user: "anon:first" }).uploadFile(chatId, original);
  expect(methods(calls)).toEqual(["GET", "POST", "POST", "GET", "POST", "GET", "POST"]);
  await expectBytes(calls[4]!, original, true);
  await expectBytes(calls[6]!, original, true);
});

it("keeps a bare legacy refusal in its chat without erasing another chat's advice", async () => {
  const { drawn } = canvas();
  const { agent, calls } = fixture(
    request => request.url === route ? Response.json({ ...advice, imageEdge: 2048 }) : new Response(null, { status: 405 }),
    request => request.url === route ? uploaded(request)
      : Response.json({ code: "attachment_too_large", maxBytes: 1 }, { status: 413 }),
  );
  const original = file(5_000_000);
  await agent.uploadFile(chatId, original);
  await expect(agent.uploadFile("other", file(4, pdf))).rejects.toMatchObject({ status: 413 });
  await agent.uploadFile(chatId, original);
  expect(methods(calls)).toEqual(["GET", "POST", "GET", "POST", "POST"]);
  expect(drawn.mock.calls.map(([side]) => side)).toEqual([2048, 2048]);
  await expectBytes(calls[4]!, file(3_000_000), true);
});

it("passes the leading upload's abort signal and lets a waiting upload abort on its own", async () => {
  const pending = deferred<Response>();
  const started = deferred<void>();
  const leader = new AbortController();
  const waiter = new AbortController();
  const original = file(1);
  const { agent, calls } = fixture(request => {
    request.signal.addEventListener("abort", () => pending.reject(request.signal.reason), { once: true });
    started.resolve();
    return pending.promise;
  });
  const first = agent.uploadFile(chatId, original, { signal: leader.signal });
  await started.promise;
  const second = agent.uploadFile(chatId, original, { signal: waiter.signal });
  waiter.abort();
  await expect(second).rejects.toMatchObject({ name: "AbortError" });
  expect(calls[0]!.signal.aborted).toBe(false);
  leader.abort();
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(calls[0]!.signal.aborted).toBe(true);
  expect(methods(calls)).toEqual(["GET"]);
});

it("counts only pictures and PDFs towards a message's size", async () => {
  const document = { maxBytes, maxBytesWithSha256: 100_000_000 };
  const { agent, calls } = fixture(() => Response.json({ image: { maxBytes }, pdf: { maxBytes }, word: document, other: document, maxMessageBytes: maxBytes }));
  const zip = file(5_000_000, "application/zip");
  const word = { data: new Uint8Array(3_000_000), mediaType: "", filename: "report.docx" };
  const chat = agent.chat({ id: chatId });
  await chat.send({ text: "Look.", files: [zip, file(2_000_000, pdf), word] });
  expect(chat.error).toBeUndefined();
  expect(chat.status).toBe("ready");
  expect(methods(calls)).toEqual(["GET", "POST", "POST", "POST", "POST"]);
  await expectBytes(calls[1]!, zip, true);

  await chat.send({ files: [zip, file(2_000_000, pdf), file(2_000_000, pdf)] });
  expect(chat.errorDetails).toMatchObject({ code: "attachment_too_large", maxBytes, maxMessageBytes: maxBytes });
  expect(calls).toHaveLength(5);
});
