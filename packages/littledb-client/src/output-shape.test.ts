import { readFileSync } from "node:fs";
import { defineWorkflow, output } from "@little-stack/workflow";
import { jsonSchema, Output } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type AgentManifest } from "./agents/protocol.js";
import { ResolveRequestSchema, ResolveResponseSchema, SpanSchema } from "./contract.js";
import { declaredShapes, harnessOutputShape, normalizeShape, shapeHash, type OutputShape, type SpanInput } from "./index.js";
import { compareShapes, type ShapeComparison } from "./output-shape.js";

const zodSchemas = {
  object: z.object({
    name: z.string().min(1).max(8).describe("Display name"),
    attempts: z.int().min(1).max(7).optional(),
    ready: z.boolean(),
  }).meta({ title: "Example", examples: [{ name: "Rose", ready: true }] }),
  records: z.record(z.enum(["west", "east"]), z.array(z.string().length(2)).min(1).max(3)),
  partialRecord: z.partialRecord(z.enum(["west", "east"]), z.number()),
  union: z.union([z.literal("none"), z.object({ tag: z.enum(["green", "blue"]) })]),
  literal: z.literal(42),
  unknown: z.unknown(),
  unsupportedFormat: z.email(),
  inputObject: z.object({ callback: z.string(), count: z.number().optional() }),
};

const harnessOutputs = {
  array: Output.array({ element: z.string().min(1).describe("Tag"), minItems: 1, maxItems: 3 }),
  choice: Output.choice({ options: ["hold", "release"] }),
  arrayWithDefinitions: Output.array({ element: jsonSchema({ $defs: { tag: { type: "string" } }, $ref: "#/$defs/tag" }) }),
  override: Output.choice({ options: ["manual", "automatic"] }),
};

const vectors = JSON.parse(readFileSync(new URL("../test/vectors/output-shape.json", import.meta.url), "utf8")) as {
  comparisons: {
    name: string;
    older: OutputShape;
    newer: OutputShape;
    olderHash: string;
    newerHash: string;
    comparison: ShapeComparison;
  }[];
  zod: { name: keyof typeof zodSchemas; io: "input" | "output"; schema: OutputShape; hash: string }[];
  harness: { name: keyof typeof harnessOutputs; schema: OutputShape; hash: string }[];
};

describe("output shape vectors", () => {
  it.each(vectors.comparisons)("$name", ({ older, newer, olderHash, newerHash, comparison }) => {
    expect(shapeHash(older)).toBe(olderHash);
    expect(shapeHash(newer)).toBe(newerHash);
    expect(compareShapes(older, newer)).toEqual(comparison);
  });

  it.each(vectors.zod)("pins JSON Schema from Zod $name", ({ name, io, schema, hash }) => {
    const authored = z.toJSONSchema(zodSchemas[name], { io });
    expect(authored).toEqual(schema);
    expect(shapeHash(authored)).toBe(hash);
  });

  it.each(vectors.harness)("pins the parsed value schema and hash for Harness $name", async ({ name, schema, hash }) => {
    const parsedShape = await harnessOutputShape(harnessOutputs[name]);
    expect(parsedShape).toEqual(schema);
    expect(shapeHash(parsedShape!)).toBe(hash);
  });

  it("normalizes schema positions without rewriting enum members", () => {
    const schema = { const: { $id: "data" }, items: { $id: "metadata", enum: ["b", "a"] } };
    expect(normalizeShape(schema)).toEqual({ const: { $id: "data" }, items: { enum: ["a", "b"] } });
    expect(schema.items.enum).toEqual(["b", "a"]);
  });
});

