import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { afterEach, expect, it, vi } from "vitest";
import { main } from "./main.js";
import { formatCliError } from "./network.js";

vi.mock("node:readline/promises", () => ({ createInterface: vi.fn() }));

const base = "https://agent.example/c/lc_fixture";
const document = "%PDF-1.0\n%%EOF";
const reference = `littledb-file:${"a".repeat(64)}`;
const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function localFixture() {
  const dir = await mkdtemp(join(tmpdir(), "chat-attachment-test-"));
  directories.push(dir);
  const path = join(dir, "synthetic photo.jpg");
  // The file's type comes from its signature, independent of its extension.
  await writeFile(path, document);
  return { dir, path };
}

it("chat --file uploads each explicit file before the first chat and /file queues one for the next turn", async () => {
  const { path } = await localFixture();
  const lines = ["First prompt.", `/file ${path}`, "Second prompt.", "Done."];
  vi.mocked(createInterface).mockReturnValue({
    close: vi.fn(),
    async *[Symbol.asyncIterator]() { yield* lines; },
  } as unknown as ReturnType<typeof createInterface>);
  const output = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const requests: { method: string; path: string; body: unknown }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const contentType = request.headers.get("content-type");
    requests.push({ method: request.method, path: url.pathname, body: contentType === "application/json"
      ? await request.json() : await request.text() });
    if (url.pathname.endsWith("/files")) {
      if (request.method === "GET") {
        expect(url.search).toBe("");
        return Response.json({ pdf: { maxBytes: 256 }, maxMessageBytes: 512 });
      }
      expect(contentType).toBe("application/pdf");
      expect(url.searchParams.get("name")).toBe("synthetic photo.jpg");
      return Response.json({ url: reference, mediaType: contentType, bytes: document.length }, { status: 201 });
    }
    if (url.pathname.endsWith("/chat")) return new Response("data: [DONE]\n\n");
    return Response.json({ agent: "fixture", branch: "dev", version: null });
  });
  vi.stubGlobal("fetch", fetch);

  await main(["chat", base, "--chat", "fixture-id", "--file", path, `--file=${path}`]);

  const prefix = "/c/lc_fixture";
  const part = { type: "file", url: reference, mediaType: "application/pdf" };
  expect(requests.map(request => [request.method, request.path])).toEqual([
    ["GET", prefix], ["GET", `${prefix}/chats/fixture-id/files`],
    ["POST", `${prefix}/chats/fixture-id/files`], ["POST", `${prefix}/chats/fixture-id/files`],
    ["POST", `${prefix}/chat`], ["POST", `${prefix}/chats/fixture-id/files`], ["POST", `${prefix}/chat`], ["POST", `${prefix}/chat`],
  ]);
  expect(requests[2]?.body).toBe(document);
  expect(requests[4]?.body).toMatchObject({ message: { parts: [{ type: "text", text: lines[0] }, part, part] } });
  expect(requests[6]?.body).toMatchObject({ message: { parts: [{ type: "text", text: lines[2] }, part] } });
  expect(requests[7]?.body).toMatchObject({ message: { parts: [{ type: "text", text: lines[3] }] } });
  expect(JSON.stringify(output.mock.calls)).not.toMatch(/synthetic photo|%PDF-/);
});

it("chat --file rejects symlinks before any request", async () => {
  const { dir, path } = await localFixture();
  const link = join(dir, "link.pdf");
  await symlink(path, link);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(main(["chat", base, "--file", link])).rejects.toThrow("Could not open the chat attachment.");
  await expect(main(["chat", base, "--file"])).rejects.toThrow("Pass a local path");
  expect(fetch).not.toHaveBeenCalled();
});

