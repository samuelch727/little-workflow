import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { afterEach, expect, it, vi } from "vitest";
import { main } from "./main.js";
import { formatCliError } from "./network.js";

vi.mock("node:readline/promises", () => ({ createInterface: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([true, false])("chat --file uses the service's SHA-256 offer (fits: %s)", async fits => {
  const dir = await mkdtemp(join(tmpdir(), "chat-large-upload-"));
  try {
    const path = join(dir, "synthetic.pdf");
    const data = Buffer.alloc(5_000_000);
    data.write("%PDF-1.0");
    await writeFile(path, data);
    vi.mocked(createInterface).mockReturnValue({
      close: vi.fn(),
      async *[Symbol.asyncIterator]() { yield "Read the file."; },
    } as unknown as ReturnType<typeof createInterface>);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const base = "https://agent.example/c/lc_fixture";
    const limits = `${base}/chats/fixture/files`;
    const files = `${limits}?name=synthetic.pdf`;
    const maxBytesWithSha256 = fits ? 91_281_408 : 4_194_304;
    const calls: Request[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      calls.push(request);
      if (request.url === base) return Response.json({ agent: "fixture", branch: "dev" });
      if (request.url === limits && request.method === "GET") return new Response(null, { status: 404 });
      if (request.url === base + "/chat") return new Response("data: [DONE]\n\n");
      if (calls.length === 3) return Response.json({
        code: "attachment_too_large", maxBytes: 2_359_296, maxMessageBytes: 91_281_408, maxBytesWithSha256,
      }, { status: 413 });
      return Response.json({ url: `littledb-file:${"a".repeat(64)}`, mediaType: "application/pdf", bytes: data.length }, { status: 201 });
    });

    const result = main(["chat", base, "--chat", "fixture", "--file", path]);
    if (fits) {
      await result;
      expect(calls.map(r => r.url)).toEqual([base, limits, files, files, base + "/chat"]);
      expect(Buffer.from(await calls[3]!.arrayBuffer()).equals(data)).toBe(true);
      const hash = createHash("sha256").update(data).digest("hex");
      expect(calls.map(r => r.headers.get("x-littledb-sha256"))).toEqual([null, null, null, hash, null]);
    } else {
      const error = await result.catch((caught: unknown) => caught);
      expect(error).toMatchObject({ code: "attachment_too_large", maxBytesWithSha256 });
      expect(formatCliError(error)).toContain("Could not upload attachment 1. The attachment is too large. The limit is 4.0 MB.");
      expect(calls.map(r => r.url)).toEqual([base, limits, files]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
