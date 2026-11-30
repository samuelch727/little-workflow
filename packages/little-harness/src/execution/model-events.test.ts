import { InvalidToolInputError, NoSuchToolError } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createLocalFileWriter } from "../files/file-writer.js";
import { sessionPaths, type LocalHostPaths } from "../local-host/paths.js";
import { canonicalHarnessEventRequestDigest } from "../events/occurrence.js";
import { withTempDir } from "../test/temp.js";
import { resolveTraceOptions } from "../trace/options.js";
import { modelRespondedEventData, modelRespondedMetadata, toolRefsForDurableRequest } from "./model-events.js";

const ticketSchema = {
  type: "object",
  properties: {
    summary: { type: "string" },
    priority: { enum: ["low", "high"] },
  },
  required: ["summary", "priority"],
  additionalProperties: false,
} as const;

const zodTicketSchema = z.object({
  summary: z.string(),
  priority: z.enum(["low", "high"]),
});

function aiSdkSchemaFor(schema: unknown): unknown {
  return {
    [Symbol.for("vercel.ai.schema")]: true,
    _type: undefined,
    get jsonSchema() {
      return schema;
    },
    validate() {
      return { success: true, value: {} };
    },
  };
}

describe("modelRespondedMetadata", () => {
  it("persists AI SDK tool calls without their internal raw-input symbol", async () => {
    await withTempDir(async (dir) => {
      const paths: LocalHostPaths = {
        dataDir: dir,
        projectRoot: dir,
        sessionsDir: `${dir}/sessions`,
        persistentDir: `${dir}/persistent`,
        locksDir: `${dir}/locks`,
      };
      const call = {
        type: "tool-call",
        toolCallId: "call_1",
        toolName: "lookup",
        input: { query: "alpha" },
      };
      Object.defineProperty(call, Symbol("ai-sdk-tool-call-input-schema-input"), {
        value: { query: "before schema transformation" },
      });
      const event = await modelRespondedEventData({
        callId: "model_1",
        stepNumber: 1,
        model: { provider: "test", modelId: "tool-model" },
        result: { toolCalls: [call] },
        text: "",
        files: createLocalFileWriter(sessionPaths(paths, "chat_123")),
        traceOptions: resolveTraceOptions(undefined, undefined),
      });
      expect(event.payload.response).toEqual({ text: "", toolCalls: [{
        type: "tool-call",
        toolCallId: "call_1",
        toolName: "lookup",
        input: { query: "alpha" },
      }] });
      expect(() => canonicalHarnessEventRequestDigest({
        type: "harness.model.responded",
        runId: "run_1",
        appendIdempotencyKey: "model_response_append_1",
        payload: event.payload,
      })).not.toThrow();
    });
  });

  it("envelopes SDK invalid calls as trace metadata with JSON-only durable call fields", async () => {
    await withTempDir(async (dir) => {
      const paths: LocalHostPaths = {
        dataDir: dir,
        projectRoot: dir,
        sessionsDir: `${dir}/sessions`,
        persistentDir: `${dir}/persistent`,
        locksDir: `${dir}/locks`,
      };
      const input = { query: 123 };
      const errors = [
        new NoSuchToolError({ toolName: "lookup_patient", availableTools: ["lookup"] }),
        new InvalidToolInputError({
          toolName: "lookup",
          toolInput: JSON.stringify(input),
          cause: new Error("query 123 is not a string"),
        }),
      ];
      const options = {
        callId: "model_1",
        stepNumber: 1,
        model: { provider: "test", modelId: "tool-model" },
        result: { toolCalls: errors.map((error, index) => ({
          toolName: error.toolName, toolCallId: `call_${index}`, input, invalid: true, error,
        })) },
        text: "",
        files: createLocalFileWriter(sessionPaths(paths, "chat_123")),
        traceOptions: resolveTraceOptions(undefined, undefined),
      };
      const event = await modelRespondedEventData(options);
      expect(event.metadata.toolCalls).toMatchObject(errors.map((error, index) => ({
        toolName: error.toolName,
        toolCallId: `call_${index}`,
        invalid: true,
        input: { captured: true, preview: JSON.stringify(input, null, 2) },
        error: { name: error.name, message: error.message },
      })));
      expect(event.payload.response).toEqual({
        text: "",
        toolCalls: errors.map((error, index) => ({
          toolName: error.toolName, toolCallId: `call_${index}`, input, invalid: true,
        })),
      });
      expect(() => canonicalHarnessEventRequestDigest({
        type: "harness.model.responded",
        runId: "run_1",
        appendIdempotencyKey: "model_response_append_1",
        payload: event.payload,
      })).not.toThrow();

      const hidden = await modelRespondedMetadata({
        ...options,
        traceOptions: resolveTraceOptions({ content: { captureToolInputs: false } }, undefined),
      });
      expect(hidden.toolCalls).toMatchObject([
        { input: { captured: false }, error: { name: errors[0]!.name, message: errors[0]!.message } },
        { input: { captured: false }, error: { name: errors[1]!.name, message: "Tool input failed validation." } },
      ]);
      expect(JSON.stringify(hidden.toolCalls)).not.toContain("query 123");
    });
  });

  it("captures provider-exposed reasoning, tool calls, sources, and generated file metadata", async () => {
    await withTempDir(async (dir) => {
      const paths: LocalHostPaths = {
        dataDir: dir,
        projectRoot: dir,
        sessionsDir: `${dir}/sessions`,
        persistentDir: `${dir}/persistent`,
        locksDir: `${dir}/locks`,
      };
      const files = createLocalFileWriter(sessionPaths(paths, "chat_123"));

      const metadata = await modelRespondedMetadata({
        stepNumber: 2,
        model: { provider: "test", modelId: "rich-model-step" } as any,
        result: {
          finishReason: "tool-calls",
          rawFinishReason: "provider-tool-use",
          usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
          warnings: [{ type: "other", message: "low confidence" }],
          providerMetadata: { test: { traceId: "provider_1" } },
          reasoningText: "visible reasoning",
          toolCalls: [
            { toolName: "lookup", toolCallId: "call_1", input: { query: "alpha" } },
          ],
          sources: [{ sourceType: "url", id: "src_1", url: "https://example.com" }],
          files: [
            {
              mediaType: "text/plain",
              uint8Array: new TextEncoder().encode("generated file"),
            },
          ],
        },
        text: "ask lookup",
        files,
        traceOptions: resolveTraceOptions(undefined, undefined),
      });

      expect(metadata).toMatchObject({
        stepNumber: 2,
        finishReason: "tool-calls",
        rawFinishReason: "provider-tool-use",
        usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
        warnings: [{ type: "other", message: "low confidence" }],
        providerMetadata: { test: { traceId: "provider_1" } },
        reasoning: expect.objectContaining({
          captured: true,
          preview: "visible reasoning",
        }),
        toolCalls: [
          expect.objectContaining({
            toolName: "lookup",
            toolCallId: "call_1",
            input: expect.objectContaining({ captured: true }),
          }),
        ],
        sources: [{ sourceType: "url", id: "src_1", url: "https://example.com" }],
        generatedFiles: [
          {
            mediaType: "text/plain",
            bytes: 14,
            sha256: expect.any(String),
          },
        ],
      });
    });
  });
});

describe("toolRefsForDurableRequest", () => {
  it("hashes sorted tool descriptions and normalized schemas without storing raw schema content", () => {
    expect(
      toolRefsForDurableRequest({
        lookup: {
          description: "Lookup tool",
          inputSchema: aiSdkSchemaFor(ticketSchema) as any,
          outputSchema: zodTicketSchema,
        },
      }),
    ).toEqual([
      {
        toolName: "lookup",
        descriptionHash: "sha256:6de1d4670c63c21ceffbf908fac2be01a0c5522a7a62b7ade27afdae04e8272d",
        inputSchemaHash: "sha256:fb5097d1708ff90689555248b7a0b6f8614d656e34e99cfaf7e38ed4f439128b",
        outputSchemaHash: "sha256:d5aa0ee45b0e241f5825c0112f1d10f66415ba18c9fb5a9ef88b2f6722a02a6f",
      },
    ]);
  });
});
