import type { DeclaredShapes, OutputShape, ShapeHash, SpanInput } from "./contract.js";
import type { LittleDBErrorHandler } from "./exporter.js";
import { normalizeShape, shapeHash } from "./output-shape.js";

export type ShapeUploads = {
  enqueue(hash: ShapeHash, schema: OutputShape): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
};

type SendShape = (hash: ShapeHash, schema: OutputShape) => Promise<void>;
type UploadState = true | Promise<void>;
const uploaded = new Map<string, Map<ShapeHash, UploadState>>();

/** Share successful and in-flight uploads across clients for the same destination. */
export function createShapeUploads(scope: string, send: SendShape, onError: LittleDBErrorHandler): ShapeUploads {
  const shared = uploaded.get(scope) ?? new Map<ShapeHash, UploadState>();
  uploaded.set(scope, shared);
  const pending = new Set<Promise<void>>();
  let closed = false;
  const flush = async () => {
    while (pending.size > 0) await Promise.all(pending);
  };
  return {
    enqueue(hash, schema) {
      if (closed) return;
      const previous = shared.get(hash);
      if (previous === true || (previous !== undefined && pending.has(previous))) return;
      const attempt = previous ?? Promise.resolve().then(async () => {
        try {
          await send(hash, normalizeShape(schema));
          shared.set(hash, true);
        } catch (error) {
          shared.delete(hash);
          try { onError(error, { operation: "outputShape" }); } catch { /* Uploads cannot fail a turn. */ }
        }
      });
      shared.set(hash, attempt);
      pending.add(attempt);
      void attempt.then(() => pending.delete(attempt));
    },
    flush,
    async shutdown() {
      closed = true;
      await flush();
    },
  };
}

export type ShapeAttributes = Pick<NonNullable<SpanInput["attributes"]>, "shapeKey" | "inputShapeHash" | "outputShapeHash" | "outputShapeOverride">;

export function shapeAttributes(
  key: string | undefined,
  { input, output }: { readonly input?: OutputShape | undefined; readonly output?: OutputShape | undefined },
  uploads?: ShapeUploads,
): ShapeAttributes {
  const attributes: ShapeAttributes = {};
  if (input !== undefined) {
    attributes.inputShapeHash = shapeHash(input);
    uploads?.enqueue(attributes.inputShapeHash, input);
  }
  if (output !== undefined) {
    attributes.outputShapeHash = shapeHash(output);
    uploads?.enqueue(attributes.outputShapeHash, output);
  }
  if (key !== undefined && (input !== undefined || output !== undefined)) attributes.shapeKey = key;
  return attributes;
}

export function resolveShapes(shapes: DeclaredShapes | undefined) {
  const schemas = new Map<ShapeHash, OutputShape>();
  const references = Object.fromEntries(Object.entries(shapes ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, sides]) => {
    const { inputShapeHash, outputShapeHash } = shapeAttributes(key, sides);
    if (inputShapeHash !== undefined) schemas.set(inputShapeHash, sides.input!);
    if (outputShapeHash !== undefined) schemas.set(outputShapeHash, sides.output!);
    return [key, {
      ...(inputShapeHash === undefined ? {} : { input: inputShapeHash }),
      ...(outputShapeHash === undefined ? {} : { output: outputShapeHash }),
    }];
  }));
  return { references: schemas.size === 0 ? undefined : references, schemas };
}
