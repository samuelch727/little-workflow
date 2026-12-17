import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  createHarness,
  createHarnessSnapshotRegistry,
  generateHarness,
  localHost,
} from "@little-stack/harness";

// The example recognizes one known source and one artifact. The stub implements
// its function through the runner port without loading or evaluating source text.
const source = `import type { CodeIO } from "@little-stack/harness/code-types";
export async function stock(input: unknown, io: CodeIO) {
  const result = await io.callTool("sample_stock", null);
  return result.status === "ok" ? result.value : null;
}\n`;
const artifact = `export async function stock(input, io) {
  const result = await io.callTool("sample_stock", null);
  return result.status === "ok" ? result.value : null;
}\n`;
const emptyInput = { type: "object", properties: {}, additionalProperties: false };
const stockOutput = {
  type: "object",
  properties: { quantity: { type: "number" } },
  required: ["quantity"],
  additionalProperties: false,
};
const quantity = z.object({ quantity: z.number() }).strict();
const sampleStock = tool({
  inputSchema: z.null(),
  outputSchema: quantity,
  execute: async () => ({ quantity: 3 }),
});
const pin = (label) => `sha256:${createHash("sha256").update(label).digest("hex")}`;
const registry = await createHarnessSnapshotRegistry({
  runtime: pin("synthetic runtime"),
  tools: {
    sample_stock: { tool: sampleStock, implementationHash: pin("sample stock"), effect: "read" },
  },
  envelope: { allowedTools: ["sample_stock"], defaultTools: ["sample_stock"] },
  code: {
    runner: {
      async run() { return { status: "fallback", reason: "runner_unavailable" }; },
      async runFormat3(_bundle, entry, _input, invoke) {
        if (entry.file !== "stock.ts" || entry.export !== "stock")
          return { status: "fallback", reason: "runner_unavailable" };
        const result = await invoke({ kind: "callTool", position: "c0", name: "sample_stock", args: null });
        return result.status === "ok" ? result : { status: "fallback", reason: "tool_denied" };
      },
    },
    loadArtifacts(files, entries, profile) {
      if (
        profile?.format !== 3 ||
        Object.keys(files).length !== 1 ||
        files["stock.ts"] !== source ||
        entries.length !== 1 ||
        entries[0].file !== "stock.ts" ||
        entries[0].export !== "stock"
      )
        throw new Error("Unknown synthetic source or entry");
      return { "stock.ts": artifact };
    },
    toolchain: {
      compilerHash: pin("example compiler"),
      compilerOptionsHash: pin("example compile options"),
      runnerAbiHash: pin("example ABI"),
      typesModuleHash: pin("example types"),
    },
    format3: {
      toolchain: {
        compilerHash: pin("example compiler"),
        compilerOptionsHash: pin("example compile options"),
        runnerAbiHash: pin("example format 3 ABI"),
        typesModuleHash: pin("example format 3 types"),
      },
    },
    policy: {
      capabilityPolicyHash: pin("example authority"),
      fallbackPolicyHash: pin("example fallback"),
      flowPolicyHash: pin("example flow"),
      limitsPolicyHash: pin("example limits"),
    },
    callableTools: ["sample_stock"],
    limits: { cpuMs: 20, memoryBytes: 1_048_576, outputBytes: 1024 },
    assertCurrent({ sessionId }) {
      if (sessionId !== "synthetic-stock") throw new Error("Unknown sample session");
    },
    authorize(_scope, access) {
      return access.route === "model"
        ? access.tool === "stock" || access.tool === "load_skill"
        : access.route === "code" && access.codeTool === "stock" && access.tool === "sample_stock";
    },
    mode: () => "live",
    classify: (_scope, name, input) => (name === "sample_stock" && input === null ? "read" : "unknown"),
    compileSchema(schema) {
      if (JSON.stringify(schema) === JSON.stringify(emptyInput))
        return (value) => z.object({}).strict().safeParse(value).success;
      if (JSON.stringify(schema) === JSON.stringify(stockOutput))
        return (value) => quantity.safeParse(value).success;
      throw new Error("Unknown sample schema");
    },
  },
});

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
};
const model = new MockLanguageModelV3({
  doGenerate(input) {
    const toolResult = input.prompt.find((message) => message.role === "tool")?.content[0];
    if (!toolResult)
      return {
        content: [{ type: "tool-call", toolName: "stock", toolCallId: "sample", input: "{}" }],
        finishReason: { unified: "tool-calls", raw: "tool-calls" },
        usage,
        warnings: [],
      };
    const count = toolResult.output.value.quantity;
    return {
      content: [{ type: "text", text: `There are ${count} sample items.` }],
      finishReason: { unified: "stop", raw: "stop" },
      usage,
      warnings: [],
    };
  },
});
const content = await registry.admitCode({
  harnessFormat: 3,
  files: {},
  code: {
    files: { "stock.ts": source },
    tools: [
      {
        name: "stock",
        description: "Count sample items.",
        file: "stock.ts",
        export: "stock",
        inputSchema: emptyInput,
        outputSchema: stockOutput,
        calls: ["sample_stock"],
        hides: ["sample_stock"],
      },
    ],
    shapers: [],
    outputs: [],
  },
});
const executionSnapshot = await registry.codeSnapshot(content, {
  model,
  toolState: pin("synthetic tools"),
  memorySnapshot: pin("no memory"),
});
const dataDir = await mkdtemp(join(tmpdir(), "little-harness-code-tool-"));
try {
  const harness = createHarness({
    host: localHost({ dataDir }),
    model,
    tools: { sample_stock: sampleStock },
    executionRegistry: registry,
    runtime: { bash: false },
  });
  const result = await generateHarness({
    harness,
    session: "synthetic-stock",
    prompt: "How many sample items?",
    executionSnapshot,
  });
  if (result.status !== "completed") throw new Error(`Unexpected turn status ${result.status}`);
  console.log(result.text);
} finally {
  await rm(dataDir, { recursive: true, force: true });
}