describe("declared shapes", () => {
  it("uses each input type that declares an output and converts the Harness input in input mode", async () => {
    const harness = { config: { inputTypes: {
      review: { inputSchema: zodSchemas.inputObject, output: harnessOutputs.array },
      choose: { output: harnessOutputs.choice },
      ask: { inputSchema: z.string() },
      note: { output: Output.text() },
      json: { output: Output.json() },
    } } };
    const shapes = await declaredShapes(harness);
    expect(Object.keys(shapes)).toEqual(["review", "choose", "note", "json"]);
    expect(shapes.review).toEqual({
      input: vectors.zod.find(({ name }) => name === "inputObject")?.schema,
      output: vectors.harness.find(({ name }) => name === "array")?.schema,
    });
    expect(shapes.choose).toEqual({ output: vectors.harness.find(({ name }) => name === "choice")?.schema });
    expect(shapes.note).toEqual({ output: { type: "string" } });
    expect(shapes.json).toEqual({ output: true });
    expect(await declaredShapes({ config: {} })).toEqual({});
  });

  it("uses output-mode Zod when available and leaves an opaque custom output unknown", async () => {
    const bare = z.object({ value: z.string().default("ready") });
    expect(await harnessOutputShape(bare)).toEqual(z.toJSONSchema(bare, { io: "output" }));
    expect(await harnessOutputShape(z.string().transform(value => value.length))).toBeUndefined();
    const custom = { ...harnessOutputs.array, name: "custom" };
    expect(await harnessOutputShape(custom)).toBeUndefined();
    expect(await declaredShapes({ config: { inputTypes: { custom: { output: custom } } } })).toEqual({});
  });

  it("pins the effective override hash separately from the declared Harness revision", async () => {
    const harness = { config: { inputTypes: { choose: { output: harnessOutputs.choice } } } };
    const declared = (await declaredShapes(harness)).choose?.output;
    const override = await harnessOutputShape(harnessOutputs.override);
    const expected = vectors.harness.find(({ name }) => name === "override");
    const attributes = { outputShapeHash: shapeHash(override!), outputShapeOverride: true } satisfies SpanInput["attributes"];
    expect(attributes.outputShapeHash).toBe(expected?.hash);
    expect(attributes.outputShapeHash).not.toBe(shapeHash(declared!));
    expect(attributes).not.toHaveProperty("shapeKey");
  });

  it("extracts the runtime-normalized workflow input and output", async () => {
    const workflow = defineWorkflow({
      id: "decision", input: z.object({ count: z.number().optional() }),
      output: output.choice({ values: ["hold", "release"] }), plan: { steps: [] },
    });
    expect(await declaredShapes(workflow)).toEqual({ workflow: {
      input: { type: "object", properties: { count: { type: "number" } }, additionalProperties: false },
      output: { type: "string", enum: ["hold", "release"] },
    } });
    expect(await declaredShapes({ id: "any", outputSchema: false })).toEqual({ workflow: { output: false } });
    expect(await declaredShapes({ id: "legacy" })).toEqual({ workflow: { output: true } });
  });
});

describe("optional shape wire types", () => {
  it("keeps older resolve messages valid and accepts only canonical SHA-256 hashes", () => {
    const request = { kind: "harness", slug: "agent" } as const;
    const response = { subjectId: "subject", versionId: null, number: null, status: null, mode: "none", content: null, channel: "production" };
    const hash = shapeHash({ type: "string" });
    const outputShapes = { review: { input: hash, output: hash }, another: { output: hash }, third: { input: hash } };
    expect(ResolveRequestSchema.parse(request)).toEqual(request);
    expect(ResolveResponseSchema.parse(response)).toEqual(response);
    expect(ResolveRequestSchema.parse({ ...request, outputShapes }).outputShapes).toEqual(outputShapes);
    expect(ResolveResponseSchema.parse({ ...response, unknownShapes: [hash] }).unknownShapes).toEqual([hash]);
    for (const invalid of [hash.toUpperCase(), hash.slice(0, -1), `${hash}\n`, hash.slice(7)]) {
      expect(ResolveRequestSchema.safeParse({ ...request, outputShapes: { review: { output: invalid } } }).success).toBe(false);
      expect(ResolveResponseSchema.safeParse({ ...response, unknownShapes: [invalid] }).success).toBe(false);
    }
  });

  it("keeps shape attributes in the open span map and schemas in manifest format 1", () => {
    const hash = shapeHash(true);
    const span = {
      traceId: "trace", id: "root", name: "workflow", startTime: 0,
      attributes: { shapeKey: "workflow", inputShapeHash: hash, outputShapeHash: hash, another: 1 },
    } satisfies SpanInput;
    const manifest = {
      format: 1, tools: [], skills: [], schedules: [], workflows: ["one", "two"], instructions: false, sdk: {}, files: {},
      shapes: { harness: { workflow: { output: true } }, workflows: { one: { output: false }, two: { input: true } } },
    } satisfies AgentManifest;
    expect(SpanSchema.parse(span)).toEqual(span);
    expect(manifest.shapes.workflows).toEqual({ one: { output: false }, two: { input: true } });
  });
});
