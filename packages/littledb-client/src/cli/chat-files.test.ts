import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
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
    ["GET", prefix], ["POST", `${prefix}/chats/fixture-id/files`], ["POST", `${prefix}/chats/fixture-id/files`],
    ["POST", `${prefix}/chat`], ["POST", `${prefix}/chats/fixture-id/files`], ["POST", `${prefix}/chat`], ["POST", `${prefix}/chat`],
  ]);
  expect(requests[1]?.body).toBe(document);
  expect(requests[3]?.body).toMatchObject({ message: { parts: [{ type: "text", text: lines[0] }, part, part] } });
  expect(requests[5]?.body).toMatchObject({ message: { parts: [{ type: "text", text: lines[2] }, part] } });
  expect(requests[6]?.body).toMatchObject({ message: { parts: [{ type: "text", text: lines[3] }] } });
  expect(JSON.stringify(output.mock.calls)).not.toMatch(/synthetic photo|%PDF-/);
});

it("chat --file rejects unsupported content and symlinks before any request", async () => {
  const { dir, path } = await localFixture();
  const fake = join(dir, "unrecognized.pdf");
  const link = join(dir, "link.pdf");
  await writeFile(fake, "Synthetic text without a supported file signature.");
  await symlink(path, link);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  await expect(main(["chat", base, "--file", fake])).rejects.toThrow("Chat attachments must be PNG");
  await expect(main(["chat", base, "--file", link])).rejects.toThrow("Could not open the chat attachment.");
  await expect(main(["chat", base, "--file"])).rejects.toThrow("Pass a local path");
  expect(fetch).not.toHaveBeenCalled();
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
    if (request.method === "GET") return Response.json({ agent: "fixture", branch: "dev" });
    expect(new URL(request.url).pathname).toBe("/c/lc_fixture/chats/fixture-id/files");
    expect(request.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await request.arrayBuffer())).toEqual(image);
    return Response.json({ code: "attachment_too_large", error: "fixture refusal", maxBytes }, { status: 413 });
  });
  vi.stubGlobal("fetch", fetch);

  const error = await main(["chat", base, "--chat", "fixture-id", "--file", path]).catch((error: unknown) => error);
  expect(error).toMatchObject({ code: "attachment_too_large", maxBytes });
  expect(formatCliError(error)).toContain("Could not upload attachment 1. The attachment is too large. The limit is 2.3 MB.");
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(decode).not.toHaveBeenCalled();
});
