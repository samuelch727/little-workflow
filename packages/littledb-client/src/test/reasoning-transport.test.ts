import { CustomReasoningUnsupportedError, HarnessInputError, withCustomReasoning } from "@little-stack/harness";
import { describe, expect, it, vi } from "vitest";

const appliedHeader = "x-little-reasoning-applied";
const origin = "https://model.fixture.invalid";
const custom = { custom: "Fixture-X7" };
const requestInit = { method: "POST", body: '{"model":"fixture-model"}' };

describe("custom reasoning fake transport", () => {
  it.each([
    {
      path: "/v1/messages?fixture=1",
      input: { output_config: { effort: "prior", format: { type: "fixture" } } },
      output: { output_config: { effort: custom.custom, format: { type: "fixture" } } },
    },
    {
      path: "/v1/chat/completions",
      input: { reasoning_effort: "prior" },
      output: { reasoning_effort: custom.custom },
    },
    {
      path: "/v1/responses",
      input: { reasoning: { effort: "prior", summary: "fixture" } },
      output: { reasoning: { effort: custom.custom, summary: "fixture" } },
    },
  ])("writes the field for $path and preserves sibling settings", async ({ path, input, output }) => {
    const upstream = vi.fn<typeof fetch>(async () => new Response(null));
    const send = withCustomReasoning(custom.custom, upstream);
    const url = new URL(path, origin);
    const headers = { "X-Little-Reasoning-Applied": "forged", "content-length": "1", "x-fixture": "keep" };
    await send(url, { ...requestInit, body: JSON.stringify({ ...input, sample: true }), headers });

    expect(upstream).toHaveBeenCalledExactlyOnceWith(url, {
      method: "POST",
      body: expect.any(String),
      headers: expect.any(Headers),
    });
    const forwarded = upstream.mock.calls[0]?.[1];
    expect(JSON.parse(String(forwarded?.body))).toEqual({ ...output, sample: true });
    expect(Object.fromEntries(new Headers(forwarded?.headers))).toEqual({ "x-fixture": "keep" });
    expect(headers["X-Little-Reasoning-Applied"]).toBe("forged");
  });

  it("preserves the Request and forwards its options with the rewritten body", async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response(null));
    const send = withCustomReasoning(custom.custom, upstream);
    const original = new Request(`${origin}/v1/responses`, {
      ...requestInit,
      redirect: "manual",
      headers: { [appliedHeader]: "1", "x-fixture": "keep" },
    });
    await send(original);

    const forwarded = upstream.mock.calls[0]?.[0];
    expect(forwarded).toBeInstanceOf(Request);
    if (!(forwarded instanceof Request)) throw new Error("Expected a forwarded Request.");
    expect({ url: forwarded.url, method: forwarded.method, redirect: forwarded.redirect }).toEqual({
      url: original.url, method: "POST", redirect: "manual",
    });
    expect(forwarded.headers.get("x-fixture")).toBe("keep");
    expect(forwarded.headers.has(appliedHeader)).toBe(false);
    await expect(forwarded.json()).resolves.toEqual({ model: "fixture-model", reasoning: { effort: custom.custom } });
    expect(original.bodyUsed).toBe(false);
    await expect(original.text()).resolves.toBe(requestInit.body);
  });

  it.each([
    [`${origin}/v1/unknown`, requestInit.body],
    [`${origin}/v1/unknown?/v1/responses`, requestInit.body],
    ["invalid-url", requestInit.body],
    [`${origin}/v1/responses`, new URLSearchParams({ fake: "body" })],
    [`${origin}/v1/responses`, "malformed"],
    [`${origin}/v1/responses`, "null"],
    [`${origin}/v1/responses`, "[]"],
  ])("fails locally for unsupported requests at %s", async (url, body) => {
    const upstream = vi.fn<typeof fetch>();
    const send = withCustomReasoning(custom.custom, upstream);
    await expect(send(url, { method: "POST", body })).rejects.toBeInstanceOf(CustomReasoningUnsupportedError);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("fails locally for a consumed Request body", async () => {
    const upstream = vi.fn<typeof fetch>();
    const send = withCustomReasoning(custom.custom, upstream);
    const request = new Request(`${origin}/v1/messages`, requestInit);
    await request.text();
    await expect(send(request)).rejects.toBeInstanceOf(CustomReasoningUnsupportedError);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("reuses the stream and replaces the upstream mark on the local response", async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { streamController = controller; } });
    const upstream = new Response(body, { status: 202, statusText: "Accepted", headers: {
      [appliedHeader]: "forged",
      "content-type": "text/event-stream",
    } });
    const send = withCustomReasoning(custom.custom, async () => upstream);
    const response = await send(`${origin}/v1/responses`, requestInit);
    expect(response.body).toBe(body);
    expect(response.status).toBe(202);
    expect(response.statusText).toBe("Accepted");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get(appliedHeader)).toBe("1");
    expect(upstream.headers.get(appliedHeader)).toBe("forged");

    const reader = response.body!.getReader();
    const encoder = new TextEncoder();
    for (const chunk of ["data: first\n\n", "data: second\n\n"]) {
      streamController.enqueue(encoder.encode(chunk));
      await expect(reader.read()).resolves.toEqual({ value: encoder.encode(chunk), done: false });
    }
    streamController.close();
    await expect(reader.read()).resolves.toMatchObject({ done: true });
  });

  it.each(["", "too-long-1234567890123456", "white space", "fixture_1", "fixture\n"])(
    "rejects invalid name %j before a call", (name) => {
      const fakeFetch = vi.fn<typeof fetch>();
      expect(() => withCustomReasoning(name, fakeFetch)).toThrow(HarnessInputError);
      expect(fakeFetch).not.toHaveBeenCalled();
    },
  );
});