it("chat --file sends every other kind of file as it is", async () => {
  const { dir } = await localFixture();
  // Neither a zip nor text behind the name of a PDF is a kind the message itself can carry.
  const files = { "bundle.zip": Buffer.from("PK\x03\x04synthetic"), "notes.pdf": Buffer.from("Only text."), "Makefile": Buffer.from("all:\n") };
  const paths = await Promise.all(Object.entries(files).map(async ([name, data]) => {
    const path = join(dir, name);
    await writeFile(path, data);
    return path;
  }));
  vi.mocked(createInterface).mockReturnValue({
    close: vi.fn(),
    async *[Symbol.asyncIterator]() { yield "Open them."; },
  } as unknown as ReturnType<typeof createInterface>);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const uploads: Record<string, Buffer> = {};
  let sent: unknown;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (request.url === base) return Response.json({ agent: "fixture", branch: "dev" });
    if (url.pathname.endsWith("/chat")) {
      sent = await request.json();
      return new Response("data: [DONE]\n\n");
    }
    if (request.method === "GET") return Response.json({ other: { maxBytes: 64 }, maxMessageBytes: 256 });
    expect(request.headers.get("content-type")).toBe("application/octet-stream");
    const filename = url.searchParams.get("name")!;
    uploads[filename] = Buffer.from(await request.arrayBuffer());
    return Response.json({ url: reference, mediaType: "application/octet-stream", bytes: uploads[filename].length, filename }, { status: 201 });
  });
  await main(["chat", base, ...paths.flatMap(path => ["--file", path])]);
  expect(uploads).toEqual(files);
  expect(sent).toMatchObject({ message: { parts: [
    { type: "text", text: "Open them." },
    ...Object.keys(files).map(filename => ({ type: "file", url: reference, mediaType: "application/octet-stream", filename })),
  ] } });
});

it("chat --file uploads an Office type with the hash from its own kind's limit advice", async () => {
  const { dir } = await localFixture();
  const path = join(dir, "synthetic.DOCX");
  const data = Buffer.from("PK\x03\x04synthetic");
  const mediaType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  await writeFile(path, data);
  vi.mocked(createInterface).mockReturnValue({
    close: vi.fn(),
    async *[Symbol.asyncIterator]() { yield "Read the file."; },
  } as unknown as ReturnType<typeof createInterface>);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const routes: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    routes.push(`${request.method} ${url.pathname}`);
    if (request.url === base) return Response.json({ agent: "fixture", branch: "dev" });
    if (url.pathname.endsWith("/chat")) {
      expect(await request.json()).toMatchObject({ message: { parts: [
        { type: "text", text: "Read the file." }, { type: "file", url: reference, mediaType },
      ] } });
      return new Response("data: [DONE]\n\n");
    }
    if (request.method === "GET") {
      return Response.json({ image: { maxBytes: 32 }, word: { maxBytes: 4, maxBytesWithSha256: 32 }, maxMessageBytes: 64 });
    }
    expect(request.headers.get("content-type")).toBe(mediaType);
    expect(url.searchParams.get("name")).toBe("synthetic.DOCX");
    expect(request.headers.get("x-littledb-sha256")).toBe(createHash("sha256").update(data).digest("hex"));
    expect(Buffer.from(await request.arrayBuffer())).toEqual(data);
    return Response.json({ url: reference, mediaType, bytes: data.length }, { status: 201 });
  });
  await main(["chat", base, "--chat", "fixture-id", "--file", path]);
  expect(routes).toEqual([
    "GET /c/lc_fixture", "GET /c/lc_fixture/chats/fixture-id/files",
    "POST /c/lc_fixture/chats/fixture-id/files", "POST /c/lc_fixture/chat",
  ]);
});

it("chat --file reports the service's size limit after sending the original bytes once", async () => {
  const { path } = await localFixture();
  const image = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  await writeFile(path, image);
  const decode = vi.fn();
  vi.stubGlobal("createImageBitmap", decode);
  vi.stubGlobal("OffscreenCanvas", vi.fn());
  vi.mocked(createInterface).mockReturnValue({
    close: vi.fn(),
    async *[Symbol.asyncIterator]() { yield "Review the attachment."; },
  } as unknown as ReturnType<typeof createInterface>);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const maxBytes = 2359296;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === base) return Response.json({ agent: "fixture", branch: "dev" });
    expect(new URL(request.url).pathname).toBe("/c/lc_fixture/chats/fixture-id/files");
    if (request.method === "GET") return new Response(null, { status: 405 });
    expect(request.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(image);
    return Response.json({ code: "attachment_too_large", error: "fixture refusal", maxBytes }, { status: 413 });
  });
  vi.stubGlobal("fetch", fetch);

  const error = await main(["chat", base, "--chat", "fixture-id", "--file", path]).catch((error: unknown) => error);
  expect(error).toMatchObject({ code: "attachment_too_large", maxBytes });
  expect(formatCliError(error)).toContain("Could not upload attachment 1. The attachment is too large. The limit is 2.3 MB.");
  expect(fetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET", "POST"]);
  expect(decode).not.toHaveBeenCalled();
});
