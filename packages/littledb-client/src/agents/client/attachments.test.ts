import type { UIMessage } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fitImage } from "./attachments.js";
import { littleAgent, LittleAgentError, type LittleAgentOptions, type WireFilePart } from "./index.js";

const base = "https://agent.example/c/lc_fixture";
const user = "anon:fixture";
const chatId = "chat:fixture";
const filesPath = "/c/lc_fixture/chats/chat%3Afixture/files";
const pdf = { type: "file", url: `littledb-file:${"a".repeat(64)}`, mediaType: "application/pdf", filename: "fixture & notes.pdf" } as const;
const png = { type: "file", url: `littledb-file:${"b".repeat(64)}`, mediaType: "image/png" } as const;

function uploaded({ type: _type, ...part }: WireFilePart, bytes: number) {
  return Response.json({ ...part, bytes }, { status: 201 });
}

function oversized(maxBytes?: unknown) {
  return Response.json({ code: "attachment_too_large", error: "fixture refusal", maxBytes }, { status: 413 });
}

function fixture(handle: (request: Request) => Response | Promise<Response>, options: LittleAgentOptions = {}) {
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => handle(new Request(input, init)));
  const legacyFetch: typeof globalThis.fetch = (input, init) => init?.method === "GET" && new URL(String(input)).pathname === filesPath
    ? Promise.resolve(new Response(null, { status: 405 }))
    : fetch(input, init);
  return { agent: littleAgent(base, { user, fetch: legacyFetch, ...options }), fetch };
}

