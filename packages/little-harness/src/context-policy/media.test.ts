import type { ModelMessage } from "ai";
import { describe, expect, it, vi } from "vitest";
import { inMemorySessionLog } from "../remote-session/session-log-store.js";
import { structuredSummary } from "../test/context-summary.js";
import { contextSessionLogStore } from "./log-store.js";
import { compactContext, inMemoryContextCheckpointStore } from "./policy.js";

const runtime = () => ({ store: inMemoryContextCheckpointStore(), summarize: vi.fn(), model: { modelId: "fake", providerId: "fake", maxOutputTokens: 1024, contextWindow: { tokens: 30000, source: "fixture" } } });
it("passes short image/file input through without cloning URLs/binary data or calling summary/storage", async () => {
  for (const content of [
    [{ type: "image", image: new URL("https://media.invalid/picture.png") }],
    [{ type: "file", data: new Uint8Array([1, 2]), mediaType: "application/pdf" }],
  ]) {
    const messages = [{ role: "user", content }] as ModelMessage[];
    const r = runtime();
    const projected = await compactContext({ runtime: r, sessionId: "s", messages, policy: { compressAt: 24000, maxSummaryCostUsdPerChat: 1 } });
    expect(projected).toBe(messages);
    expect(r.summarize).not.toHaveBeenCalled();
    expect(await r.store.list!()).toEqual([]);
  }
});
it("reclaims old text while retaining all media, and stops if retained input exceeds the hard limit", async () => {
  const media: ModelMessage = { role: "user", content: [{ type: "image", image: new URL("https://media.invalid/picture.png") }] };
  const messages: ModelMessage[] = [
    { role: "user", content: "old" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "lookup", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "lookup", output: { type: "text", value: "data ".repeat(1500) } }] },
    media,
  ];
  const r = runtime();
  const projected = await compactContext({ runtime: r, sessionId: "s", messages, policy: { compressAt: 2000, keepRecentTokens: 0, maxSummaryCostUsdPerChat: 1 } });
  expect(projected.at(-1)).toBe(media);
  expect(JSON.stringify(projected)).toContain("canonical result c");
  expect(r.summarize).not.toHaveBeenCalled();
  expect(await r.store.list!()).toEqual([]);
  await expect(compactContext({ runtime: r, sessionId: "s", messages, system: "pinned".repeat(20_000),
    policy: { compressAt: 2000, keepRecentTokens: 0 },
  })).rejects.toThrow("unbudgeted_multimodal_input");
  expect((messages[2] as any).content[0].output.value).toBe("data ".repeat(1500));
});

describe("a tool's kept file", () => {
  const ref = `harness-tool-file:${"a".repeat(32)}/${"b".repeat(64)}`;
  const shown = (): ModelMessage => ({ role: "tool", content: [{ type: "tool-result", toolCallId: "chart1", toolName: "chart", output: {
    type: "content", value: [{ type: "text", text: "Revenue chart." }, { type: "file", mediaType: "image/png", data: { type: "url", url: new URL(ref) } }],
  } }] });
  const call = (): ModelMessage => ({ role: "assistant", content: [{ type: "tool-call", toolCallId: "chart1", toolName: "chart", input: {} }] });
  const model = { modelId: "fake", providerId: "fake", maxOutputTokens: 1024, contextWindow: { tokens: 30000, source: "fixture" }, inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
  const policy = { compressAt: 1800, keepRecentTokens: 0, maxSummaryCostUsdPerChat: 1 };
  const fileUrl = (messages: readonly ModelMessage[]) => {
    const tool = messages.find(message => message.role === "tool") as Extract<ModelMessage, { role: "tool" }> | undefined;
    const output = tool?.content[0]?.type === "tool-result" ? tool.content[0].output : undefined;
    return output?.type === "content" ? (output.value[1] as { data: { url: unknown } }).data.url : undefined;
  };

  it("does not pin its message: an earlier round is summarised, and the summary names the file without its reference", async () => {
    const summarize = vi.fn(async () => ({ text: structuredSummary("Earlier facts"), inputTokens: 100, outputTokens: 10 }));
    const messages: ModelMessage[] = [
      { role: "user", content: "a".repeat(8000) }, call(), shown(), { role: "assistant", content: "Done" }, { role: "user", content: "Current question" },
    ];
    const projected = await compactContext({ runtime: { runId: "r", model, store: inMemoryContextCheckpointStore(), summarize, localSummary: true }, sessionId: "s", messages, policy });
    expect(summarize).toHaveBeenCalledTimes(1);
    const prompt = (summarize.mock.calls[0] as unknown as [{ prompt: string }])[0].prompt;
    expect(prompt).toContain("Revenue chart.");
    expect(prompt).toContain("[attached file: image/png]");
    expect(prompt).not.toContain("harness-tool-file:");
    expect(JSON.stringify(projected)).not.toContain("harness-tool-file:");
  });

  it.each(["memory", "session log"])("keeps the reference a URL in the view, also when a checkpoint is read back (%s)", async (kind) => {
    const summarize = vi.fn(async () => ({ text: structuredSummary("Earlier facts"), inputTokens: 100, outputTokens: 10 }));
    const log = inMemorySessionLog();
    const store = kind === "memory" ? inMemoryContextCheckpointStore() : contextSessionLogStore({ log, sessionId: "s", isCurrent: async () => true });
    const messages: ModelMessage[] = [
      { role: "user", content: "a".repeat(8000) }, { role: "assistant", content: "Noted." }, { role: "user", content: "Draw the chart." }, call(), shown(),
    ];
    const turn = () => compactContext({ runtime: { runId: "r", model, store, summarize, localSummary: true }, sessionId: "s", messages, policy });
    const projected = await turn();
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(fileUrl(projected)).toBeInstanceOf(URL);
    expect(String(fileUrl(projected))).toBe(ref);
    const again = await turn();
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(fileUrl(again)).toBeInstanceOf(URL);
    expect(String(fileUrl(again))).toBe(ref);
    expect(fileUrl(messages)).toBeInstanceOf(URL);
  });
});