function sendParts(agent: ReturnType<typeof littleAgent>, parts: UIMessage["parts"]) {
  return agent.transport().sendMessages({
    chatId, messages: [{ id: "user", role: "user", parts }], trigger: "submit-message",
    messageId: undefined, abortSignal: undefined,
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("managed chat attachments", () => {
  it("sends and reads files from a Worker, which refuses the redirect mode error", async () => {
    const worker = fixture(async request => request.method === "POST" ? uploaded(png, 3) : new Response("png"));
    const agent = littleAgent("https://agent.example", { user, fetch: async (input, init) => {
      if (init?.redirect === "error") throw new TypeError("Invalid redirect value, must be one of \"follow\" or \"manual\".");
      return worker.fetch(input, init);
    } });
    const part = await agent.uploadFile(chatId, new File(["png"], "photo.png", { type: png.mediaType }));
    expect(part.url).toBe(png.url);
    expect(await (await agent.readFile(chatId, part)).text()).toBe("png");
  });

  it("uploads each file in order and sends one chat with only text and references", async () => {
    const identity = vi.fn(() => user);
    const document = "%PDF-1.0\n%%EOF";
    const { agent, fetch } = fixture(async request => {
      const parsed = new URL(request.url);
      expect(parsed.origin).toBe("https://agent.example");
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("x-little-user")).toBe(user);
      if (parsed.pathname.endsWith("/chat")) {
        const body = await request.json();
        expect(body).toMatchObject({ chatId, message: { parts: [{ type: "text", text: "Review both." }, pdf, png] } });
        return new Response("data: [DONE]\n\n");
      }
      expect(parsed.pathname).toBe(filesPath);
      if (request.headers.get("content-type") === pdf.mediaType) {
        expect(parsed.searchParams.get("name")).toBe(pdf.filename);
        expect(await request.text()).toBe(document);
        return uploaded(pdf, document.length);
      }
      expect(parsed.search).toBe("");
      expect(request.headers.get("content-type")).toBe(png.mediaType);
      expect(new Uint8Array(await request.arrayBuffer())).toEqual(new Uint8Array([2, 3]));
      return uploaded(png, 2);
    }, { user: identity });
    const chat = agent.chat({ id: chatId });
    await chat.send({ text: "Review both.", files: [
      new File([document], pdf.filename, { type: pdf.mediaType }),
      { data: new Uint8Array([1, 2, 3, 4]).subarray(1, 3), mediaType: png.mediaType },
    ] });
    expect(chat.status).toBe("ready");
    expect(chat.messages[0]?.parts).toEqual([{ type: "text", text: "Review both." }, pdf, png]);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([filesPath, filesPath, "/c/lc_fixture/chat"]);
    expect(identity).toHaveBeenCalledTimes(1);
  });

  it("sends no chat after a failed upload and identifies the failed file by position", async () => {
    const { agent, fetch } = fixture(() => fetch.mock.calls.length === 1
      ? uploaded(pdf, 1)
      : Response.json({ code: "attachment_too_large", error: "fixture-private.pdf could not be uploaded" }, { status: 413 }));
    const chat = agent.chat({ id: chatId });
    await chat.send({ files: [new Blob(["a"]), new Blob(["b"])] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every(([url]) => new URL(String(url)).pathname === filesPath)).toBe(true);
    expect(chat.messages).toEqual([]);
    expect(chat.errorDetails).toBeInstanceOf(LittleAgentError);
    expect(chat.errorDetails).toMatchObject({ code: "attachment_too_large", status: 413 });
    expect(chat.error).toBe("Could not upload attachment 2. The attachment is too large.");
  });

  it("uploads data URLs, passes references, and reads a file with the chat user", async () => {
    const { agent, fetch } = fixture(async request => {
      const url = new URL(request.url);
      if (request.method === "GET") {
        expect(url.pathname).toBe(`${filesPath}/${"b".repeat(64)}`);
        expect(request.headers.get("x-little-user")).toBe(user);
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": png.mediaType } });
      }
      if (url.pathname === filesPath) {
        const first = request.headers.get("content-type") === png.mediaType;
        expect(new Uint8Array(await request.arrayBuffer())).toEqual(Uint8Array.from(first ? [1, 2, 3] : [37, 80, 68, 70]));
        return first ? uploaded(png, 3) : uploaded(pdf, 4);
      }
      const body = await request.json();
      expect(body.message.parts).toEqual([pdf, png, pdf]);
      return new Response("data: [DONE]\n\n");
    });
    const data = { ...png, url: "data:image/png;base64,AQID" };
    const stream = await sendParts(agent, [pdf, data, { ...pdf, url: "data:application/pdf,%25PDF" }]);
    await stream.getReader().read();
    expect(data.url).toBe("data:image/png;base64,AQID");
    const result = await agent.readFile(chatId, png);
    expect(result.type).toBe("image/png");
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("refuses HTTPS parts before any request, even after an eligible data part", async () => {
    const { agent, fetch } = fixture(() => { throw new Error("unexpected request"); });
    const remote = { ...png, url: "https://images.example/fixture.png" };
    await expect(sendParts(agent, [{ ...png, url: "data:image/png;base64,AQID" }, remote]))
      .rejects.toMatchObject({ code: "invalid_attachment", message: expect.stringContaining("Pass the file itself") });
    await expect(agent.readFile(chatId, remote)).rejects.toMatchObject({ code: "invalid_attachment" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["unsupported_attachment_type", 415],
    ["attachment_too_large", 413],
    ["invalid_attachment", 400],
    ["attachments_unavailable", 409],
    ["model_cannot_read_images", 422],
    ["model_cannot_read_pdfs", 422],
  ] as const)("preserves the service's %s code", async (code, status) => {
    const { agent } = fixture(() => Response.json({ code, error: "private fixture metadata" }, { status }));
    await expect(sendParts(agent, [pdf])).rejects.toMatchObject({ code, status, name: "LittleAgentError" });
  });
});

describe("browser attachment resizing", () => {
  function canvas(width: number, height: number, failure = false) {
    const drawImage = vi.fn();
    const fillRect = vi.fn();
    const convertToBlob = vi.fn(async ({ type }: { type: string }) => {
      if (failure) throw new Error("injected canvas failure");
      return new Blob(["resized"], { type });
    });
    const createCanvas = vi.fn(function (this: unknown) {
      return { getContext: () => ({ drawImage, fillRect }), convertToBlob };
    });
    const close = vi.fn();
    const createImageBitmap = vi.fn(async (_blob: Blob) => ({ width, height, close }));
    vi.stubGlobal("OffscreenCanvas", createCanvas);
    vi.stubGlobal("createImageBitmap", createImageBitmap);
    return { drawImage, fillRect, convertToBlob, createCanvas, createImageBitmap, close };
  }

  it("uploads a 3,000 by 4,000 JPEG resized to 1,932 by 2,576 at quality 0.9", async () => {
    const fake = canvas(3000, 4000);
    const jpeg = { ...png, mediaType: "image/jpeg" };
    const { agent } = fixture(async request => {
      expect(request.headers.get("content-type")).toBe("image/jpeg");
      expect(await request.text()).toBe("resized");
      return uploaded(jpeg, 7);
    });
    const part = await agent.uploadFile(chatId, new Blob(["original"], { type: jpeg.mediaType }), { resizeImages: { maxSide: 2576 } });
    expect(part).toEqual(jpeg);
    expect(fake.createCanvas).toHaveBeenCalledWith(1932, 2576);
    expect(fake.drawImage).toHaveBeenCalledWith(expect.any(Object), 0, 0, 1932, 2576);
    expect(fake.convertToBlob).toHaveBeenCalledWith({ type: "image/jpeg", quality: 0.9 });
    expect(fake.close).toHaveBeenCalledOnce();
  });

  it.each([
    ["image/gif", 4000, undefined, false, 0],
    ["application/pdf", 4000, undefined, false, 0],
    ["image/png", 100, { maxSide: 2576 }, false, 1],
    ["image/jpeg", 4000, false, false, 0],
    ["image/jpeg", 4000, { maxSide: 2576 }, true, 1],
  ] as const)("uploads the original %s (side %s, resize %s, canvas failure %s)", async (type, side, resizeImages, failure, decodes) => {
    const fake = canvas(side, side, failure);
    const { agent } = fixture(async request => {
      expect(await request.text()).toBe("original");
      return uploaded({ ...png, mediaType: type }, 8);
    }, { resizeImages });
    await agent.uploadFile(chatId, new Blob(["original"], { type }));
    expect(fake.createImageBitmap).toHaveBeenCalledTimes(decodes);
  });

  it("honors the per-upload size override", async () => {
    const fake = canvas(1000, 500);
    const { agent } = fixture(() => uploaded(png, 7), { resizeImages: false });
    await agent.uploadFile(chatId, new Blob(["original"], { type: "image/png" }), { resizeImages: { maxSide: 200 } });
    expect(fake.createCanvas).toHaveBeenCalledWith(200, 100);
  });

  it.each([
    ["image/jpeg", "photo.jpeg", "photo.jpeg"],
    ["image/png", "screen.PNG", "screen.jpg"],
    ["image/webp", "photo.webp", "photo.jpg"],
  ] as const)("retries a 413 for %s once, with the fitted bytes and stored reference", async (type, name, fittedName) => {
    const fake = canvas(800, 400);
    const stored = { ...png, mediaType: "image/jpeg", filename: fittedName };
    const { agent, fetch } = fixture(async request => {
      const url = new URL(request.url);
      expect(url.pathname).toBe(filesPath);
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("x-little-user")).toBe(user);
      if (fetch.mock.calls.length === 1) {
        expect(url.searchParams.get("name")).toBe(name);
        expect(request.headers.get("content-type")).toBe(type);
        expect(await request.text()).toBe("original");
        return oversized(7);
      }
      expect(url.searchParams.get("name")).toBe(fittedName);
      expect(request.headers.get("content-type")).toBe("image/jpeg");
      expect(await request.text()).toBe("fitted");
      return uploaded(stored, 6);
    });
    fake.convertToBlob.mockResolvedValueOnce(new Blob(["fitted"], { type: "image/jpeg" }));
    await expect(agent.uploadFile(chatId, new File(["original"], name, { type }))).resolves.toEqual(stored);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fake.createCanvas).toHaveBeenCalledExactlyOnceWith(800, 400);
    expect(fake.convertToBlob).toHaveBeenCalledExactlyOnceWith({ type: "image/jpeg", quality: 0.85 });
    if (type === "image/jpeg") {
      expect(fake.fillRect).not.toHaveBeenCalled();
    } else {
      expect(fake.fillRect).toHaveBeenCalledExactlyOnceWith(0, 0, 800, 400);
      expect(fake.fillRect.mock.invocationCallOrder[0]).toBeLessThan(fake.drawImage.mock.invocationCallOrder[0]!);
    }
  });

  it("remembers the last refusal and fits a later image before its first upload", async () => {
    const fake = canvas(800, 400);
    const jpeg = { ...png, mediaType: "image/jpeg" };
    const { agent, fetch } = fixture(async request => {
      const bytes = (await request.arrayBuffer()).byteLength;
      if (fetch.mock.calls.length === 1) return oversized(8);
      if (fetch.mock.calls.length === 2) {
        expect(bytes).toBe(7);
        return oversized(5);
      }
      expect(bytes).toBe(4);
      return uploaded(jpeg, bytes);
    });
    const original = new Blob(["original bytes"], { type: jpeg.mediaType });
    await expect(agent.uploadFile(chatId, original)).rejects.toMatchObject({ maxBytes: 5 });
    expect(fetch).toHaveBeenCalledTimes(2);
    fake.convertToBlob.mockResolvedValueOnce(new Blob(["fits"], { type: jpeg.mediaType }));
    await expect(agent.uploadFile(chatId, original)).resolves.toEqual(jpeg);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each(["application/pdf", "image/gif"])("keeps oversized %s bytes and exposes the refusal limit", async type => {
    const fake = canvas(4000, 3000);
    const maxBytes = 2359296;
    const original = new Blob([new Uint8Array(maxBytes + 1).fill(2)], { type });
    const { agent, fetch } = fixture(async request => {
      expect(await request.arrayBuffer()).toEqual(await original.arrayBuffer());
      return oversized(maxBytes);
    });
    await expect(agent.uploadFile(chatId, original)).rejects.toMatchObject({
      code: "attachment_too_large", status: 413, maxBytes,
      message: "The attachment is too large. The limit is 2.3 MB.",
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fake.createImageBitmap).not.toHaveBeenCalled();
  });

  it.each(["client", "per upload", "no canvas"] as const)("keeps the original bytes with %s resizing disabled", async mode => {
    const fake = canvas(4000, 3000);
    if (mode === "no canvas") {
      vi.stubGlobal("OffscreenCanvas", undefined);
      vi.stubGlobal("document", undefined);
    }
    const { agent, fetch } = fixture(async request => {
      expect(await request.text()).toBe("original");
      return oversized(7);
    }, mode === "client" ? { resizeImages: false } : {});
    await expect(agent.uploadFile(chatId, new Blob(["original"], { type: "image/jpeg" }),
      mode === "per upload" ? { resizeImages: false } : undefined)).rejects.toMatchObject({ maxBytes: 7 });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fake.createImageBitmap).not.toHaveBeenCalled();
  });

  it.each([undefined, "7", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])("keeps the existing refusal with unusable maxBytes %s", async maxBytes => {
    const fake = canvas(800, 400);
    const { agent, fetch } = fixture(() => oversized(maxBytes));
    await expect(agent.uploadFile(chatId, new Blob(["original"], { type: "image/jpeg" }))).rejects.toMatchObject({
      maxBytes: undefined, message: "The attachment is too large.",
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fake.createCanvas).not.toHaveBeenCalled();
  });

  it.each([
    { code: "unsupported_attachment_type", status: 413 },
    { code: "attachment_too_large", status: 400 },
  ])("does not retry $code with status $status even with maxBytes", async ({ code, status }) => {
    const fake = canvas(800, 400);
    const { agent, fetch } = fixture(() => Response.json({ code, maxBytes: 7 }, { status }));
    await expect(agent.uploadFile(chatId, new Blob(["original"], { type: "image/jpeg" }))).rejects.toMatchObject({
      code, status,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fake.createCanvas).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps the service refusal after three unsuccessful encodes (known limit %s)", async known => {
    const fake = canvas(800, 400);
    const { agent, fetch } = fixture(() => oversized(5), { resizeImages: { maxSide: 2576 } });
    if (known) {
      await expect(agent.uploadFile(chatId, new Blob(["%PDF"], { type: "application/pdf" }))).rejects.toMatchObject({ maxBytes: 5 });
      fetch.mockClear();
    }
    await expect(agent.uploadFile(chatId, new Blob(["original"], { type: "image/jpeg" }))).rejects.toMatchObject({
      code: "attachment_too_large", maxBytes: 5,
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fake.convertToBlob).toHaveBeenCalledTimes(3);
    expect(fake.close).toHaveBeenCalledTimes(2);
  });

  it("stops before posting the fitted bytes when the signal aborts during encoding", async () => {
    const fake = canvas(800, 400);
    const controller = new AbortController();
    fake.convertToBlob.mockImplementationOnce(async ({ type }) => {
      controller.abort();
      return new Blob(["fits"], { type });
    });
    const { agent, fetch } = fixture(() => oversized(7));
    await expect(agent.uploadFile(chatId, new Blob(["original"], { type: "image/jpeg" }), {
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("fits a message's largest image first before uploading in message order", async () => {
    const fake = canvas(800, 400);
    const maxBytes = 1_000_000;
    const first = new File([new Uint8Array(700_000)], "screen.png", { type: "image/png" });
    const second = new File([new Uint8Array(800_000)], "photo.jpg", { type: "image/jpeg" });
    const firstPart = { ...png, filename: "screen.jpg", mediaType: "image/jpeg" };
    const secondPart = { ...firstPart, url: pdf.url, filename: "photo.jpg" };
    const { agent, fetch } = fixture(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/chat")) {
        if (fetch.mock.calls.length === 1) return oversized(maxBytes);
        expect(await request.json()).toMatchObject({ message: { parts: [firstPart, secondPart] } });
        return new Response("data: [DONE]\n\n");
      }
      expect(fake.convertToBlob).toHaveBeenCalledTimes(2);
      const bytes = (await request.arrayBuffer()).byteLength;
      if (url.searchParams.get("name") === firstPart.filename) {
        expect(bytes).toBe(470_000);
        return uploaded(firstPart, bytes);
      }
      expect(url.searchParams.get("name")).toBe(secondPart.filename);
      expect(bytes).toBe(490_000);
      return uploaded(secondPart, bytes);
    }, { resizeImages: { maxSide: 2576 } });
    const chat = agent.chat({ id: chatId });
    await chat.send("Learn the limit from a turn refusal.");
    expect(chat.errorDetails).toMatchObject({ maxBytes });
    fake.convertToBlob
      .mockResolvedValueOnce(new Blob([new Uint8Array(490_000)], { type: "image/jpeg" }))
      .mockResolvedValueOnce(new Blob([new Uint8Array(470_000)], { type: "image/jpeg" }));
    await chat.send({ files: [first, second] });
    expect(chat.status).toBe("ready");
    expect(fake.createImageBitmap.mock.calls.map(([blob]) => blob)).toEqual([first, second, second, first]);
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname))
      .toEqual(["/c/lc_fixture/chat", filesPath, filesPath, "/c/lc_fixture/chat"]);
  });

  it("sends neither files nor a turn if a message cannot fit the learned limit", async () => {
    const fake = canvas(800, 400);
    const maxBytes = 1_000_000;
    const { agent, fetch } = fixture(() => oversized(maxBytes));
    await expect(agent.uploadFile(chatId, new Blob(["%PDF"], { type: "application/pdf" }))).rejects.toMatchObject({ maxBytes });
    fetch.mockClear();
    const chat = agent.chat({ id: chatId });
    fake.convertToBlob.mockResolvedValue(new Blob([new Uint8Array(300_000)], { type: "image/jpeg" }));
    await chat.send({ files: [
      new Blob([new Uint8Array(800_000)], { type: "application/pdf" }),
      new Blob([new Uint8Array(400_000)], { type: "image/jpeg" }),
    ] });
    expect(fake.convertToBlob).toHaveBeenCalledTimes(3);
    expect(fetch).not.toHaveBeenCalled();
    expect(chat.messages).toEqual([]);
    expect(chat.errorDetails).toMatchObject({ code: "attachment_too_large", maxBytes });
    expect(chat.error).toContain("The limit is 1.0 MB.");
  });
});

it("chooses each smaller canvas size from the previous encoded size", async () => {
  const close = vi.fn();
  const decode = vi.fn(async () => ({ width: 800, height: 400, close }) as ImageBitmap);
  const encode = vi.fn()
    .mockResolvedValueOnce(new Blob([new Uint8Array(40_000)], { type: "image/jpeg" }))
    .mockResolvedValueOnce(new Blob([new Uint8Array(16_000)], { type: "image/jpeg" }))
    .mockResolvedValueOnce(new Blob([new Uint8Array(9_000)], { type: "image/jpeg" }));
  const fitted = await fitImage(new Blob([], { type: "image/jpeg" }), 10_000, { decode, encode });
  expect(fitted?.size).toBe(9_000);
  expect(encode.mock.calls.map(([, width, height]) => [width, height])).toEqual([[800, 400], [380, 190], [285, 142]]);
  expect(close).toHaveBeenCalledOnce();
});
